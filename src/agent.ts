import type { Settings } from './config.js';
import type { DockerApi } from './dockerApi.js';
import type { ContainerInspect, ContainerSummary } from './dockerTypes.js';
import { checkForUpdate, describeImage } from './imageCheck.js';
import { normalizeRepository, parseImageRef } from './imageRef.js';
import type { Logger } from './log.js';
import { Mailbox } from './mailbox.js';
import {
    AGENT_COMMANDS,
    type AgentFile,
    FINAL_STATES,
    type ImageFile,
    type ImageInfo,
    isRequestFile,
    MAILBOX_FILES,
    PROTOCOL_VERSION,
    type RequestFile,
    type StatusFile,
    type UpdateInfo,
} from './protocol.js';
import { OLD_SUFFIX, type Sleep, Updater } from './updater.js';

/** How often a container without mailbox is asked again */
const SUPPORT_RECHECK_MS = 60_000;

/** What the agent keeps about one served container, by name: the ID changes with every update */
interface ContainerState {
    /** The current container ID */
    containerId: string;
    /** If the mailbox exists */
    supported: boolean;
    /** When the mailbox was looked for */
    supportCheckedAt: number;
    /** If the missing mailbox was logged */
    unsupportedLogged: boolean;
    /** The ID of the last request that was handled; undefined until `status.json` was read */
    handledRequestId?: string | null;
    /** mtime and size of `request.json` when it was read last */
    requestKey?: string;
    /** `agent.json` without `seen`, when it was written last */
    agentKey?: string;
    /** When `agent.json` was written last */
    agentWrittenAt: number;
    /** When the registry was asked last */
    checkedAt: number;
    /** The answer of the registry */
    update?: UpdateInfo;
    /** The image of the container */
    image?: ImageInfo;
    /** An update runs */
    busy: boolean;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Serves the mailboxes of the ioBroker containers on this Docker host */
export class Agent {
    readonly #docker: DockerApi;
    readonly #settings: Settings;
    readonly #log: Logger;
    readonly #version: string;
    readonly #updater: Updater;
    readonly #states = new Map<string, ContainerState>();
    /** `Config.Image` by container ID: `docker ps` shows the image ID once the tag points to a newer image */
    readonly #configImages = new Map<string, string>();
    readonly #running = new Set<Promise<unknown>>();

    /**
     * @param docker the Docker API
     * @param settings the settings
     * @param log the logger
     * @param version the version of the agent
     * @param sleep waits; replaced in tests
     */
    constructor(docker: DockerApi, settings: Settings, log: Logger, version: string, sleep?: Sleep) {
        this.#docker = docker;
        this.#settings = settings;
        this.#log = log;
        this.#version = version;
        this.#updater = new Updater(docker, settings.updater, log, id => this.#mailboxOf(id), sleep);
    }

    #mailboxOf(containerId: string): Mailbox {
        return new Mailbox(this.#docker, containerId, this.#settings.mailboxDir);
    }

    /**
     * If a container is served: by name, if IOB_CONTAINERS is set, otherwise by the repository of its image
     *
     * @param name container name
     * @param imageReference `Config.Image` of the container
     */
    isManaged(name: string, imageReference?: string): boolean {
        if (name.endsWith(OLD_SUFFIX)) {
            return false;
        }
        if (this.#settings.containers.length) {
            return this.#settings.containers.includes(name);
        }
        const parsed = imageReference ? parseImageRef(imageReference) : null;
        if (!parsed) {
            return false;
        }
        const repository = normalizeRepository(parsed.repository);
        return this.#settings.images.some(image => normalizeRepository(image) === repository);
    }

