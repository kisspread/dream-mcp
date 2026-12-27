import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { makeResult } from '../src/protocol/types.js';
import { renderResult } from '../src/tools/format.js';
import { DreamServer } from '../src/server.js';
import { demoManifest, fastTimings, FakeLauncher, makeProject, rmrf, tempDir } from './helpers.js';
import { FakeEngine, type FakeManifest } from './fake/endpoint.js';

const root = 'Saved/DreamMCP/artifacts/';
const preview = root + 'job1/preview.wav';
const mb = 1024 * 1024;

// An in-memory, silent 48 kHz stereo PCM16 fixture.
function wave(bytes = 48): Buffer {
    const b = Buffer.alloc(bytes);
    b.write('RIFF', 0);
    b.writeUInt32LE(bytes - 8, 4);
    b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20);
    b.writeUInt16LE(2, 22);
    b.writeUInt32LE(48000, 24);
    b.writeUInt32LE(192000, 28);
    b.writeUInt16LE(4, 32);
    b.writeUInt16LE(16, 34);
    b.write('data', 36);
    b.writeUInt32LE(bytes - 44, 40);
    return b;
}

async function fixture(t: TestContext) {
    const before = process.env.DREAM_MCP_INLINE_AUDIO;
    const dir = await tempDir('audio');
    t.after(async () => {
        if (before === undefined) delete process.env.DREAM_MCP_INLINE_AUDIO;
        else process.env.DREAM_MCP_INLINE_AUDIO = before;
        await rmrf(dir);
    });
    process.env.DREAM_MCP_INLINE_AUDIO = '1';
    await fs.mkdir(path.dirname(path.join(dir, preview)), { recursive: true });
    return dir;
}

function result(...paths: string[]) {
    return makeResult('ok', 'Rendered.', { artifacts: paths.map(p => ({ kind: 'audio', path: p })) });
}

async function clips(dir: string, ...paths: string[]) {
    const out = await renderResult(result(...paths), { projectDir: dir });
    return out.content.filter(c => c.type === 'audio');
}

test('PCM audio requires explicit opt-in and keeps its text path and structured artifact', async t => {
    const dir = await fixture(t);
    const pcm = wave();
    await fs.writeFile(path.join(dir, preview), pcm);
    delete process.env.DREAM_MCP_INLINE_AUDIO;
    const off = await renderResult(result(preview), { projectDir: dir });
    assert.equal(off.content.length, 1);
    assert.ok(off.content[0]?.type === 'text' && off.content[0].text.includes(preview));
    process.env.DREAM_MCP_INLINE_AUDIO = 'true';
    assert.deepEqual(await clips(dir, preview), []);
    process.env.DREAM_MCP_INLINE_AUDIO = '1';
    assert.equal((await renderResult(result(preview))).content.length, 1);
    const on = await renderResult(result(preview), { projectDir: dir });
    assert.deepEqual(on.content[0], off.content[0]);
    assert.deepEqual(on.structuredContent, off.structuredContent);
    assert.deepEqual(on.content[1], { type: 'audio', mimeType: 'audio/wav', data: pcm.toString('base64') });
    const other = makeResult('ok', 'Saved.', { artifacts: [{ kind: 'file', path: preview }] });
    assert.equal((await renderResult(other, { projectDir: dir })).content.length, 1);
});

test('audio delivery rejects invalid headers, mismatched lengths, non-PCM and partial frames', async t => {
    const dir = await fixture(t);
    const file = path.join(dir, preview);
    for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
        const malformed = wave();
        malformed[offset] = 0xff;
        await fs.writeFile(file, malformed);
        assert.equal((await clips(dir, preview)).length, 0, 'header offset ' + offset);
    }
    for (const invalid of [Buffer.from('RIFF'), wave(44), wave(47), Buffer.concat([wave(), Buffer.alloc(4)])]) {
        await fs.writeFile(file, invalid);
        assert.deepEqual(await clips(dir, preview), []);
    }
});

test('audio stays in the project artifact tree with canonical relative paths', async t => {
    const dir = await fixture(t);
    await fs.writeFile(path.join(dir, preview), wave());
    await fs.writeFile(path.join(dir, 'outside.wav'), wave());
    await fs.writeFile(path.join(dir, root, 'wrong.mp3'), wave());
    const paths = [
        'outside.wav', root + '../../../outside.wav', path.join(dir, preview), root + 'job1/../job1/preview.wav',
        preview.replaceAll('/', '\\'), preview + ':stream.wav', root + 'wrong.mp3', root + 'missing.wav',
    ];
    assert.deepEqual(await clips(dir, ...paths), []);
});

