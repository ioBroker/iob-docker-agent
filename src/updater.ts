import type { DockerApi } from './dockerApi.js';
import type { ContainerConfig, ContainerInspect, ImageInspect } from './dockerTypes.js';
import { describeImage } from './imageCheck.js';
import { formatImageRef, parseImageRef } from './imageRef.js';
import type { Logger } from './log.js';
import type { Mailbox } from './mailbox.js';
import {
    type ControllerFile,
    FINAL_STATES,
    type ImageFile,
    MAILBOX_FILES,
    PROTOCOL_VERSION,
    type RequestFile,
    type RequestState,
    type StatusFile,
} from './protocol.js';
import { buildCreatePlan, reasonNotRecreatable } from './recreate.js';

/** The old container is kept under its name with this suffix until the new one works */
export const OLD_SUFFIX = '-iob-old';

/** How many lines of what the agent did are kept in `status.json` */
const MAX_LOG_LINES = 50;

/** Settings of an update */
export interface UpdaterSettings {
    /** Seconds ioBroker gets to stop; the stop timeout of the container counts if it is longer */
    stopTimeoutSec: number;
    /** How long js-controller may need to start in the new container */
    startTimeoutMs: number;
    /** How often the new container is looked at while waiting */
    waitPollMs: number;
    /** Inactivity timeout of the pull */
    pullTimeoutMs: number;
    /** Remove the old image when no container uses it any more */
    removeOldImage: boolean;
}

/** Gives the mailbox of a container */
export type MailboxOf = (containerId: string) => Mailbox;

/** Waits */
export type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Variables of the official image that describe the image itself and never come from the user */
const IMAGE_VARIABLES = ['BUILD', 'VERSION'];

/**
 * The settings of the old image when neither Docker nor `image.json` has them: the ones of the new image, plus the
 * variables that describe the old image, so they are dropped and the new image sets them
 *
 * @param container the old container
 * @param newImage the new image
 */
export function assumedOldImageConfig(container: ContainerInspect, newImage: ImageInspect): ContainerConfig {
    const config = structuredClone(newImage.Config ?? {});
    const own = (container.Config.Env ?? []).filter(item => IMAGE_VARIABLES.includes(item.split('=')[0]));
    config.Env = [...(config.Env ?? []), ...own];
    return config;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Writes `status.json` at every step; a failed write is logged and does not stop the update */
class StatusReporter {
    /** The container whose mailbox is written; changes from the old to the new container and back */
    containerId: string;
    readonly status: StatusFile;
    readonly #mailboxOf: MailboxOf;
    readonly #log: Logger;
    readonly #name: string;

    constructor(mailboxOf: MailboxOf, containerId: string, status: StatusFile, log: Logger, name: string) {
        this.#mailboxOf = mailboxOf;
        this.containerId = containerId;
        this.status = status;
        this.#log = log;
        this.#name = name;
    }

    #addLine(line: string): void {
        this.status.log.push(`${new Date().toISOString()} ${line}`);
        if (this.status.log.length > MAX_LOG_LINES) {
            this.status.log.splice(0, this.status.log.length - MAX_LOG_LINES);
        }
    }

    async #write(): Promise<void> {
        try {
            await this.#mailboxOf(this.containerId).writeJson(MAILBOX_FILES.status, this.status);
        } catch (error) {
            this.#log.warn(`${this.#name}: cannot write ${MAILBOX_FILES.status}: ${messageOf(error)}`);
        }
    }

    /**
     * Goes to the next step
     *
     * @param state the step
     * @param line what happens
     */
    async step(state: RequestState, line: string): Promise<void> {
        this.#log.info(`${this.#name}: ${line}`);
        this.status.state = state;
        this.#addLine(line);
        await this.#write();
    }

    /**
     * Adds a line
     *
     * @param line what happened
     * @param level the log level
     */
    async note(line: string, level: 'info' | 'warn' = 'info'): Promise<void> {
        this.#log[level](`${this.#name}: ${line}`);
        this.#addLine(line);
        await this.#write();
    }

    /**
     * Ends the request
     *
     * @param state the final state
     * @param message the result
     */
    async finish(state: RequestState, message: string): Promise<StatusFile> {
        this.#log[state === 'failed' || state === 'rolledBack' ? 'warn' : 'info'](`${this.#name}: ${message}`);
        this.status.state = state;
        this.status.message = message;
        this.status.end = Date.now();
        this.#addLine(message);
        await this.#write();
        return this.status;
    }
}