    /** Finishes updates that were running when the agent stopped */
    async recover(): Promise<void> {
        const containers = await this.#docker.listContainers(true);
        const managed = new Set<string>();
        for (const summary of containers) {
            const name = summary.Names[0]?.replace(/^\//, '') ?? '';
            const baseName = name.endsWith(OLD_SUFFIX) ? name.slice(0, -OLD_SUFFIX.length) : name;
            if (this.isManaged(baseName, await this.#configImage(summary))) {
                managed.add(baseName);
            }
        }
        await this.#updater.recover(name => managed.has(name));
    }

    /** Waits for the updates that run */
    async idle(): Promise<void> {
        while (this.#running.size) {
            await Promise.allSettled([...this.#running]);
        }
    }

    /** One round: every served container is looked at once */
    async tick(): Promise<void> {
        const containers = await this.#docker.listContainers();
        const seen = new Set<string>();
        for (const summary of containers) {
            seen.add(summary.Id);
            const name = summary.Names[0]?.replace(/^\//, '') ?? '';
            if (!name || !this.isManaged(name, await this.#configImage(summary))) {
                continue;
            }
            try {
                await this.#serve(name, summary.Id);
            } catch (error) {
                this.#log.warn(`${name}: ${messageOf(error)}`);
            }
        }
        for (const id of this.#configImages.keys()) {
            if (!seen.has(id)) {
                this.#configImages.delete(id);
            }
        }
    }

    async #configImage(summary: ContainerSummary): Promise<string | undefined> {
        let reference = this.#configImages.get(summary.Id);
        if (reference === undefined) {
            const container = await this.#docker.inspectContainer(summary.Id);
            reference = container?.Config.Image ?? '';
            this.#configImages.set(summary.Id, reference);
        }
        return reference || undefined;
    }

    async #serve(name: string, containerId: string): Promise<void> {
        let state = this.#states.get(name);
        if (state?.busy) {
            // the update creates a new container under the same name; the updater looks after it
            return;
        }
        if (!state || state.containerId !== containerId) {
            state = {
                containerId,
                supported: false,
                supportCheckedAt: 0,
                unsupportedLogged: state?.unsupportedLogged ?? false,
                agentWrittenAt: 0,
                checkedAt: 0,
                busy: false,
            };
            this.#states.set(name, state);
        }
        const now = Date.now();
        const mailbox = this.#mailboxOf(containerId);

        if (!state.supported) {
            if (now - state.supportCheckedAt < SUPPORT_RECHECK_MS) {
                return;
            }
            state.supportCheckedAt = now;
            state.supported = await mailbox.exists();
            if (!state.supported) {
                if (!state.unsupportedLogged) {
                    state.unsupportedLogged = true;
                    this.#log.info(
                        `${name}: no mailbox ${this.#settings.mailboxDir} yet; js-controller creates it from version 8.1 on`,
                    );
                }
                return;
            }
            this.#log.info(`${name}: serving the mailbox of container ${containerId.slice(0, 12)}`);
        }

        if (state.handledRequestId === undefined) {
            await this.#readLastStatus(name, state, mailbox);
        }

        const container = await this.#docker.inspectContainer(containerId);
        if (!container) {
            return;
        }
        if (!state.image) {
            state.image = await this.#imageOf(container, mailbox);
        }
        if (now - state.checkedAt >= this.#settings.checkIntervalMs) {
            await this.#check(name, state, container);
        }
        await this.#writeAgentFile(name, state, mailbox);

        const stat = await mailbox.stat(MAILBOX_FILES.request);
        if (!stat) {
            return;
        }
        const key = `${stat.mtime}|${stat.size}`;
        if (key === state.requestKey) {
            return;
        }
        state.requestKey = key;
        const request = await mailbox.readJson<RequestFile>(MAILBOX_FILES.request);
        if (!isRequestFile(request)) {
            if (request) {
                this.#log.warn(`${name}: ${MAILBOX_FILES.request} is not a request this agent understands`);
            }
            // maybe it was read while being written: read it again in the next round
            state.requestKey = undefined;
            return;
        }
        if (request.id === state.handledRequestId) {
            return;
        }
        state.handledRequestId = request.id;
        if (Math.abs(now - request.ts) > this.#settings.requestMaxAgeMs) {
            this.#log.warn(`${name}: ignoring the request ${request.id}: it is older than an hour`);
            return;
        }
        this.#log.info(`${name}: request ${request.id}: ${request.command}${request.by ? ` (by ${request.by})` : ''}`);
        await this.#handle(name, state, container, mailbox, request);
    }

    /**
     * Reads `status.json` once, to know the last handled request; a request that never ended is marked failed
     *
     * @param name container name
     * @param state what the agent keeps about the container
     * @param mailbox the mailbox of the container
     */
    async #readLastStatus(name: string, state: ContainerState, mailbox: Mailbox): Promise<void> {
        const status = await mailbox.readJson<StatusFile>(MAILBOX_FILES.status);
        state.handledRequestId = status?.requestId ?? null;
        if (status && !FINAL_STATES.includes(status.state)) {
            this.#log.warn(`${name}: the request ${status.requestId} was interrupted in the state ${status.state}`);
            status.state = 'failed';
            status.message = 'The agent stopped during the request';
            status.end = Date.now();
            await mailbox.writeJson(MAILBOX_FILES.status, status);
        }
    }

    /**
     * What the agent reports about the image of the container. While the image can be inspected, its settings are
     * kept in `image.json`; afterwards they come from there
     *
     * @param container the container
     * @param mailbox its mailbox
     */
    async #imageOf(container: ContainerInspect, mailbox: Mailbox): Promise<ImageInfo> {
        const reference = container.Config.Image ?? '';
        const image = await this.#docker.inspectImage(container.Image);
        const remembered = await mailbox.readJson<ImageFile>(MAILBOX_FILES.image).catch(() => null);
        if (!image) {
            return remembered?.id === container.Image ? remembered.info : { ref: reference, id: container.Image };
        }
        const info = describeImage(image, reference);
        if (remembered?.id !== image.Id) {
            const file: ImageFile = {
                protocol: PROTOCOL_VERSION,
                id: image.Id,
                info,
                config: (image.Config ?? {}) as Record<string, unknown>,
            };
            await mailbox.writeJson(MAILBOX_FILES.image, file);
        }
        return info;
    }

    async #check(name: string, state: ContainerState, container: ContainerInspect): Promise<void> {
        state.checkedAt = Date.now();
        try {
            state.update = await checkForUpdate(this.#docker, container);
        } catch (error) {
            state.update = { checked: Date.now(), available: false, error: messageOf(error) };
        }
        if (state.update.error) {
            this.#log.debug(`${name}: check for a newer image: ${state.update.error}`);
        } else if (state.update.available) {
            this.#log.info(`${name}: a newer image is available (${state.update.digest})`);
        }
    }

    async #writeAgentFile(name: string, state: ContainerState, mailbox: Mailbox): Promise<void> {
        const file: AgentFile = {
            protocol: PROTOCOL_VERSION,
            agent: 'iob-docker-agent',
            version: this.#version,
            seen: Date.now(),
            commands: [...AGENT_COMMANDS],
            container: {
                id: state.containerId,
                name,
                image: state.image ?? { ref: '', id: '' },
            },
            update: state.update,
        };
        const key = JSON.stringify({ ...file, seen: 0 });
        if (key === state.agentKey && file.seen - state.agentWrittenAt < this.#settings.heartbeatMs) {
            return;
        }
        await mailbox.writeJson(MAILBOX_FILES.agent, file);
        state.agentKey = key;
        state.agentWrittenAt = file.seen;
    }

    async #handle(
        name: string,
        state: ContainerState,
        container: ContainerInspect,
        mailbox: Mailbox,
        request: RequestFile,
    ): Promise<void> {
        if (request.command === 'check') {
            const start = Date.now();
            await this.#check(name, state, container);
            await this.#writeAgentFile(name, state, mailbox);
            const status: StatusFile = {
                protocol: PROTOCOL_VERSION,
                requestId: request.id,
                command: 'check',
                state: 'checked',
                start,
                end: Date.now(),
                message: state.update?.error ?? (state.update?.available ? 'A newer image is available' : 'Up to date'),
                log: [],
            };
            await mailbox.writeJson(MAILBOX_FILES.status, status);
            return;
        }

        state.busy = true;
        const running = this.#updater
            .update(container.Id, request)
            .catch(error => this.#log.error(`${name}: ${messageOf(error)}`))
            .finally(() => {
                state.busy = false;
                // the container is another one now: everything is read again
                this.#states.delete(name);
                this.#running.delete(running);
            });
        this.#running.add(running);
    }
}
