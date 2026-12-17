/**
 * Just enough of the tar format for the archive endpoints of the Docker API: writing small files and reading what
 * Docker sends back. The agent runs with access to the Docker socket, so it uses no package for this.
 */

const BLOCK = 512;

/** One entry to write */
export interface TarEntry {
    /** Path inside the archive, at most 100 bytes */
    name: string;
    /** Content of a file */
    content?: Buffer;
    /** `file` (default) or `directory` */
    type?: 'file' | 'directory';
    /** Permission bits, default 0o644 for files and 0o755 for directories */
    mode?: number;
    /** Owner */
    uid?: number;
    /** Group */
    gid?: number;
    /** Modification time, ms since epoch, default now */
    mtime?: number;
}

/** One entry that was read */
export interface TarFile {
    /** Path inside the archive */
    name: string;
    /** Kind of the entry */
    type: 'file' | 'directory' | 'other';
    /** Permission bits */
    mode: number;
    /** Owner */
    uid: number;
    /** Group */
    gid: number;
    /** Modification time, ms since epoch */
    mtime: number;
    /** Content of a file, empty for other entries */
    content: Buffer;
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
    const text = `${Math.floor(value)
        .toString(8)
        .padStart(length - 1, '0')}\0`;
    if (text.length > length) {
        throw new Error(`The value ${value} does not fit into a tar header`);
    }
    header.write(text, offset, length, 'ascii');
}

function readOctal(header: Buffer, offset: number, length: number): number {
    if (header[offset] & 0x80) {
        // base-256 encoding for large numbers
        let value = header[offset] & 0x7f;
        for (let i = offset + 1; i < offset + length; i++) {
            value = value * 256 + header[i];
        }
        return value;
    }
    const text = header
        .toString('ascii', offset, offset + length)
        .replace(/\0.*$/s, '')
        .trim();
    return text ? parseInt(text, 8) : 0;
}

function readString(header: Buffer, offset: number, length: number): string {
    const end = header.indexOf(0, offset);
    return header.toString('utf8', offset, end === -1 || end > offset + length ? offset + length : end);
}

function createHeader(entry: TarEntry, size: number): Buffer {
    const isDirectory = entry.type === 'directory';
    const name = isDirectory && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name;
    if (!name || Buffer.byteLength(name) > 100) {
        throw new Error(`Invalid name for a tar entry: "${name}"`);
    }
    const header = Buffer.alloc(BLOCK);
    header.write(name, 0, 100, 'utf8');
    writeOctal(header, entry.mode ?? (isDirectory ? 0o755 : 0o644), 100, 8);
    writeOctal(header, entry.uid ?? 0, 108, 8);
    writeOctal(header, entry.gid ?? 0, 116, 8);
    writeOctal(header, size, 124, 12);
    writeOctal(header, (entry.mtime ?? Date.now()) / 1000, 136, 12);
    header.fill(' ', 148, 156);
    header.write(isDirectory ? '5' : '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'binary');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (const byte of header) {
        checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return header;
}

/**
 * Creates a tar archive
 *
 * @param entries the entries, in this order
 */
export function createTar(entries: TarEntry[]): Buffer {
    const parts: Buffer[] = [];
    for (const entry of entries) {
        const content = entry.type === 'directory' ? Buffer.alloc(0) : (entry.content ?? Buffer.alloc(0));
        parts.push(createHeader(entry, content.length));
        if (content.length) {
            parts.push(content);
            const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
            if (padding) {
                parts.push(Buffer.alloc(padding));
            }
        }
    }
    parts.push(Buffer.alloc(BLOCK * 2));
    return Buffer.concat(parts);
}

function parsePax(data: Buffer): Record<string, string> {
    const result: Record<string, string> = {};
    let offset = 0;
    while (offset < data.length) {
        const space = data.indexOf(0x20, offset);
        if (space === -1) {
            break;
        }
        const length = parseInt(data.toString('ascii', offset, space), 10);
        if (!length) {
            break;
        }
        const record = data.toString('utf8', space + 1, offset + length - 1);
        const equals = record.indexOf('=');
        if (equals !== -1) {
            result[record.slice(0, equals)] = record.slice(equals + 1);
        }
        offset += length;
    }
    return result;
}

/**
 * Reads the entries of a tar archive (ustar, with GNU long names and PAX headers as Docker writes them)
 *
 * @param archive the archive
 */
export function readTar(archive: Buffer): TarFile[] {
    const files: TarFile[] = [];
    let offset = 0;
    let longName: string | undefined;
    let pax: Record<string, string> = {};
    while (offset + BLOCK <= archive.length) {
        const header = archive.subarray(offset, offset + BLOCK);
        if (header.every(byte => byte === 0)) {
            break;
        }
        const size = readOctal(header, 124, 12);
        const typeFlag = header[156] ? String.fromCharCode(header[156]) : '0';
        const content = archive.subarray(offset + BLOCK, offset + BLOCK + size);
        offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;

        if (typeFlag === 'x') {
            pax = parsePax(content);
            continue;
        }
        if (typeFlag === 'g') {
            continue;
        }
        if (typeFlag === 'L') {
            longName = readString(content, 0, content.length);
            continue;
        }

        let name = readString(header, 0, 100);
        const prefix = header.toString('ascii', 257, 262) === 'ustar' ? readString(header, 345, 155) : '';
        if (prefix) {
            name = `${prefix}/${name}`;
        }
        name = pax.path ?? longName ?? name;
        files.push({
            name,
            type: typeFlag === '0' || typeFlag === '7' ? 'file' : typeFlag === '5' ? 'directory' : 'other',
            mode: readOctal(header, 100, 8),
            uid: pax.uid ? parseInt(pax.uid, 10) : readOctal(header, 108, 8),
            gid: pax.gid ? parseInt(pax.gid, 10) : readOctal(header, 116, 8),
            mtime: Math.round(parseFloat(pax.mtime ?? String(readOctal(header, 136, 12))) * 1000),
            content: Buffer.from(content),
        });
        longName = undefined;
        pax = {};
    }
    return files;
}
