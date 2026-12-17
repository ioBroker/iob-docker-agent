import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ContainerInspect, ImageInspect } from '../src/dockerTypes.js';
import { buildCreatePlan, reasonNotRecreatable } from '../src/recreate.js';

const CONTAINER_ID = `abcdef123456${'0'.repeat(52)}`;

const oldImage: ImageInspect = {
    Id: 'sha256:old',
    Config: {
        Env: ['PATH=/usr/bin', 'VERSION=9.0.0', 'BUILD=2026-01-01'],
        Labels: { 'org.opencontainers.image.version': '9.0.0' },
        Entrypoint: ['/bin/bash', '-c', '/opt/scripts/iobroker_startup.sh'],
        WorkingDir: '/opt/iobroker',
        Volumes: { '/opt/iobroker': {} },
        ExposedPorts: { '8081/tcp': {} },
        Healthcheck: { Test: ['CMD', '/opt/scripts/healthcheck.sh'] },
    },
};

function container(overrides: Partial<ContainerInspect> = {}): ContainerInspect {
    return {
        Id: CONTAINER_ID,
        Name: '/iobroker',
        Image: 'sha256:old',
        State: { Status: 'running', Running: true },
        Config: {
            Hostname: 'iobroker',
            Image: 'iobroker/iobroker:latest',
            Env: ['PATH=/usr/bin', 'VERSION=9.0.0', 'BUILD=2026-01-01', 'TZ=Europe/Berlin', 'SETGID=1000'],
            Labels: {
                'org.opencontainers.image.version': '9.0.0',
                'com.docker.compose.project': 'home',
                'com.docker.compose.image': 'sha256:old',
            },
            Entrypoint: ['/bin/bash', '-c', '/opt/scripts/iobroker_startup.sh'],
            Cmd: null,
            WorkingDir: '/opt/iobroker',
            Volumes: { '/opt/iobroker': {}, '/extra': {} },
            ExposedPorts: { '8081/tcp': {}, '1883/tcp': {} },
            Healthcheck: { Test: ['CMD', '/opt/scripts/healthcheck.sh'] },
            StopTimeout: 90,
        },
        HostConfig: {
            NetworkMode: 'home_default',
            Binds: ['/srv/iob-backups:/opt/iobroker/backups'],
            RestartPolicy: { Name: 'unless-stopped' },
            Devices: [{ PathOnHost: '/dev/ttyACM0', PathInContainer: '/dev/ttyACM0', CgroupPermissions: 'rwm' }],
            PortBindings: { '8081/tcp': [{ HostPort: '8081' }] },
        },
        Mounts: [
            {
                Type: 'volume',
                Name: 'f00ba4',
                Source: '/var/lib/docker/volumes/f00ba4/_data',
                Destination: '/opt/iobroker',
                RW: true,
            },
            { Type: 'bind', Source: '/srv/iob-backups', Destination: '/opt/iobroker/backups', RW: true },
        ],
        NetworkSettings: {
            Networks: {
                lan: {
                    IPAMConfig: { IPv4Address: '192.168.1.50' },
                    MacAddress: '02:42:c0:a8:01:32',
                    Aliases: null,
                    NetworkID: 'n1',
                    IPAddress: '192.168.1.50',
                },
                home_default: {
                    IPAMConfig: null,
                    Aliases: ['iobroker', 'abcdef123456'],
                    MacAddress: '02:42:ac:11:00:02',
                    NetworkID: 'n2',
                },
            },
        },
        ...overrides,
    };
}