/** Updates a container to the newest image of its tag, and restores the old one if the new one does not start */
export class Updater {
    readonly #docker: DockerApi;
    readonly #settings: UpdaterSettings;
    readonly #log: Logger;
    readonly #mailboxOf: MailboxOf;
    readonly #sleep: Sleep;

    /**
     * @param docker the Docker API
     * @param settings timeouts and options
     * @param log the logger
     * @param mailboxOf gives the mailbox of a container
     * @param sleep waits; replaced in tests
     */
    constructor(docker: DockerApi, settings: UpdaterSettings, log: Logger, mailboxOf: MailboxOf, sleep = defaultSleep) {
        this.#docker = docker;
        this.#settings = settings;
        this.#log = log;
        this.#mailboxOf = mailboxOf;
        this.#sleep = sleep;
    }

    /**
     * Pulls the image of the tag of the container; if it is another one, creates the container again from it:
     * stop, rename the old one to `<name>-iob-old`, create and start the new one, wait for js-controller in it.
     * If js-controller does not start, the new container is removed and the old one started again.
     *
     * @param containerId the container
     * @param request the request from the mailbox
     */
    async update(containerId: string, request: RequestFile): Promise<StatusFile> {
        const container = await this.#docker.inspectContainer(containerId);
        const name = container?.Name.replace(/^\//, '') ?? containerId;
        const reporter = new StatusReporter(
            this.#mailboxOf,
            containerId,
            {
                protocol: PROTOCOL_VERSION,
                requestId: request.id,
                command: 'update',
                state: 'pulling',
                start: Date.now(),
                log: [],
            },
            this.#log,
            name,
        );
        try {
            if (!container) {
                throw new Error('The container is gone');
            }
            return await this.#update(container, name, reporter);
        } catch (error) {
            return reporter.finish('failed', messageOf(error));
        }
    }

    async #update(container: ContainerInspect, name: string, reporter: StatusReporter): Promise<StatusFile> {
        const docker = this.#docker;
        const reason = reasonNotRecreatable(container);
        if (reason) {
            throw new Error(reason);
        }
        const reference = container.Config.Image ?? '';
        const parsed = parseImageRef(reference);
        if (!parsed) {
            throw new Error(`The container was created from an image ID (${reference}), not from a tag`);
        }
        if (parsed.digest) {
            throw new Error(`The image is pinned to a digest (${reference})`);
        }
        let oldImage = await docker.inspectImage(container.Image);
        if (oldImage) {
            reporter.status.from = describeImage(oldImage, reference);
        } else {
            // the containerd image store drops the entry of an image once its tag points to another one
            const remembered = await this.#mailboxOf(container.Id)
                .readJson<ImageFile>(MAILBOX_FILES.image)
                .catch(() => null);
            if (remembered?.id === container.Image) {
                oldImage = { Id: remembered.id, Config: remembered.config as ContainerConfig };
                reporter.status.from = remembered.info;
            } else {
                reporter.status.from = { ref: reference, id: container.Image };
            }
        }
        if (await docker.inspectContainer(`${name}${OLD_SUFFIX}`)) {
            throw new Error(`The container ${name}${OLD_SUFFIX} is left from an earlier update: remove it first`);
        }

        const tagged = formatImageRef(parsed);
        await reporter.step('pulling', `Pulling ${tagged}`);
        await docker.pull(parsed.repository, parsed.tag, this.#settings.pullTimeoutMs);
        const newImage = await docker.inspectImage(tagged);
        if (!newImage) {
            throw new Error(`${tagged} is not there after the pull`);
        }
        if (newImage.Id === container.Image) {
            return reporter.finish('upToDate', `The container already runs the newest image of ${tagged}`);
        }
        reporter.status.to = describeImage(newImage, reference);
        if (!oldImage) {
            await reporter.note(
                'The settings of the old image are unknown: the ones of the new image are taken, and BUILD and VERSION of the old one are dropped',
                'warn',
            );
            oldImage = { Id: container.Image, Config: assumedOldImageConfig(container, newImage) };
        }

        const drivers: Record<string, string> = {};
        for (const network of Object.keys(container.NetworkSettings?.Networks ?? {})) {
            try {
                drivers[network] = (await docker.inspectNetwork(network)).Driver;
            } catch (error) {
                this.#log.debug(`${name}: cannot inspect network ${network}: ${messageOf(error)}`);
            }
        }
        const plan = buildCreatePlan(container, oldImage, reference, newImage.Id, drivers);

        const stopTimeout = Math.max(container.Config.StopTimeout ?? 0, this.#settings.stopTimeoutSec);
        await reporter.step('recreating', `Stopping ${name} (up to ${stopTimeout} s)`);
        const recreated = Date.now();
        reporter.status.recreated = recreated;
        await docker.stopContainer(container.Id, stopTimeout);
        await docker.renameContainer(container.Id, `${name}${OLD_SUFFIX}`);

        let newId: string | undefined;
        try {
            const created = await docker.createContainer(plan.name, plan.body);
            newId = created.Id;
            for (const warning of created.Warnings ?? []) {
                await reporter.note(`Docker: ${warning}`, 'warn');
            }
            for (const network of plan.extraNetworks) {
                await docker.connectNetwork(network.name, newId, network.endpoint);
            }
            reporter.containerId = newId;
            await docker.startContainer(newId);
            await reporter.step(
                'starting',
                `Started the new container ${newId.slice(0, 12)}, waiting for js-controller`,
            );
            await this.#waitForController(newId, recreated);
        } catch (error) {
            await reporter.note(`The new container did not come up: ${messageOf(error)}`, 'warn');
            await this.#rollback(container.Id, newId, name, reporter);
            return reporter.finish('rolledBack', `${messageOf(error)}. The old container runs again`);
        }

        await this.#cleanUp(container.Id, container.Image, newImage.Id, reporter);
        const target = reporter.status.to.version ?? reporter.status.to.digest ?? newImage.Id;
        return reporter.finish('done', `Updated to ${target}`);
    }

    /**
     * Removes the old container and, if asked to, its image
     *
     * @param oldId the old container
     * @param oldImageId the image of the old container
     * @param newImageId the image of the new container
     * @param reporter writes the status
     */
    async #cleanUp(oldId: string, oldImageId: string, newImageId: string, reporter: StatusReporter): Promise<void> {
        await this.#docker.removeContainer(oldId);
        if (this.#settings.removeOldImage && oldImageId && oldImageId !== newImageId) {
            const removed = await this.#docker.removeImage(oldImageId).catch(() => false);
            await reporter.note(
                removed
                    ? `Removed the old image ${oldImageId.slice(7, 19)}`
                    : `Kept the old image ${oldImageId.slice(7, 19)}: it is still used`,
            );
        }
    }

    /**
     * Waits until js-controller in the new container has written `controller.json` after the old one stopped
     *
     * @param containerId the new container
     * @param since when the old container was stopped
     * @param deadline until when to wait
     */
    async #waitForController(
        containerId: string,
        since: number,
        deadline = Date.now() + this.#settings.startTimeoutMs,
    ): Promise<void> {
        const mailbox = this.#mailboxOf(containerId);
        for (;;) {
            await this.#sleep(this.#settings.waitPollMs);
            const container = await this.#docker.inspectContainer(containerId);
            if (!container) {
                throw new Error('The new container is gone');
            }
            const state = container.State;
            if (!state.Running && !state.Restarting) {
                throw new Error(`The new container stopped with exit code ${state.ExitCode ?? '?'}`);
            }
            if ((container.RestartCount ?? 0) >= 3) {
                throw new Error(`The new container restarted ${container.RestartCount} times`);
            }
            if (state.Health?.Status === 'unhealthy') {
                throw new Error('The health check of the new container fails');
            }
            if (state.Running) {
                const controller = await mailbox.readJson<ControllerFile>(MAILBOX_FILES.controller).catch(() => null);
                if (controller && controller.started >= since) {
                    return;
                }
            }
            if (Date.now() > deadline) {
                throw new Error(
                    `js-controller did not start within ${Math.round(this.#settings.startTimeoutMs / 60_000)} minutes`,
                );
            }
        }
    }

