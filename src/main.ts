import { readFile } from 'node:fs/promises';

import { Agent } from './agent.js';
import { readSettings } from './config.js';
import { DockerApi, parseDockerHost } from './dockerApi.js';
import { createLogger } from './log.js';

async function readVersion(): Promise<string> {
    try {
        const pack = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
            version?: string;
        };
        return pack.version ?? '0.0.0';
    } catch {
        return '0.0.0';
    }
}

async function main(): Promise<void> {
    const settings = readSettings(process.env);
    const log = createLogger(settings.logLevel);
    const version = await readVersion();
    log.info(`iob-docker-agent ${version}`);

    const docker = new DockerApi(parseDockerHost(settings.dockerHost));
    try {
        const info = await docker.version();
        log.info(`Docker ${info.Version} (API ${info.ApiVersion}, ${info.Os ?? '?'}/${info.Arch ?? '?'})`);
    } catch (error) {
        log.error(
            `Cannot reach Docker at ${settings.dockerHost ?? 'unix:///var/run/docker.sock'}: ${(error as Error).message}`,
        );
        process.exitCode = 1;
        return;
    }
    log.info(
        settings.containers.length
            ? `Serving the containers ${settings.containers.join(', ')}`
            : `Serving the containers of the images ${settings.images.join(', ')}`,
    );

    const agent = new Agent(docker, settings, log, version);
    let stopping = false;
    let wake: (() => void) | undefined;
    const stop = (signal: string): void => {
        log.info(`${signal}: stopping`);
        stopping = true;
        wake?.();
    };
    process.once('SIGTERM', () => stop('SIGTERM'));
    process.once('SIGINT', () => stop('SIGINT'));

    try {
        await agent.recover();
    } catch (error) {
        log.error(`Recovery of interrupted updates failed: ${(error as Error).message}`);
    }

    while (!stopping) {
        try {
            await agent.tick();
        } catch (error) {
            log.warn(`Round failed: ${(error as Error).message}`);
        }
        await new Promise<void>(resolve => {
            wake = resolve;
            setTimeout(resolve, settings.pollIntervalMs);
        });
    }
    // an update that runs now goes on after the next start of the agent (see Updater.recover)
}

main().catch(error => {
    process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
    process.exit(1);
});