test('audio ignores hard links and redirected ancestor or descendant directories', async t => {
    const dir = await fixture(t);
    const outside = path.join(dir, 'Other');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'clip.wav'), wave());
    const hard = path.join(dir, root, 'hard.wav');
    await fs.link(path.join(outside, 'clip.wav'), hard);
    assert.deepEqual(await clips(dir, root + 'hard.wav'), []);
    await fs.unlink(hard);
    const link = path.join(dir, root, 'linked');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outside, link, kind);
    try {
        assert.deepEqual(await clips(dir, root + 'linked/clip.wav'), []);
    } finally {
        await fs.unlink(link);
    }
    const artifactDir = path.join(dir, root.slice(0, -1));
    await fs.rmdir(path.join(artifactDir, 'job1'));
    await fs.rmdir(artifactDir);
    await fs.symlink(outside, artifactDir, kind);
    try {
        assert.deepEqual(await clips(dir, root + 'clip.wav'), []);
    } finally {
        await fs.unlink(artifactDir);
    }
});

test('audio has independent file, response and candidate limits', async t => {
    const dir = await fixture(t);
    const large = root + 'large.wav';
    await fs.writeFile(path.join(dir, preview), wave(2 * mb));
    await fs.writeFile(path.join(dir, large), wave(2 * mb + 4));
    assert.equal((await clips(dir, large)).length, 0);
    assert.equal((await clips(dir, preview, preview, preview)).length, 2);
    await fs.writeFile(path.join(dir, preview), wave());
    assert.equal((await clips(dir, ...Array<string>(10).fill(preview))).length, 8);
});

test('the SDK carries opted-in audio alongside its structured metadata', async t => {
    const dir = await fixture(t);
    const pcm = wave(48000);
    await fs.writeFile(path.join(dir, preview), pcm);
    const server = new McpServer({ name: 'preview-test', version: '1' });
    const client = new Client({ name: 'test', version: '1' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    server.registerTool('preview', { description: 'Read a short test preview' },
        () => renderResult(result(preview), { projectDir: dir }));
    try {
        await server.connect(serverSide);
        await client.connect(clientSide);
        const reply = await client.callTool({ name: 'preview', arguments: {} });
        assert.deepEqual(reply.content, [
            { type: 'text', text: 'Rendered.\nArtifact (audio): ' + preview },
            { type: 'audio', mimeType: 'audio/wav', data: pcm.toString('base64') },
        ]);
        assert.deepEqual(reply.structuredContent, result(preview));
    } finally {
        await client.close();
        await server.close();
    }
});

async function hostFixture(t: TestContext, env: string) {
    const p = await makeProject({ fixtures: ['DemoPlugin'] });
    const launcher = new FakeLauncher();
    const server = new DreamServer({
        home: p.home, cwd: p.root, lookup: p.lookup, launcher, timings: fastTimings(), log: () => {},
        env: { DREAM_MCP_PROJECT: p.uproject, DREAM_MCP_HOST_AUDIO: env },
    });
    t.after(async () => {
        await server.close('audio tests complete');
        await launcher.cleanup();
        await p.cleanup();
    });
    await server.sync();
    const ws = (await server.workspaces.current()).workspace!;
    return { p, launcher, server, ws };
}

test('only the explicit host audio switch enables muted processing in both host modes', async t => {
    for (const value of ['true', '1']) {
        const { server, launcher, ws } = await hostFixture(t, value);
        for (const mode of ['headless', 'render'] as const) {
            const got = await server.engine.ensureHost(ws, mode, false);
            if ('refusal' in got) return assert.fail(got.refusal.summary);
            const flags = launcher.spawned.at(-1)!.args;
            assert.equal(flags.includes('-muteaudio'), value === '1');
            assert.equal(flags.includes('-AllowCommandletAudio'), value === '1' && mode === 'headless');
            assert.equal(flags.includes('-nosound'), value !== '1' && mode === 'render');
            assert.equal(flags.includes('-nullrhi'), mode === 'headless');
            assert.equal(flags.includes('-RenderOffscreen'), mode === 'render');
            await server.engine.stop(ws, 'test changing mode');
        }
    }
});

test('host audio settings never restart or replace an already open editor', async t => {
    const { server, launcher, ws, p } = await hostFixture(t, '1');
    const editor = new FakeEngine({ projectDir: p.dir, mode: 'editor', render: true });
    editor.addPlugin((await demoManifest()) as unknown as FakeManifest);
    await editor.start();
    try {
        const plugin = ws.discovery.active[0]!;
        const got = await server.engine.acquire(ws, plugin, plugin.manifest!.actions.find(a => a.name === 'echo')!);
        if ('refusal' in got) return assert.fail(got.refusal.summary);
        assert.equal(got.lease.via, 'editor');
        assert.equal(got.lease.endpoint.port, editor.port);
        await got.lease.release();
        assert.equal(launcher.spawned.length, 0);
        assert.equal(launcher.killed.length, 0);
    } finally {
        await editor.stop();
    }
});