    /**
     * Removes the new container and starts the old one again under its name
     *
     * @param oldId the old container
     * @param newId the new container, if it was created
     * @param name the name of the container
     * @param reporter writes the status
     */
    async #rollback(oldId: string, newId: string | undefined, name: string, reporter: StatusReporter): Promise<void> {
        if (newId) {
            await this.#docker.stopContainer(newId, 30).catch(() => undefined);
            await this.#docker.removeContainer(newId);
        }
        await this.#docker.renameContainer(oldId, name);
        reporter.containerId = oldId;
        await this.#docker.startContainer(oldId);
        await reporter.note(`Started the old container ${oldId.slice(0, 12)} again`);
    }

    /**
     * Finishes updates that were running when the agent stopped: a container `<name>-iob-old` with an unfinished
     * `status.json` means the agent stopped between stopping the old container and the end.
     *
     * @param isManaged if a container name belongs to this agent
     */
    async recover(isManaged: (name: string) => boolean): Promise<void> {
        const containers = await this.#docker.listContainers(true);
        for (const summary of containers) {
            const oldName = summary.Names[0]?.replace(/^\//, '') ?? '';
            if (!oldName.endsWith(OLD_SUFFIX)) {
                continue;
            }
            const name = oldName.slice(0, -OLD_SUFFIX.length);
            if (!isManaged(name)) {
                continue;
            }
            try {
                await this.#recoverOne(summary.Id, name);
            } catch (error) {
                this.#log.error(`${name}: cannot finish the interrupted update: ${messageOf(error)}`);
            }
        }
    }

    async #recoverOne(oldId: string, name: string): Promise<void> {
        const current = await this.#docker.inspectContainer(name);
        const mailboxContainer = current?.Id ?? oldId;
        const status = await this.#mailboxOf(mailboxContainer)
            .readJson<StatusFile>(MAILBOX_FILES.status)
            .catch(() => null);
        if (!status || FINAL_STATES.includes(status.state)) {
            this.#log.warn(`${name}: the container ${name}${OLD_SUFFIX} is left from an earlier update; remove it`);
            return;
        }
        const reporter = new StatusReporter(this.#mailboxOf, mailboxContainer, status, this.#log, name);
        await reporter.note('The agent was restarted during the update, it goes on');
        if (!current) {
            await this.#docker.renameContainer(oldId, name);
            reporter.containerId = oldId;
            await this.#docker.startContainer(oldId);
            await reporter.finish(
                'rolledBack',
                'The update was interrupted before the new container existed. The old container runs again',
            );
            return;
        }
        const since = status.recreated ?? status.start;
        try {
            if (!current.State.Running) {
                await this.#docker.startContainer(current.Id);
            }
            await this.#waitForController(current.Id, since, since + this.#settings.startTimeoutMs);
        } catch (error) {
            await this.#rollback(oldId, current.Id, name, reporter);
            await reporter.finish('rolledBack', `${messageOf(error)}. The old container runs again`);
            return;
        }
        const old = await this.#docker.inspectContainer(oldId);
        await this.#cleanUp(oldId, old?.Image ?? '', current.Image, reporter);
        await reporter.finish('done', `Updated to ${status.to?.version ?? status.to?.digest ?? current.Image}`);
    }
}
