import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatImageRef, normalizeRepository, parseImageRef } from '../src/imageRef.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('parseImageRef', () => {
    it('adds the tag latest', () => {
        assert.deepEqual(parseImageRef('iobroker/iobroker'), {
            repository: 'iobroker/iobroker',
            tag: 'latest',
            digest: undefined,
        });
    });

    it('reads tag and digest', () => {
        assert.deepEqual(parseImageRef(`iobroker/iobroker:v10@${DIGEST}`), {
            repository: 'iobroker/iobroker',
            tag: 'v10',
            digest: DIGEST,
        });
    });

    it('tells the port of a registry from a tag', () => {
        assert.deepEqual(parseImageRef('localhost:5000/iob-fake'), {
            repository: 'localhost:5000/iob-fake',
            tag: 'latest',
            digest: undefined,
        });
        assert.equal(formatImageRef(parseImageRef('localhost:5000/iob-fake:2')!), 'localhost:5000/iob-fake:2');
    });

    it('returns null for image IDs and for what is no reference', () => {
        assert.equal(parseImageRef(DIGEST), null);
        assert.equal(parseImageRef('0123456789ab'), null);
        assert.equal(parseImageRef('iobroker/iobroker:latest/../../containers'), null);
        assert.equal(parseImageRef('iobroker iobroker'), null);
        assert.equal(parseImageRef('a?b=c'), null);
        assert.equal(parseImageRef('evil host:1/x'), null);
    });
});

describe('normalizeRepository', () => {
    it('removes the Docker Hub prefixes', () => {
        assert.equal(normalizeRepository('docker.io/iobroker/iobroker'), 'iobroker/iobroker');
        assert.equal(normalizeRepository('docker.io/library/node'), 'node');
        assert.equal(normalizeRepository('ghcr.io/buanet/iobroker'), 'ghcr.io/buanet/iobroker');
    });
});
