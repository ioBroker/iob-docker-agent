import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { Agent } from '../src/agent.js';
import { OFFICIAL_IMAGES, type Settings } from '../src/config.js';
import type { ContainerConfig } from '../src/dockerTypes.js';
import { silentLogger } from '../src/log.js';
import type { AgentFile, StatusFile } from '../src/protocol.js';
import { type FakeContainer, FakeDocker } from './fakeDocker.js';

const MAILBOX = '/opt/iobroker/iobroker-data/docker-agent';
const TAG = 'iobroker/iobroker:latest';

function imageConfig(version: string, labels: Record<string, string> = {}): ContainerConfig {
    return {
        Env: ['PATH=/usr/local/bin:/usr/bin', `VERSION=${version}`, 'BUILD=2026-12-01'],
        Labels: { 'org.opencontainers.image.version': version, ...labels },
        Volumes: { '/opt/iobroker': {} },
        Entrypoint: ['/bin/bash', '-c', '/opt/scripts/iobroker_startup.sh'],
        WorkingDir: '/opt/iobroker',
        ExposedPorts: { '8081/tcp': {} },
    };
}

function settings(overrides: Partial<Settings['updater']> = {}): Settings {
    return {
        containers: [],
        images: OFFICIAL_IMAGES,
        mailboxDir: MAILBOX,
        pollIntervalMs: 10,
        checkIntervalMs: 3_600_000,
        heartbeatMs: 3_600_000,
        requestMaxAgeMs: 3_600_000,
        updater: {
            stopTimeoutSec: 10,
            startTimeoutMs: 2_000,
            waitPollMs: 1,
            pullTimeoutMs: 5_000,
            removeOldImage: true,
            ...overrides,
        },
        logLevel: 'error',
    };
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, Math.min(ms, 2)));

let fake: FakeDocker | undefined;

afterEach(async () => {
    await fake?.stop();
    fake = undefined;
});

/**
 * A Docker host with one ioBroker container, created without a volume (so /opt/iobroker is an anonymous volume),
 * in a compose network and a macvlan network
 *
 * @param updaterSettings settings of the updater
 */
async function setup(updaterSettings: Partial<Settings['updater']> = {}): Promise<{
    fake: FakeDocker;
    agent: Agent;
    container: FakeContainer;
    v1: string;
}> {
    fake = new FakeDocker();
    const docker = await fake.start();
    fake.addNetwork('home_default', 'bridge');
    fake.addNetwork('lan', 'macvlan');
    const v1 = fake.publish(TAG, imageConfig('10.0.0'));
    fake.pull(TAG);
    // what runs in the container: the startup of the image and js-controller
    fake.onStart = (container, docker) => {
        const labels = docker.images.get(container.image)?.config.Labels ?? {};
        if (labels.test === 'broken') {
            container.status = 'exited';
            container.exitCode = 1;
            return;
        }
        docker.mkdir(container, MAILBOX);
        if (labels.test !== 'silent') {
            docker.writeFile(
                container,
                `${MAILBOX}/controller.json`,
                JSON.stringify({ protocol: 1, started: Date.now() }),
            );
        }
    };
    const container = fake.create('iobroker', {
        Image: TAG,
        Hostname: 'iobroker',
        Env: ['TZ=Europe/Berlin'],
        HostConfig: { NetworkMode: 'home_default', RestartPolicy: { Name: 'unless-stopped' } },
        NetworkingConfig: { EndpointsConfig: { home_default: { Aliases: ['iobroker'] } } },
    });
    container.networks.lan = { IPAMConfig: { IPv4Address: '192.168.1.50' }, MacAddress: '02:42:c0:a8:01:32' };
    fake.startContainer(container);
    fake.writeFile(container, '/opt/iobroker/iobroker-data/objects.jsonl', '{"marker":true}');
    const agent = new Agent(docker, settings(updaterSettings), silentLogger, '0.1.0', sleep);
    return { fake, agent, container, v1: v1.id };
}

