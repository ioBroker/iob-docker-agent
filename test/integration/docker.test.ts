/**
 * Runs the agent image against a real Docker: a local registry, a fake ioBroker image in three versions (the last
 * one broken) and a container created without a volume. Needs Docker and the right to use it; runs only with
 * DOCKER_INTEGRATION=1 (the CI sets it).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import type { AgentFile, StatusFile } from '../../src/protocol.js';

const ENABLED = process.env.DOCKER_INTEGRATION === '1';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-iobroker', import.meta.url));
const REGISTRY = 'iob-test-registry';
const NETWORK = 'iob-test-net';
const NAME = 'iob-test';
const AGENT = 'iob-test-agent';
const IMAGE = 'localhost:5000/iob-fake:latest';
const MAILBOX = '/opt/iobroker/iobroker-data/docker-agent';

function docker(...args: string[]): string {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryDocker(...args: string[]): string | undefined {
    try {
        return docker(...args);
    } catch {
        return undefined;
    }
}

function buildFake(version: string, mode = 'ok'): void {
    docker('build', '-q', '--build-arg', `VERSION=${version}`, '--build-arg', `MODE=${mode}`, '-t', IMAGE, FAKE);
    docker('push', '-q', IMAGE);
}

function readMailbox<T>(file: string): T | undefined {
    const text = tryDocker('exec', NAME, 'cat', `${MAILBOX}/${file}`);
    try {
        return text ? (JSON.parse(text) as T) : undefined;
    } catch {
        return undefined;
    }
}

function request(id: string, command: 'update' | 'check'): void {
    const body = JSON.stringify({ protocol: 1, id, command, ts: Date.now(), by: 'integration-test' });
    docker('exec', '-u', 'iobroker', NAME, 'sh', '-c', `printf '%s' '${body}' > ${MAILBOX}/request.json`);
}

async function waitFor<T>(what: string, check: () => T | undefined, timeoutMs = 120_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const result = check();
        if (result !== undefined) {
            return result;
        }
        if (Date.now() > deadline) {
            throw new Error(`Timeout waiting for ${what}\n${tryDocker('logs', '--tail', '50', AGENT) ?? ''}`);
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
}

async function waitForStatus(requestId: string): Promise<StatusFile> {
    return waitFor(`the end of ${requestId}`, () => {
        const status = readMailbox<StatusFile>('status.json');
        return status?.requestId === requestId &&
            ['done', 'upToDate', 'rolledBack', 'failed', 'checked'].includes(status.state)
            ? status
            : undefined;
    });
}

function inspect(): { Id: string; Config: { Env: string[]; Hostname: string }; NetworkSettings: { Networks: object } } {
    return JSON.parse(docker('inspect', NAME))[0];
}

function cleanUp(): void {
    for (const container of [AGENT, NAME, `${NAME}-iob-old`, REGISTRY]) {
        tryDocker('rm', '-f', '-v', container);
    }
    tryDocker('network', 'rm', NETWORK);
}

describe('agent against Docker', { skip: !ENABLED && 'set DOCKER_INTEGRATION=1 to run' }, () => {
    before(() => {
        cleanUp();
        docker('run', '-d', '--name', REGISTRY, '-p', '5000:5000', 'registry:2');
        docker('build', '-q', '--build-arg', 'VERSION=0.0.0-test', '-t', 'iob-docker-agent:test', ROOT);
        buildFake('1');
        docker('network', 'create', NETWORK);
        docker(
            'run',
            '-d',
            '--name',
            NAME,
            '--hostname',
            NAME,
            '--network',
            NETWORK,
            '--restart',
            'unless-stopped',
            '-e',
            'TZ=Europe/Berlin',
            IMAGE,
        );
        docker('exec', NAME, 'sh', '-c', 'echo marker > /opt/iobroker/marker');
        docker(
            'run',
            '-d',
            '--name',
            AGENT,
            '-v',
            '/var/run/docker.sock:/var/run/docker.sock',
            '-e',
            'IOB_IMAGES=localhost:5000/iob-fake',
            '-e',
            'IOB_POLL_SECONDS=1',
            '-e',
            'IOB_START_TIMEOUT_MINUTES=1',
            '-e',
            'IOB_STOP_TIMEOUT_SECONDS=10',
            '-e',
            'IOB_LOG_LEVEL=debug',
            'iob-docker-agent:test',
        );
    });

    after(() => {
        process.stdout.write(`${tryDocker('logs', AGENT) ?? ''}\n`);
        cleanUp();
    });

    it('writes agent.json into the mailbox of the ioBroker container', async () => {
        const agent = await waitFor('agent.json', () => readMailbox<AgentFile>('agent.json'));
        assert.equal(agent.container.name, NAME);
        assert.equal(agent.container.image.version, '1');
        assert.equal(agent.update?.available, false, JSON.stringify(agent.update));
        assert.equal(docker('exec', NAME, 'stat', '-c', '%u', `${MAILBOX}/agent.json`), '1000');
    });

    it('finds the newer image in the registry', async () => {
        buildFake('2');
        request('check-1', 'check');
        await waitForStatus('check-1');
        assert.equal(readMailbox<AgentFile>('agent.json')?.update?.available, true);
    });

    it('updates the container and keeps host name, network, variables and data', async () => {
        const before = inspect();
        request('update-1', 'update');
        const status = await waitForStatus('update-1');
        assert.equal(status.state, 'done', JSON.stringify(status, null, 2));
        assert.equal(status.to?.version, '2');
        const after = inspect();
        assert.notEqual(after.Id, before.Id);
        assert.ok(after.Config.Env.includes('VERSION=2'));
        assert.ok(after.Config.Env.includes('TZ=Europe/Berlin'));
        assert.equal(after.Config.Hostname, NAME);
        assert.ok(NETWORK in after.NetworkSettings.Networks);
        assert.equal(docker('exec', NAME, 'cat', '/opt/iobroker/marker'), 'marker');
        assert.equal(tryDocker('inspect', `${NAME}-iob-old`), undefined);
    });

    it('starts the old container again when the new image does not start', async () => {
        const before = inspect();
        buildFake('3', 'broken');
        request('update-2', 'update');
        const status = await waitForStatus('update-2');
        assert.equal(status.state, 'rolledBack', JSON.stringify(status, null, 2));
        const after = inspect();
        assert.equal(after.Id, before.Id);
        assert.ok(after.Config.Env.includes('VERSION=2'));
        assert.equal(docker('inspect', '-f', '{{.State.Running}}', NAME), 'true');
    });
});
