import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTar, readTar } from '../src/tar.js';

describe('tar', () => {
    it('reads back what it wrote', () => {
        const archive = createTar([
            { name: 'dir', type: 'directory', uid: 1000, gid: 1000, mtime: 1_700_000_000_000 },
            {
                name: 'dir/a.json',
                content: Buffer.from('{"a":1}'),
                uid: 1000,
                gid: 1001,
                mode: 0o640,
                mtime: 1_700_000_000_000,
            },
            { name: 'b.txt', content: Buffer.alloc(1300, 'x') },
        ]);
        assert.equal(archive.length % 512, 0);
        const files = readTar(archive);
        assert.equal(files.length, 3);
        assert.deepEqual(
            files.map(file => [file.name, file.type, file.uid, file.gid]),
            [
                ['dir/', 'directory', 1000, 1000],
                ['dir/a.json', 'file', 1000, 1001],
                ['b.txt', 'file', 0, 0],
            ],
        );
        assert.equal(files[1].content.toString(), '{"a":1}');
        assert.equal(files[1].mode, 0o640);
        assert.equal(files[1].mtime, 1_700_000_000_000);
        assert.equal(files[2].content.length, 1300);
    });

    it('writes a valid header checksum', () => {
        const archive = createTar([{ name: 'agent.json', content: Buffer.from('{}') }]);
        const header = archive.subarray(0, 512);
        const stored = parseInt(header.toString('ascii', 148, 154), 8);
        let sum = 0;
        for (let i = 0; i < 512; i++) {
            sum += i >= 148 && i < 156 ? 0x20 : header[i];
        }
        assert.equal(stored, sum);
    });

    it('takes the name from a PAX header', () => {
        const longName = `${'d'.repeat(90)}/${'f'.repeat(40)}.json`;
        const record = ` path=${longName}\n`;
        let length = record.length + 1;
        while (String(length).length + record.length !== length) {
            length++;
        }
        const pax = Buffer.from(`${length}${record}`);
        const archive = Buffer.concat([
            createTar([{ name: 'PaxHeaders/x', content: pax }]).subarray(0, 512 + 512),
            createTar([{ name: 'short.json', content: Buffer.from('1') }]),
        ]);
        // make the first header a PAX header
        archive[156] = 'x'.charCodeAt(0);
        const files = readTar(archive);
        assert.equal(files.length, 1);
        assert.equal(files[0].name, longName);
        assert.equal(files[0].content.toString(), '1');
    });

    it('refuses names longer than 100 bytes', () => {
        assert.throws(() => createTar([{ name: 'x'.repeat(101), content: Buffer.alloc(0) }]));
    });
});