function current(docker: FakeDocker, name = 'iobroker'): FakeContainer {
    const container = docker.findContainer(name);
    assert.ok(container, `container ${name} exists`);
    return container;
}

function readJson<T>(docker: FakeDocker, file: string): T | undefined {
    const text = docker.readFile(current(docker), `${MAILBOX}/${file}`);
    return text ? (JSON.parse(text) as T) : undefined;
}

function request(docker: FakeDocker, id: string, command: 'update' | 'check', ts = Date.now()): void {
    docker.writeFile(
        current(docker),
        `${MAILBOX}/request.json`,
        JSON.stringify({ protocol: 1, id, command, ts, by: 'system.user.admin' }),
    );
}

describe('Agent', () => {
    it('writes agent.json into the mailbox, owned by the owner of the mailbox', async () => {
        const { fake, agent, v1 } = await setup();
        await agent.tick();
        const file = readJson<AgentFile>(fake, 'agent.json');
        assert.ok(file);
        assert.equal(file.agent, 'iob-docker-agent');
        assert.equal(file.container.name, 'iobroker');
        assert.equal(file.container.image.id, v1);
        assert.equal(file.container.image.version, '10.0.0');
        assert.deepEqual(file.commands, ['update', 'check']);
        assert.equal(file.update?.available, false);
        assert.deepEqual(fake.ownerOf(current(fake), `${MAILBOX}/agent.json`), { uid: 1000, gid: 1000 });
    });

    it('leaves containers alone that have no mailbox or are no ioBroker', async () => {
        const { fake, agent } = await setup();
        fake.publish('nginx:latest', {});
        fake.pull('nginx:latest');
        const nginx = fake.create('web', { Image: 'nginx:latest', HostConfig: {} });
        fake.onStart = () => {};
        fake.startContainer(nginx);
        fake.mkdir(nginx, MAILBOX);
        const bare = fake.create('iobroker2', { Image: TAG, HostConfig: {} });
        fake.startContainer(bare);
        await agent.tick();
        assert.equal(fake.readFile(nginx, `${MAILBOX}/agent.json`), undefined);
        assert.equal(fake.readFile(bare, `${MAILBOX}/agent.json`), undefined);
        assert.ok(fake.readFile(current(fake), `${MAILBOX}/agent.json`));
    });

    it('reports a newer image on a check request', async () => {
        const { fake, agent } = await setup();
        await agent.tick();
        const newer = fake.publish(TAG, imageConfig('10.1.0'));
        request(fake, 'check-1', 'check');
        await agent.tick();
        assert.equal(readJson<AgentFile>(fake, 'agent.json')?.update?.available, true);
        assert.equal(readJson<AgentFile>(fake, 'agent.json')?.update?.digest, newer.digest);
        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.requestId, 'check-1');
        assert.equal(status?.state, 'checked');
    });

    it('updates the container to the new image and keeps its configuration and data', async () => {
        const { fake, agent, container, v1 } = await setup();
        const v2 = fake.publish(TAG, imageConfig('10.1.0'));
        request(fake, 'update-1', 'update');
        await agent.tick();
        await agent.idle();

        const updated = current(fake);
        assert.notEqual(updated.id, container.id);
        assert.equal(updated.image, v2.id);
        assert.equal(updated.status, 'running');
        assert.equal(updated.config.Hostname, 'iobroker');
        assert.ok(updated.config.Env?.includes('TZ=Europe/Berlin'));
        assert.ok(updated.config.Env?.includes('VERSION=10.1.0'), 'the variables of the new image apply');
        assert.ok(!updated.config.Env?.includes('VERSION=10.0.0'));
        assert.deepEqual(updated.hostConfig.RestartPolicy, { Name: 'unless-stopped' });
        assert.deepEqual(updated.networks.home_default.Aliases?.includes('iobroker'), true);
        assert.deepEqual(updated.networks.lan, {
            IPAMConfig: { IPv4Address: '192.168.1.50' },
            MacAddress: '02:42:c0:a8:01:32',
        });
        assert.equal(
            fake.readFile(updated, '/opt/iobroker/iobroker-data/objects.jsonl'),
            '{"marker":true}',
            'the data in the anonymous volume is kept',
        );
        assert.equal(fake.findContainer('iobroker-iob-old'), undefined);
        assert.equal(fake.containers.size, 1);
        assert.equal(fake.images.has(v1), false, 'the old image is removed');

        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.state, 'done');
        assert.equal(status?.from?.version, '10.0.0');
        assert.equal(status?.to?.version, '10.1.0');
        assert.ok(status?.recreated);
        assert.match(status?.message ?? '', /10\.1\.0/);

        // the next round serves the new container and does not handle the request again
        fake.calls.length = 0;
        await agent.tick();
        await agent.idle();
        assert.equal(fake.calls.filter(call => call.startsWith('POST /images/create')).length, 0);
        assert.equal(readJson<AgentFile>(fake, 'agent.json')?.container.id, updated.id);
    });

    it('updates when Docker no longer knows the old image (containerd image store)', async () => {
        const { fake, agent, container, v1 } = await setup();
        await agent.tick();
        assert.equal(readJson<{ id: string }>(fake, 'image.json')?.id, v1, 'the agent keeps the settings of the image');
        fake.containerdStore = true;
        fake.publish(TAG, imageConfig('10.1.0'));
        fake.pull(TAG);
        assert.equal(fake.images.has(v1), false);

        request(fake, 'check-3', 'check');
        await agent.tick();
        assert.equal(readJson<AgentFile>(fake, 'agent.json')?.update?.available, true);

        request(fake, 'update-6', 'update');
        await agent.tick();
        await agent.idle();
        const updated = current(fake);
        assert.notEqual(updated.id, container.id);
        assert.equal(readJson<StatusFile>(fake, 'status.json')?.state, 'done');
        assert.equal(readJson<StatusFile>(fake, 'status.json')?.from?.version, '10.0.0');
        assert.ok(updated.config.Env?.includes('VERSION=10.1.0'));
        assert.ok(!updated.config.Env?.includes('VERSION=10.0.0'));
        assert.ok(updated.config.Env?.includes('TZ=Europe/Berlin'));
    });

    it('drops BUILD and VERSION of the old image when its settings are unknown', async () => {
        const { fake, agent } = await setup();
        fake.containerdStore = true;
        const v2 = fake.publish(TAG, imageConfig('10.1.0'));
        v2.config.Env = ['PATH=/usr/local/bin:/usr/bin', 'VERSION=10.1.0', 'BUILD=2026-12-15'];
        fake.pull(TAG);
        request(fake, 'update-7', 'update');
        await agent.tick();
        await agent.idle();
        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.state, 'done');
        assert.ok(status?.log.some(line => line.includes('settings of the old image are unknown')));
        const env = current(fake).config.Env ?? [];
        assert.ok(env.includes('VERSION=10.1.0'));
        assert.ok(env.includes('BUILD=2026-12-15'));
        assert.ok(env.includes('TZ=Europe/Berlin'));
    });

    it('starts the old container again when the new one stops', async () => {
        const { fake, agent, container, v1 } = await setup();
        fake.publish(TAG, imageConfig('10.1.0', { test: 'broken' }));
        request(fake, 'update-2', 'update');
        await agent.tick();
        await agent.idle();

        const restored = current(fake);
        assert.equal(restored.id, container.id);
        assert.equal(restored.image, v1);
        assert.equal(restored.status, 'running');
        assert.equal(fake.containers.size, 1);
        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.state, 'rolledBack');
        assert.match(status?.message ?? '', /exit code 1/);
    });

    it('starts the old container again when js-controller does not start in time', async () => {
        const { fake, agent, container } = await setup({ startTimeoutMs: 30 });
        fake.publish(TAG, imageConfig('10.1.0', { test: 'silent' }));
        request(fake, 'update-3', 'update');
        await agent.tick();
        await agent.idle();
        assert.equal(current(fake).id, container.id);
        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.state, 'rolledBack');
        assert.match(status?.message ?? '', /did not start/);
    });

    it('does nothing when the container runs the newest image', async () => {
        const { fake, agent, container } = await setup();
        request(fake, 'update-4', 'update');
        await agent.tick();
        await agent.idle();
        assert.equal(current(fake).id, container.id);
        assert.equal(readJson<StatusFile>(fake, 'status.json')?.state, 'upToDate');
        assert.equal(fake.calls.filter(call => call.endsWith('/stop')).length, 0);
    });

    it('refuses a container started with --rm', async () => {
        const { fake, agent, container } = await setup();
        container.hostConfig.AutoRemove = true;
        fake.publish(TAG, imageConfig('10.1.0'));
        request(fake, 'update-5', 'update');
        await agent.tick();
        await agent.idle();
        assert.equal(current(fake).id, container.id);
        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.state, 'failed');
        assert.match(status?.message ?? '', /--rm/);
    });

    it('handles a request once and ignores one older than an hour', async () => {
        const { fake, agent } = await setup();
        request(fake, 'old-request', 'check', Date.now() - 2 * 3_600_000);
        await agent.tick();
        assert.equal(readJson<StatusFile>(fake, 'status.json'), undefined);

        request(fake, 'check-22', 'check');
        await agent.tick();
        assert.equal(readJson<StatusFile>(fake, 'status.json')?.requestId, 'check-22');
        fake.calls.length = 0;
        await agent.tick();
        assert.equal(fake.calls.filter(call => call.startsWith('GET /distribution')).length, 0);
    });

    it('marks a request failed that was interrupted before anything changed', async () => {
        const { fake, agent } = await setup();
        fake.writeFile(
            current(fake),
            `${MAILBOX}/status.json`,
            JSON.stringify({ protocol: 1, requestId: 'r1', command: 'update', state: 'pulling', start: 1, log: [] }),
        );
        await agent.tick();
        const status = readJson<StatusFile>(fake, 'status.json');
        assert.equal(status?.state, 'failed');
    });

    it('starts the old container again after the agent stopped in the middle of an update', async () => {
        const { fake, agent, container } = await setup();
        fake.writeFile(
            container,
            `${MAILBOX}/status.json`,
            JSON.stringify({
                protocol: 1,
                requestId: 'r2',
                command: 'update',
                state: 'recreating',
                start: Date.now(),
                recreated: Date.now(),
                log: [],
            }),
        );
        container.status = 'exited';
        container.name = 'iobroker-iob-old';
        await agent.recover();
        assert.equal(current(fake).id, container.id);
        assert.equal(current(fake).status, 'running');
        assert.equal(readJson<StatusFile>(fake, 'status.json')?.state, 'rolledBack');
    });

    it('finishes an update after a restart of the agent when the new container works', async () => {
        const { fake, agent, container } = await setup();
        const recreated = Date.now();
        fake.writeFile(
            container,
            `${MAILBOX}/status.json`,
            JSON.stringify({
                protocol: 1,
                requestId: 'r3',
                command: 'update',
                state: 'starting',
                start: recreated,
                recreated,
                log: [],
            }),
        );
        container.status = 'exited';
        container.name = 'iobroker-iob-old';
        fake.publish(TAG, imageConfig('10.1.0'));
        fake.pull(TAG);
        const created = fake.create('iobroker', {
            Image: TAG,
            HostConfig: { Binds: [`${container.mounts[0].Name}:/opt/iobroker`] },
        });
        fake.startContainer(created);
        await agent.recover();
        assert.equal(fake.findContainer('iobroker-iob-old'), undefined);
        assert.equal(current(fake).id, created.id);
        assert.equal(readJson<StatusFile>(fake, 'status.json')?.state, 'done');
    });
});
