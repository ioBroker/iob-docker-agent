/**
 * An in-memory Docker Engine API for the tests: containers, images, a registry, networks, volumes and the archive
 * endpoints. It behaves like Docker where the agent depends on it: the configuration of a container is the one of its
 * image merged with what was given at create time, an image volume without a bind gets a new anonymous volume, a name
 * can be used by one container only, and an image used by a container cannot be removed.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { posix } from 'node:path';

import { DockerApi } from '../src/dockerApi.js';
import type {
    ContainerConfig,
    ContainerInspect,
    CreateContainerBody,
    EndpointSettings,
    HostConfig,
    ImageInspect,
    MountPoint,
} from '../src/dockerTypes.js';
import { createTar, readTar } from '../src/tar.js';

/** A file or directory in a volume or in the file system of a container */
interface Entry {
    type: 'file' | 'dir';
    content: Buffer;
    uid: number;
    gid: number;
    mtime: number;
}

type Storage = Map<string, Entry>;

/** A container of the fake */
export interface FakeContainer {
    id: string;
    name: string;
    image: string;
    config: ContainerConfig;
    hostConfig: HostConfig;
    mounts: MountPoint[];
    networks: Record<string, EndpointSettings>;
    status: 'created' | 'running' | 'exited';
    exitCode: number;
    health?: string;
    restartCount: number;
    rootfs: Storage;
}

/** An image of the fake */
export interface FakeImage {
    id: string;
    digest: string;
    config: ContainerConfig;
    /** `repository@digest` of every pull, as Docker keeps them */
    repoDigests: string[];
}

let counter = 0;
function newId(prefix: string): string {
    counter++;
    return `${prefix}${counter.toString(16).padStart(8, '0')}${'0'.repeat(56)}`.slice(0, 64);
}

function mergeEnv(image: string[] = [], given: string[] = []): string[] {
    const result = new Map<string, string>();
    for (const item of [...image, ...given]) {
        result.set(item.split('=')[0], item);
    }
    return [...result.values()];
}

/** The fake Docker */
export class FakeDocker {
    readonly containers = new Map<string, FakeContainer>();
    readonly images = new Map<string, FakeImage>();
    /** Tag (`repo:tag`) to image ID, locally */
    readonly tags = new Map<string, string>();
    /** Tag to image, in the registry */
    readonly registry = new Map<string, FakeImage>();
    readonly volumes = new Map<string, Storage>();
    readonly networks = new Map<string, { Id: string; Name: string; Driver: string }>();
    /** Every call, e.g. `POST /containers/create` */
    readonly calls: string[] = [];
    /**
     * Like the containerd image store of Docker 29: an image whose tag moves to another image can no longer be
     * inspected, although its containers still run it
     */
    containerdStore = false;
    /** Called when a container starts; simulates what runs in it */
    onStart: (container: FakeContainer, docker: FakeDocker) => void = () => {};

    #server: http.Server | undefined;