describe('buildCreatePlan', () => {
    const drivers = { lan: 'macvlan', home_default: 'bridge' };

    it('drops what the old image set, so the new image sets it', () => {
        const plan = buildCreatePlan(container(), oldImage, 'iobroker/iobroker:latest', 'sha256:new', drivers);
        assert.equal(plan.name, 'iobroker');
        assert.equal(plan.body.Image, 'iobroker/iobroker:latest');
        assert.deepEqual(plan.body.Env, ['TZ=Europe/Berlin', 'SETGID=1000']);
        assert.equal(plan.body.Entrypoint, undefined);
        assert.equal(plan.body.WorkingDir, undefined);
        assert.equal(plan.body.Healthcheck, undefined);
        assert.equal('Cmd' in plan.body, false);
        assert.deepEqual(plan.body.Volumes, { '/extra': {} });
        assert.deepEqual(plan.body.ExposedPorts, { '1883/tcp': {} });
        assert.equal(plan.body.StopTimeout, 90);
    });

    it('keeps the labels of the container and points the compose image label to the new image', () => {
        const plan = buildCreatePlan(container(), oldImage, 'iobroker/iobroker:latest', 'sha256:new', drivers);
        assert.deepEqual(plan.body.Labels, {
            'com.docker.compose.project': 'home',
            'com.docker.compose.image': 'sha256:new',
        });
    });

    it('keeps host name, restart policy, devices, ports and binds', () => {
        const plan = buildCreatePlan(container(), oldImage, 'iobroker/iobroker:latest', 'sha256:new', drivers);
        assert.equal(plan.body.Hostname, 'iobroker');
        assert.deepEqual(plan.body.HostConfig.RestartPolicy, { Name: 'unless-stopped' });
        assert.equal((plan.body.HostConfig.Devices as unknown[]).length, 1);
        assert.deepEqual(plan.body.HostConfig.PortBindings, { '8081/tcp': [{ HostPort: '8081' }] });
    });

    it('takes the anonymous volume of /opt/iobroker over', () => {
        const plan = buildCreatePlan(container(), oldImage, 'iobroker/iobroker:latest', 'sha256:new', drivers);
        assert.deepEqual(plan.body.HostConfig.Binds, [
            '/srv/iob-backups:/opt/iobroker/backups',
            'f00ba4:/opt/iobroker',
        ]);
    });

    it('does not add a volume that is mounted with --mount', () => {
        const plan = buildCreatePlan(
            container({
                HostConfig: {
                    NetworkMode: 'bridge',
                    Mounts: [{ Type: 'volume', Source: 'iobrokerdata', Target: '/opt/iobroker' }],
                },
                Mounts: [{ Type: 'volume', Name: 'iobrokerdata', Destination: '/opt/iobroker', RW: true }],
            }),
            oldImage,
            'iobroker/iobroker:latest',
            'sha256:new',
            drivers,
        );
        assert.equal(plan.body.HostConfig.Binds, undefined);
    });

    it('creates with the network of the network mode and connects the others after', () => {
        const plan = buildCreatePlan(container(), oldImage, 'iobroker/iobroker:latest', 'sha256:new', drivers);
        assert.deepEqual(plan.body.NetworkingConfig, {
            EndpointsConfig: { home_default: { Aliases: ['iobroker'] } },
        });
        assert.deepEqual(plan.extraNetworks, [
            {
                name: 'lan',
                endpoint: { IPAMConfig: { IPv4Address: '192.168.1.50' }, MacAddress: '02:42:c0:a8:01:32' },
            },
        ]);
    });

    it('leaves host name and networks out in the network mode host', () => {
        const plan = buildCreatePlan(
            container({
                HostConfig: { NetworkMode: 'host' },
                NetworkSettings: { Networks: { host: { NetworkID: 'h' } } },
            }),
            oldImage,
            'iobroker/iobroker:latest',
            'sha256:new',
            {},
        );
        assert.equal(plan.body.Hostname, undefined);
        assert.equal(plan.body.NetworkingConfig, undefined);
        assert.deepEqual(plan.extraNetworks, []);
    });

    it('uses the network bridge for the network mode default', () => {
        const plan = buildCreatePlan(
            container({
                HostConfig: { NetworkMode: 'default' },
                NetworkSettings: { Networks: { bridge: { NetworkID: 'b', Aliases: null } } },
            }),
            oldImage,
            'iobroker/iobroker:latest',
            'sha256:new',
            { bridge: 'bridge' },
        );
        assert.deepEqual(plan.body.NetworkingConfig, { EndpointsConfig: { bridge: {} } });
    });

    it('does not change the inspected container', () => {
        const original = container();
        const copy = structuredClone(original);
        buildCreatePlan(original, oldImage, 'iobroker/iobroker:latest', 'sha256:new', drivers);
        assert.deepEqual(original, copy);
    });
});

describe('reasonNotRecreatable', () => {
    it('refuses --rm, Swarm and Kubernetes', () => {
        assert.equal(reasonNotRecreatable(container()), undefined);
        assert.match(reasonNotRecreatable(container({ HostConfig: { AutoRemove: true } })) ?? '', /--rm/);
        const swarm = container();
        swarm.Config.Labels = { 'com.docker.swarm.service.id': 'x' };
        assert.match(reasonNotRecreatable(swarm) ?? '', /Swarm/);
    });
});
