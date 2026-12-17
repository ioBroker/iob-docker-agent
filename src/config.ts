import { LOG_LEVELS, type LogLevel } from './log.js';
import type { UpdaterSettings } from './updater.js';

/** The official ioBroker images; containers of these are served unless IOB_CONTAINERS names others */
export const OFFICIAL_IMAGES = ['iobroker/iobroker', 'buanet/iobroker', 'ghcr.io/buanet/iobroker'];

/** The mailbox in the official image */
export const DEFAULT_MAILBOX_DIR = '/opt/iobroker/iobroker-data/docker-agent';

/** All settings of the agent */
export interface Settings {
    /** DOCKER_HOST, if given */
    dockerHost?: string;
    /** Names of the containers to serve; empty: every container of one of {@link images} */
    containers: string[];
    /** Repositories whose containers are served when {@link containers} is empty */
    images: string[];
    /** Absolute path of the mailbox in the containers */
    mailboxDir: string;
    /** How often the mailboxes are read */
    pollIntervalMs: number;
    /** How often the registry is asked for a newer image */
    checkIntervalMs: number;
    /** `agent.json` is written at least this often, so js-controller knows the agent is there */
    heartbeatMs: number;
    /** Requests older than this are ignored */
    requestMaxAgeMs: number;
    /** Settings of an update */
    updater: UpdaterSettings;
    /** Least log level */
    logLevel: LogLevel;
}

function list(value: string | undefined): string[] {
    return (value ?? '')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

function number(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number): number {
    const value = env[name];
    if (value === undefined || value.trim() === '') {
        return fallback;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < minimum) {
        throw new Error(`${name}="${value}" is not a number of at least ${minimum}`);
    }
    return parsed;
}

function boolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
    const value = env[name]?.trim().toLowerCase();
    if (!value) {
        return fallback;
    }
    if (['1', 'true', 'yes', 'on'].includes(value)) {
        return true;
    }
    if (['0', 'false', 'no', 'off'].includes(value)) {
        return false;
    }
    throw new Error(`${name}="${env[name]}" is neither true nor false`);
}

/**
 * Reads the settings from the environment
 *
 * @param env the environment
 */
export function readSettings(env: NodeJS.ProcessEnv): Settings {
    const mailboxDir = env.IOB_MAILBOX_DIR?.trim() || DEFAULT_MAILBOX_DIR;
    if (!mailboxDir.startsWith('/')) {
        throw new Error(`IOB_MAILBOX_DIR="${mailboxDir}" is not an absolute path`);
    }
    const logLevel = (env.IOB_LOG_LEVEL?.trim().toLowerCase() || 'info') as LogLevel;
    if (!LOG_LEVELS.includes(logLevel)) {
        throw new Error(`IOB_LOG_LEVEL="${env.IOB_LOG_LEVEL}" is not one of ${LOG_LEVELS.join(', ')}`);
    }
    const images = list(env.IOB_IMAGES);
    return {
        dockerHost: env.DOCKER_HOST?.trim() || undefined,
        containers: list(env.IOB_CONTAINERS),
        images: images.length ? images : OFFICIAL_IMAGES,
        mailboxDir: mailboxDir.replace(/\/+$/, ''),
        pollIntervalMs: number(env, 'IOB_POLL_SECONDS', 5, 1) * 1000,
        checkIntervalMs: number(env, 'IOB_CHECK_HOURS', 6, 0.25) * 3_600_000,
        heartbeatMs: number(env, 'IOB_HEARTBEAT_MINUTES', 60, 1) * 60_000,
        requestMaxAgeMs: 60 * 60_000,
        updater: {
            stopTimeoutSec: number(env, 'IOB_STOP_TIMEOUT_SECONDS', 120, 10),
            startTimeoutMs: number(env, 'IOB_START_TIMEOUT_MINUTES', 20, 1) * 60_000,
            waitPollMs: 5_000,
            pullTimeoutMs: 10 * 60_000,
            removeOldImage: boolean(env, 'IOB_REMOVE_OLD_IMAGE', true),
        },
        logLevel,
    };
}