    /** Starts the server and returns a client for it */
    async start(): Promise<DockerApi> {
        this.#server = http.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', (chunk: Buffer) => chunks.push(chunk));
            request.on('end', () => {
                try {
                    this.#handle(request, Buffer.concat(chunks), response);
                } catch (error) {
                    this.#send(response, 500, { message: (error as Error).message });
                }
            });
        });
        await new Promise<void>(resolve => this.#server!.listen(0, '127.0.0.1', resolve));
        const { port } = this.#server.address() as AddressInfo;
        return new DockerApi({ host: '127.0.0.1', port }, 5_000);
    }

    /** Stops the server */
    async stop(): Promise<void> {
        await new Promise<void>(resolve => this.#server?.close(() => resolve()));
    }

    /**
     * Adds an image to the registry
     *
     * @param tag e.g. `iobroker/iobroker:latest`
     * @param config its configuration
     */
    publish(tag: string, config: ContainerConfig): FakeImage {
        const image: FakeImage = {
            id: `sha256:${newId('i')}`,
            digest: `sha256:${newId('d')}`,
            config,
            repoDigests: [],
        };
        this.registry.set(tag, image);
        return image;
    }

    /**
     * Pulls a tag from the registry, as `docker pull` does
     *
     * @param tag e.g. `iobroker/iobroker:latest`
     */
    pull(tag: string): FakeImage {
        const image = this.registry.get(tag);
        if (!image) {
            throw new Error(`manifest for ${tag} not found`);
        }
        const previous = this.tags.get(tag);
        const repoDigest = `${tag.slice(0, tag.lastIndexOf(':'))}@${image.digest}`;
        if (!image.repoDigests.includes(repoDigest)) {
            image.repoDigests.push(repoDigest);
        }
        this.images.set(image.id, image);
        this.tags.set(tag, image.id);
        if (this.containerdStore && previous && previous !== image.id && ![...this.tags.values()].includes(previous)) {
            this.images.delete(previous);
        }
        return image;
    }

    /**
     * Adds a network
     *
     * @param name its name
     * @param driver its driver
     */
    addNetwork(name: string, driver: string): void {
        this.networks.set(name, { Id: newId('n'), Name: name, Driver: driver });
    }

    /**
     * Creates a container as `docker create` does
     *
     * @param name its name
     * @param body the configuration
     */
    create(name: string, body: CreateContainerBody): FakeContainer {
        if (this.findContainer(name)) {
            throw Object.assign(new Error(`Conflict. The container name "/${name}" is already in use`), { code: 409 });
        }
        const imageId = this.tags.get(body.Image ?? '') ?? body.Image ?? '';
        const image = this.images.get(imageId);
        if (!image) {
            throw Object.assign(new Error(`No such image: ${body.Image}`), { code: 404 });
        }
        const { HostConfig: hostConfig, NetworkingConfig: networking, ...given } = structuredClone(body);
        const imageConfig = image.config;
        const config: ContainerConfig = {
            ...structuredClone(imageConfig),
            ...given,
            Env: mergeEnv(imageConfig.Env ?? [], given.Env ?? []),
            Labels: { ...(imageConfig.Labels ?? {}), ...(given.Labels ?? {}) },
            Volumes: { ...(imageConfig.Volumes ?? {}), ...(given.Volumes ?? {}) },
            ExposedPorts: { ...(imageConfig.ExposedPorts ?? {}), ...(given.ExposedPorts ?? {}) },
            Image: body.Image,
        };
        const id = newId('c');
        config.Hostname ??= id.slice(0, 12);
        const mounts: MountPoint[] = [];
        for (const bind of hostConfig.Binds ?? []) {
            const [source, destination, options] = bind.split(':');
            const isVolume = !source.startsWith('/');
            if (isVolume && !this.volumes.has(source)) {
                this.volumes.set(source, new Map());
            }
            mounts.push({
                Type: isVolume ? 'volume' : 'bind',
                Name: isVolume ? source : undefined,
                Source: source,
                Destination: destination,
                RW: options !== 'ro',
            });
        }
        for (const target of Object.keys(config.Volumes ?? {})) {
            if (!mounts.some(mount => mount.Destination === target)) {
                const volume = newId('v');
                this.volumes.set(volume, new Map());
                mounts.push({ Type: 'volume', Name: volume, Destination: target, RW: true });
            }
        }
        const networks: Record<string, EndpointSettings> = {};
        const mode = hostConfig.NetworkMode ?? 'default';
        if (mode !== 'host' && mode !== 'none') {
            const endpoints = networking?.EndpointsConfig ?? { [mode === 'default' ? 'bridge' : mode]: {} };
            if (Object.keys(endpoints).length > 1) {
                throw Object.assign(new Error('Container cannot be connected to network endpoints'), { code: 400 });
            }
            for (const [network, endpoint] of Object.entries(endpoints)) {
                networks[network] = { ...endpoint, Aliases: [...(endpoint.Aliases ?? []), id.slice(0, 12)] };
            }
        }
        const container: FakeContainer = {
            id,
            name,
            image: image.id,
            config,
            hostConfig,
            mounts,
            networks,
            status: 'created',
            exitCode: 0,
            restartCount: 0,
            rootfs: new Map(),
        };
        this.containers.set(id, container);
        return container;
    }

    /**
     * Finds a container by ID, short ID or name
     *
     * @param idOrName ID or name
     */
    findContainer(idOrName: string): FakeContainer | undefined {
        const name = idOrName.replace(/^\//, '');
        for (const container of this.containers.values()) {
            if (
                container.id === idOrName ||
                container.name === name ||
                (idOrName.length >= 12 && container.id.startsWith(idOrName))
            ) {
                return container;
            }
        }
        return undefined;
    }

    /**
     * Starts a container
     *
     * @param container the container
     */
    startContainer(container: FakeContainer): void {
        container.status = 'running';
        container.exitCode = 0;
        this.onStart(container, this);
    }

    #resolve(container: FakeContainer, path: string): { storage: Storage; key: string } {
        const mount = container.mounts
            .filter(
                item =>
                    item.Type === 'volume' && (path === item.Destination || path.startsWith(`${item.Destination}/`)),
            )
            .sort((a, b) => b.Destination.length - a.Destination.length)[0];
        if (mount?.Name) {
            return { storage: this.volumes.get(mount.Name)!, key: path.slice(mount.Destination.length) || '/' };
        }
        return { storage: container.rootfs, key: path };
    }

    /**
     * Writes a file into a container, creating its directories
     *
     * @param container the container
     * @param path absolute path
     * @param content the content
     * @param owner uid and gid
     */
    writeFile(container: FakeContainer, path: string, content: string, owner = { uid: 1000, gid: 1000 }): void {
        this.mkdir(container, posix.dirname(path), owner);
        const { storage, key } = this.#resolve(container, path);
        storage.set(key, { type: 'file', content: Buffer.from(content), ...owner, mtime: Date.now() });
    }

    /**
     * Creates a directory with its parents
     *
     * @param container the container
     * @param path absolute path
     * @param owner uid and gid
     */
    mkdir(container: FakeContainer, path: string, owner = { uid: 1000, gid: 1000 }): void {
        const parts = path.split('/').filter(Boolean);
        for (let i = 1; i <= parts.length; i++) {
            const dir = `/${parts.slice(0, i).join('/')}`;
            const { storage, key } = this.#resolve(container, dir);
            if (!storage.has(key)) {
                storage.set(key, { type: 'dir', content: Buffer.alloc(0), ...owner, mtime: Date.now() });
            }
        }
    }

    /**
     * Reads a file of a container
     *
     * @param container the container
     * @param path absolute path
     */
    readFile(container: FakeContainer, path: string): string | undefined {
        const { storage, key } = this.#resolve(container, path);
        const entry = storage.get(key);
        return entry?.type === 'file' ? entry.content.toString() : undefined;
    }

    /**
     * Owner of a file of a container
     *
     * @param container the container
     * @param path absolute path
     */
    ownerOf(container: FakeContainer, path: string): { uid: number; gid: number } | undefined {
        const { storage, key } = this.#resolve(container, path);
        const entry = storage.get(key);
        return entry ? { uid: entry.uid, gid: entry.gid } : undefined;
    }

    #inspect(container: FakeContainer): ContainerInspect {
        return structuredClone({
            Id: container.id,
            Name: `/${container.name}`,
            Image: container.image,
            RestartCount: container.restartCount,
            State: {
                Status: container.status,
                Running: container.status === 'running',
                Restarting: false,
                ExitCode: container.exitCode,
                Health: container.health ? { Status: container.health } : null,
            },
            Config: container.config,
            HostConfig: container.hostConfig,
            Mounts: container.mounts,
            NetworkSettings: { Networks: container.networks },
        });
    }

    #inspectImage(image: FakeImage): ImageInspect {
        const tags = [...this.tags.entries()].filter(([, id]) => id === image.id).map(([tag]) => tag);
        return structuredClone({
            Id: image.id,
            RepoTags: tags,
            RepoDigests: image.repoDigests,
            Created: '2026-12-01T00:00:00Z',
            Config: image.config,
        });
    }

    #send(response: http.ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
        const payload =
            body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
        response.writeHead(status, { 'Content-Length': payload.length, ...headers });
        response.end(payload);
    }

    #handle(request: http.IncomingMessage, body: Buffer, response: http.ServerResponse): void {
        const url = new URL(request.url ?? '/', 'http://docker');
        const method = request.method ?? 'GET';
        const path = url.pathname;
        this.calls.push(`${method} ${path}`);
        const query = url.searchParams;
        const fail = (error: Error & { code?: number }): void =>
            this.#send(response, error.code ?? 500, { message: error.message });

        if (method === 'GET' && path === '/version') {
            return this.#send(response, 200, {
                Version: '27.0.0-fake',
                ApiVersion: '1.46',
                Os: 'linux',
                Arch: 'amd64',
            });
        }
        if (method === 'GET' && path === '/containers/json') {
            const all = query.get('all') === '1';
            return this.#send(
                response,
                200,
                [...this.containers.values()]
                    .filter(container => all || container.status === 'running')
                    .map(container => ({
                        Id: container.id,
                        Names: [`/${container.name}`],
                        // like Docker: the image ID once the tag points to another image
                        Image:
                            this.tags.get(container.config.Image ?? '') === container.image
                                ? container.config.Image
                                : container.image,
                        ImageID: container.image,
                        State: container.status,
                        Labels: container.config.Labels,
                    })),
            );
        }
        if (method === 'POST' && path === '/containers/create') {
            try {
                const container = this.create(
                    query.get('name') ?? newId('n'),
                    JSON.parse(body.toString()) as CreateContainerBody,
                );
                return this.#send(response, 201, { Id: container.id, Warnings: [] });
            } catch (error) {
                return fail(error as Error);
            }
        }
        if (method === 'POST' && path === '/images/create') {
            const tag = `${query.get('fromImage')}:${query.get('tag')}`;
            try {
                this.pull(tag);
                return this.#send(response, 200, Buffer.from(`{"status":"Pulling from ${tag}"}\n{"status":"Done"}\n`));
            } catch (error) {
                return this.#send(response, 200, Buffer.from(`{"error":"${(error as Error).message}"}\n`));
            }
        }
        let match = /^\/distribution\/(.+)\/json$/.exec(path);
        if (match && method === 'GET') {
            const image = this.registry.get(match[1]);
            return image
                ? this.#send(response, 200, { Descriptor: { digest: image.digest } })
                : this.#send(response, 404, { message: `manifest unknown: ${match[1]}` });
        }
        match = /^\/images\/(.+)\/json$/.exec(path);
        if (match && method === 'GET') {
            const image = this.images.get(this.tags.get(match[1]) ?? match[1]);
            return image
                ? this.#send(response, 200, this.#inspectImage(image))
                : this.#send(response, 404, { message: 'No such image' });
        }
        match = /^\/images\/(.+)$/.exec(path);
        if (match && method === 'DELETE') {
            const id = decodeURIComponent(match[1]);
            if ([...this.containers.values()].some(container => container.image === id)) {
                return this.#send(response, 409, { message: 'image is being used by a container' });
            }
            this.images.delete(id);
            return this.#send(response, 200, []);
        }
        match = /^\/networks\/([^/]+)(\/connect)?$/.exec(path);
        if (match) {
            const network = this.networks.get(decodeURIComponent(match[1]));
            if (!network) {
                return this.#send(response, 404, { message: 'network not found' });
            }
            if (method === 'GET' && !match[2]) {
                return this.#send(response, 200, network);
            }
            const { Container, EndpointConfig } = JSON.parse(body.toString()) as {
                Container: string;
                EndpointConfig: EndpointSettings;
            };
            const container = this.findContainer(Container);
            if (!container) {
                return this.#send(response, 404, { message: 'No such container' });
            }
            container.networks[network.Name] = { ...EndpointConfig };
            return this.#send(response, 200);
        }
        match = /^\/containers\/([^/]+)(?:\/(json|start|stop|rename|archive))?$/.exec(path);
        if (match) {
            const container = this.findContainer(decodeURIComponent(match[1]));
            if (!container) {
                return this.#send(response, 404, { message: `No such container: ${match[1]}` });
            }
            const action = match[2];
            if (method === 'GET' && action === 'json') {
                return this.#send(response, 200, this.#inspect(container));
            }
            if (method === 'POST' && action === 'start') {
                if (container.status === 'running') {
                    return this.#send(response, 304);
                }
                this.startContainer(container);
                return this.#send(response, 204);
            }
            if (method === 'POST' && action === 'stop') {
                if (container.status !== 'running') {
                    return this.#send(response, 304);
                }
                container.status = 'exited';
                return this.#send(response, 204);
            }
            if (method === 'POST' && action === 'rename') {
                const name = query.get('name') ?? '';
                if (this.findContainer(name)) {
                    return this.#send(response, 409, { message: `name ${name} is in use` });
                }
                container.name = name;
                return this.#send(response, 204);
            }
            if (method === 'DELETE' && !action) {
                if (container.status === 'running' && query.get('force') !== '1') {
                    return this.#send(response, 409, { message: 'container is running' });
                }
                this.containers.delete(container.id);
                return this.#send(response, 204);
            }
            if (action === 'archive') {
                return this.#archive(container, method, query, body, response);
            }
        }
        this.#send(response, 404, { message: `page not found: ${method} ${path}` });
    }

    #archive(
        container: FakeContainer,
        method: string,
        query: URLSearchParams,
        body: Buffer,
        response: http.ServerResponse,
    ): void {
        const path = query.get('path') ?? '';
        const { storage, key } = this.#resolve(container, path);
        const entry = storage.get(key);
        if (method === 'PUT') {
            if (entry?.type !== 'dir') {
                return this.#send(response, 404, { message: `Could not find the file ${path} in container` });
            }
            for (const file of readTar(body)) {
                const target = this.#resolve(container, posix.join(path, file.name));
                target.storage.set(target.key.replace(/\/$/, ''), {
                    type: file.type === 'directory' ? 'dir' : 'file',
                    content: file.content,
                    uid: query.get('copyUIDGID') === '1' ? file.uid : 0,
                    gid: query.get('copyUIDGID') === '1' ? file.gid : 0,
                    mtime: Date.now(),
                });
            }
            return this.#send(response, 200);
        }
        if (!entry) {
            return this.#send(response, 404, { message: `Could not find the file ${path} in container` });
        }
        const stat = {
            name: posix.basename(path),
            size: entry.content.length,
            mode: entry.type === 'dir' ? 0x80000000 | 0o755 : 0o644,
            mtime: new Date(entry.mtime).toISOString(),
            linkTarget: '',
        };
        const header = { 'X-Docker-Container-Path-Stat': Buffer.from(JSON.stringify(stat)).toString('base64') };
        if (method === 'HEAD') {
            response.writeHead(200, header);
            return void response.end();
        }
        const base = posix.basename(path);
        const entries = [
            {
                name: base,
                type: entry.type === 'dir' ? ('directory' as const) : ('file' as const),
                content: entry.content,
                uid: entry.uid,
                gid: entry.gid,
                mtime: entry.mtime,
            },
        ];
        if (entry.type === 'dir') {
            for (const [itemKey, item] of storage) {
                if (itemKey.startsWith(`${key}/`) && item.type === 'file') {
                    entries.push({
                        name: `${base}/${itemKey.slice(key.length + 1)}`,
                        type: 'file',
                        content: item.content,
                        uid: item.uid,
                        gid: item.gid,
                        mtime: item.mtime,
                    });
                }
            }
        }
        this.#send(response, 200, createTar(entries), header);
    }
}
