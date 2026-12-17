/**
 * The mailbox protocol between the agent and js-controller.
 *
 * The mailbox is a directory in the ioBroker container, by default `/opt/iobroker/iobroker-data/docker-agent`.
 * js-controller creates it; a container without it is not served. The agent reads and writes the files through the
 * archive endpoints of the Docker API, so no port and no token are needed.
 *
 * | File              | Written by    | Content                                                    |
 * |-------------------|---------------|------------------------------------------------------------|
 * | `agent.json`      | agent         | {@link AgentFile}: the agent is there, and the image state |
 * | `request.json`    | js-controller | {@link RequestFile}: what the agent shall do               |
 * | `status.json`     | agent         | {@link StatusFile}: how the last request went              |
 * | `controller.json` | js-controller | {@link ControllerFile}: js-controller has started          |
 */

/** Version of the mailbox protocol. A reader ignores files with a higher major version */
export const PROTOCOL_VERSION = 1;

/** Names of the files in the mailbox */
export const MAILBOX_FILES = {
    agent: 'agent.json',
    request: 'request.json',
    status: 'status.json',
    controller: 'controller.json',
    /** Kept by the agent for itself: the settings of the image of the container, see {@link ImageFile} */
    image: 'image.json',
} as const;

/** The commands js-controller may put into `request.json` */
export type AgentCommand = 'update' | 'check';

/** All commands this agent understands */
export const AGENT_COMMANDS: readonly AgentCommand[] = ['update', 'check'];

/** An image, as the agent reports it */
export interface ImageInfo {
    /** The reference the container was created with, e.g. `iobroker/iobroker:latest` */
    ref: string;
    /** The image ID, `sha256:...` */
    id: string;
    /** The digest in the registry, `sha256:...`, if the image was pulled from one */
    digest?: string;
    /** The version from the label `org.opencontainers.image.version` or the variable `VERSION` of the image */
    version?: string;
    /** When the image was built, ISO 8601 */
    created?: string;
}

/** What the agent knows about a newer image */
export interface UpdateInfo {
    /** When the registry was asked, ms since epoch */
    checked: number;
    /** If the registry has another image for the tag of the container */
    available: boolean;
    /** The digest of the image in the registry */
    digest?: string;
    /** Why the check failed */
    error?: string;
}

/** `agent.json`: written by the agent at least every hour and whenever its content changes */
export interface AgentFile {
    /** {@link PROTOCOL_VERSION} */
    protocol: number;
    /** Always `iob-docker-agent` */
    agent: 'iob-docker-agent';
    /** Version of the agent */
    version: string;
    /** When the agent wrote this file, ms since epoch */
    seen: number;
    /** The commands the agent accepts in `request.json` */
    commands: AgentCommand[];
    /** The container the mailbox belongs to */
    container: {
        /** The container ID */
        id: string;
        /** The name of the container, without the leading `/` */
        name: string;
        /** The image the container runs */
        image: ImageInfo;
    };
    /** The result of the last check for a newer image */
    update?: UpdateInfo;
}

/** `request.json`: written by js-controller. A request is handled once: the agent remembers its ID in `status.json` */
export interface RequestFile {
    /** {@link PROTOCOL_VERSION} */
    protocol: number;
    /** A unique ID of the request, e.g. a UUID */
    id: string;
    /** What the agent shall do */
    command: AgentCommand;
    /** When the request was written, ms since epoch. The agent ignores requests older than one hour */
    ts: number;
    /** Who asked, e.g. `system.user.admin`; only logged */
    by?: string;
}

/** The steps of a request, in `status.json` */
export type RequestState =
    /** The new image is being pulled */
    | 'pulling'
    /** The old container is stopped and the new one created */
    | 'recreating'
    /** The new container runs, the agent waits until js-controller has started in it */
    | 'starting'
    /** Done: the container runs the new image */
    | 'done'
    /** Nothing to do: the registry has no other image for the tag */
    | 'upToDate'
    /** The new container did not start; the old one runs again */
    | 'rolledBack'
    /** The request failed; `message` says why */
    | 'failed'
    /** A `check` request is done; the result is in `agent.json` */
    | 'checked';

/** The states after which nothing happens any more */
export const FINAL_STATES: readonly RequestState[] = ['done', 'upToDate', 'rolledBack', 'failed', 'checked'];

/** `status.json`: written by the agent at every step of a request */
export interface StatusFile {
    /** {@link PROTOCOL_VERSION} */
    protocol: number;
    /** The ID of the request from `request.json` */
    requestId: string;
    /** The command of the request */
    command: AgentCommand;
    /** The step the request is in */
    state: RequestState;
    /** What went wrong, or a note to the result */
    message?: string;
    /** When the agent started with the request, ms since epoch */
    start: number;
    /** When the request ended, ms since epoch */
    end?: number;
    /** When the old container was stopped, ms since epoch; js-controller has to start after this */
    recreated?: number;
    /** The image before */
    from?: ImageInfo;
    /** The image after an update */
    to?: ImageInfo;
    /** The last lines of what the agent did */
    log: string[];
}

/**
 * `image.json`: the agent keeps here the settings of the image the container was created from. With the containerd
 * image store of Docker, an image can no longer be inspected once its tag points to a newer one; the agent needs its
 * settings to tell them from the ones given for the container.
 */
export interface ImageFile {
    /** {@link PROTOCOL_VERSION} */
    protocol: number;
    /** The image ID */
    id: string;
    /** What the agent reports about the image */
    info: ImageInfo;
    /** `Config` of the image */
    config: Record<string, unknown>;
}

/** `controller.json`: written by js-controller when it has started */
export interface ControllerFile {
    /** {@link PROTOCOL_VERSION} */
    protocol: number;
    /** When js-controller started, ms since epoch */
    started: number;
    /** The version of js-controller */
    version?: string;
}

/**
 * Checks the major version of a file of the mailbox
 *
 * @param data the parsed file
 */
export function isCompatible(data: unknown): data is { protocol: number } {
    return (
        typeof data === 'object' &&
        data !== null &&
        typeof (data as { protocol?: unknown }).protocol === 'number' &&
        Math.floor((data as { protocol: number }).protocol) === PROTOCOL_VERSION
    );
}

/**
 * Checks that the content of `request.json` is a request the agent can handle
 *
 * @param data the parsed file
 */
export function isRequestFile(data: unknown): data is RequestFile {
    if (!isCompatible(data)) {
        return false;
    }
    const request = data as Partial<RequestFile>;
    return (
        typeof request.id === 'string' &&
        /^[\w.:-]{1,100}$/.test(request.id) &&
        typeof request.ts === 'number' &&
        typeof request.command === 'string' &&
        AGENT_COMMANDS.includes(request.command) &&
        (request.by === undefined || typeof request.by === 'string')
    );
}
