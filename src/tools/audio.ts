import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { samePath } from '../util/fs.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const MAX_CANDIDATES = 8;

/** Canonical integer PCM only, no ancillary chunks or trailing payload. */
function isPcmWav(b: Buffer): boolean {
    if (b.length <= 44 || b.toString('latin1', 0, 4) !== 'RIFF' || b.readUInt32LE(4) !== b.length - 8 ||
        b.toString('latin1', 8, 16) !== 'WAVEfmt ' || b.readUInt32LE(16) !== 16 || b.readUInt16LE(20) !== 1 ||
        b.toString('latin1', 36, 40) !== 'data' || b.readUInt32LE(40) !== b.length - 44) return false;
    const channels = b.readUInt16LE(22);
    const rate = b.readUInt32LE(24);
    const bits = b.readUInt16LE(34);
    const frame = channels * bits / 8;
    return (channels === 1 || channels === 2) && [8, 16, 24, 32].includes(bits) &&
        rate >= 8000 && rate <= 192000 && b.readUInt16LE(32) === frame &&
        b.readUInt32LE(28) === rate * frame && (b.length - 44) % frame === 0;
}

/** Protocol paths use forward slashes. Refuse aliases, streams and links, including a
 * junction replacing the artifacts folder itself. Read from the checked handle with
 * an explicit byte limit so replacement or growth cannot trigger an unbounded read. */
async function readWav(projectDir: string, relative: string, limit: number): Promise<Buffer | undefined> {
    if (!relative.startsWith('Saved/DreamMCP/artifacts/') || !/\.wav$/i.test(relative) ||
        /[\\:\0]/.test(relative) || relative.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p))) return;
    const full = path.join(await fs.realpath(projectDir), relative);
    if (!samePath(full, await fs.realpath(full))) return;
    const before = await fs.lstat(full, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 44n || before.size > BigInt(limit)) return;
    const file = await fs.open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const opened = await file.stat({ bigint: true });
        // On Windows, libuv may report dev=0 for path-based lstat but a volume id for fstat.
        const hasDevice = process.platform !== 'win32' || before.dev !== 0n;
        if (!opened.isFile() || opened.nlink !== 1n || (hasDevice && before.dev !== opened.dev) ||
            before.ino !== opened.ino || before.birthtimeNs !== opened.birthtimeNs || opened.size !== before.size ||
            !samePath(full, await fs.realpath(full))) return;
        const buffer = Buffer.alloc(Number(opened.size));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== buffer.length || !isPcmWav(buffer)) return;
        const after = await file.stat({ bigint: true });
        if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) return;
        return buffer;
    } finally {
        await file.close();
    }
}

/** Construct one budget per tool result. The original artifact path is always retained. */
export function audioReader(projectDir: string) {
    let remaining = MAX_RESULT_BYTES;
    let candidates = 0;
    return async (relative: string): Promise<string | undefined> => {
        if (++candidates > MAX_CANDIDATES || remaining <= 44) return;
        const wav = await readWav(projectDir, relative, Math.min(remaining, MAX_FILE_BYTES)).catch(() => undefined);
        if (!wav) return;
        remaining -= wav.length;
        return wav.toString('base64');
    };
}
