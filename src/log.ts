/** Log levels, from the most to the least verbose */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

/** One log level */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** The logger used by every part of the agent */
export interface Logger {
    /** Details to find a problem */
    debug(message: string): void;
    /** What the agent does */
    info(message: string): void;
    /** Something did not work, the agent goes on */
    warn(message: string): void;
    /** Something did not work */
    error(message: string): void;
}

/**
 * Creates a logger that writes to stdout and stderr, as `docker logs` shows it
 *
 * @param level the least level that is written
 */
export function createLogger(level: LogLevel): Logger {
    const minimum = LOG_LEVELS.indexOf(level);
    const write = (current: LogLevel, message: string): void => {
        if (LOG_LEVELS.indexOf(current) < minimum) {
            return;
        }
        const line = `${new Date().toISOString()} ${current.padEnd(5)} ${message}\n`;
        if (current === 'error' || current === 'warn') {
            process.stderr.write(line);
        } else {
            process.stdout.write(line);
        }
    };
    return {
        debug: message => write('debug', message),
        info: message => write('info', message),
        warn: message => write('warn', message),
        error: message => write('error', message),
    };
}

/** A logger that writes nothing, for tests */
export const silentLogger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
};
