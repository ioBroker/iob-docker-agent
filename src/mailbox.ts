import { posix } from 'node:path';

import type { DockerApi, PathStat } from './dockerApi.js';
import { isCompatible } from './protocol.js';
import { createTar, readTar } from './tar.js';

/** Go sets this bit of the file mode for a directory */
const GO_MODE_DIR = 0x80000000;

/**
 * The mailbox directory of one container, read and written through the archive endpoints of the Docker API.
 * Works whether the container runs or not, and with every network mode.
 */
export class Mailbox {
    readonly #docker: DockerApi;
    readonly #containerId: string;
    readonly #dir: string;
    #owner: { uid: number; gid: number } | undefined;

    /**
     * @param docker the Docker API
     * @param containerId the container
     * @param dir absolute path of the mailbox in the container
     */
    constructor(docker: DockerApi, containerId: string, dir: string) {
        this.#docker = docker;
        this.#containerId = containerId;
        this.#dir = dir;
    }

    /** The container the mailbox is in */
    get containerId(): string {
        return this.#containerId;
    }

    /** If js-controller created the mailbox directory */
    async exists(): Promise<boolean> {
        const stat = await this.#docker.statPath(this.#containerId, this.#dir);
        return !!stat && (stat.mode & GO_MODE_DIR) !== 0;
    }

    /**
     * Status of a file; null if it does not exist
     *
     * @param file name of the file
     */
    stat(file: string): Promise<PathStat | null> {
        return this.#docker.statPath(this.#containerId, posix.join(this.#dir, file));
    }

    /**
     * Reads a file; null if it does not exist, is not JSON or has another protocol version
     *
     * @param file name of the file
     */
    async readJson<T extends { protocol: number }>(file: string): Promise<T | null> {
        const archive = await this.#docker.getArchive(this.#containerId, posix.join(this.#dir, file));
        if (!archive) {
            return null;
        }
        const entry = readTar(archive).find(item => item.type === 'file');
        if (!entry) {
            return null;
        }
        try {
            const data: unknown = JSON.parse(entry.content.toString('utf8'));
            return isCompatible(data) ? (data as T) : null;
        } catch {
            // being written, or broken: the next read will tell
            return null;
        }
    }

    /**
     * Writes a file, owned by the owner of the mailbox directory so that js-controller can replace it
     *
     * @param file name of the file
     * @param data the content, written as JSON
     */
    async writeJson(file: string, data: object): Promise<void> {
        const owner = await this.#getOwner();
        const archive = createTar([
            {
                name: file,
                content: Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8'),
                mode: 0o644,
                uid: owner.uid,
                gid: owner.gid,
            },
        ]);
        await this.#docker.putArchive(this.#containerId, this.#dir, archive);
    }

    /** The owner of the mailbox directory, from the header Docker sends with the directory */
    async #getOwner(): Promise<{ uid: number; gid: number }> {
        if (!this.#owner) {
            const archive = await this.#docker.getArchive(this.#containerId, this.#dir);
            const directory = archive ? readTar(archive).find(item => item.type === 'directory') : undefined;
            this.#owner = directory ? { uid: directory.uid, gid: directory.gid } : { uid: 0, gid: 0 };
        }
        return this.#owner;
    }
}
