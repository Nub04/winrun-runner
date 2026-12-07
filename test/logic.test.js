// The parts of extension.js that do not need VS Code. Ported from the
// old selftest.js, plus tests for the standalone lookup and the process
// helpers.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ext = require('../extension.js');

test('pickTool', async (t) => {
  await t.test('.wl -> wolframscript', () =>
    assert.strictEqual(ext.pickTool('/a/b/decay.wl'), 'wolframscript'));
  await t.test('.m -> matlab', () =>
    assert.strictEqual(ext.pickTool('/a/b/decay.m'), 'matlab'));
  await t.test('.M uppercase still matlab', () =>
    assert.strictEqual(ext.pickTool('/a/b/DECAY.M'), 'matlab'));
  await t.test('.py and no extension -> null (do not guess)', () => {
    assert.strictEqual(ext.pickTool('/a/b/x.py'), null);
    assert.strictEqual(ext.pickTool('/a/b/Makefile'), null);
  });
  await t.test('empty/undefined -> null', () => {
    assert.strictEqual(ext.pickTool(''), null);
    assert.strictEqual(ext.pickTool(undefined), null);
  });
});

test('buildInvocation', async (t) => {
  await t.test('matlab: cwd is the file dir, arg is basename only', () => {
    const r = ext.buildInvocation('matlab', '/w/figspec/decay_thm51.m',
      { matlabPrelude: 'rehash;' });
    assert.strictEqual(r.cwd, '/w/figspec');
    assert.deepStrictEqual(r.args,
      ['matlab', '-batch', "rehash; run('decay_thm51.m');"]);
  });
  await t.test('matlab: empty prelude leaves no stray space', () => {
    const r = ext.buildInvocation('matlab', '/w/a.m', { matlabPrelude: '  ' });
    assert.strictEqual(r.args[2], "run('a.m');");
  });
  await t.test('matlab: apostrophe in filename is doubled for MATLAB', () => {
    const r = ext.buildInvocation('matlab', "/w/it's.m", {});
    assert.ok(r.args[2].includes("run('it''s.m')"), r.args[2]);
  });
  await t.test('spaces and non-ASCII stay in one argv entry', () => {
    const r = ext.buildInvocation('wolframscript', '/w/my dir/Grüße é.wl', {});
    assert.strictEqual(r.cwd, '/w/my dir');
    assert.deepStrictEqual(r.args, ['wolframscript', '-file', 'Grüße é.wl']);
  });
  await t.test('unknown tool throws rather than guessing', () =>
    assert.throws(() => ext.buildInvocation('octave', '/w/a.m', {}), /no runner/));
});

test('findWinrun', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-find-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const inRepo = path.join(repo, 'tools', 'winrun');
  const nested = path.join(repo, 'a', 'b', 'c');
  const bundled = path.join(tmp, 'ext', 'winrun');
  const elsewhere = path.join(tmp, 'elsewhere', 'x');
  for (const d of [path.dirname(inRepo), nested, path.dirname(bundled), elsewhere]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(inRepo, '#!/bin/sh\n');
  fs.writeFileSync(bundled, '#!/bin/sh\n');

  await t.test('walks up from a nested dir', () =>
    assert.strictEqual(ext.findWinrun(nested, [], '', bundled), inRepo));
  await t.test('returns null when absent, does not loop forever at /', () =>
    assert.strictEqual(ext.findWinrun('/', [], ''), null));
  await t.test('explicit winrun.path wins when it exists', () =>
    assert.strictEqual(ext.findWinrun('/nowhere', [], inRepo, bundled), inRepo));
  await t.test('explicit winrun.path that does NOT exist -> null, no silent fallback', () =>
    assert.strictEqual(
      ext.findWinrun(nested, [], '/does/not/exist/winrun', bundled), null));
  await t.test('workspace root is searched before the bundled copy', () =>
    assert.strictEqual(ext.findWinrun(elsewhere, [repo], '', bundled), inRepo));
  // Regression: installed standalone, outside a checkout that has
  // tools/winrun, the extension found nothing and every run failed.
  await t.test('falls back to the bundled copy outside any checkout', () =>
    assert.strictEqual(ext.findWinrun(elsewhere, [], '', bundled), bundled));
  // Regression: existsSync is true for a folder, so a folder called
  // tools/winrun was returned, and every run failed with EACCES.
  await t.test('a folder named tools/winrun is skipped', () => {
    const dirRepo = path.join(tmp, 'dir repo');
    const deep = path.join(dirRepo, 'src');
    fs.mkdirSync(path.join(dirRepo, 'tools', 'winrun'), { recursive: true });
    fs.mkdirSync(deep, { recursive: true });
    assert.strictEqual(ext.findWinrun(deep, [dirRepo], '', bundled), bundled);
    assert.strictEqual(
      ext.findWinrun(deep, [], path.join(dirRepo, 'tools', 'winrun'), bundled), null);
  });
  await t.test('workspace roots with spaces are searched', () => {
    const spaced = path.join(tmp, 'my work space');
    const w = path.join(spaced, 'tools', 'winrun');
    fs.mkdirSync(path.dirname(w), { recursive: true });
    fs.writeFileSync(w, '#!/bin/sh\n');
    assert.strictEqual(ext.findWinrun(elsewhere, [spaced], '', bundled), w);
  });
  await t.test('a bundled path that is missing is not returned', () =>
    assert.strictEqual(
      ext.findWinrun(elsewhere, [], '', path.join(tmp, 'nope')), null));
});

test('winrunCommand', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-cmd-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const exe = path.join(tmp, 'exe');
  const noexe = path.join(tmp, 'noexe');
  fs.writeFileSync(exe, '#!/usr/bin/env bash\necho "ran:$*"\n', { mode: 0o755 });
  fs.writeFileSync(noexe, '#!/usr/bin/env bash\necho "ran:$*"\n', { mode: 0o644 });

  await t.test('executable script is spawned directly', () =>
    assert.deepStrictEqual(ext.winrunCommand(exe, ['a']), { file: exe, args: ['a'] }));
  await t.test('script without the execute bit goes through bash', () =>
    assert.deepStrictEqual(ext.winrunCommand(noexe, ['a', 'b c']),
      { file: 'bash', args: [noexe, 'a', 'b c'] }));
  // Regression: spawning a non-executable winrun failed with EACCES.
  await t.test('and it actually runs', () => {
    const direct = cp.spawnSync(noexe, ['x']);
    assert.ok(direct.error && direct.error.code === 'EACCES',
      'precondition: direct spawn should fail with EACCES');
    const c = ext.winrunCommand(noexe, ['x', 'y z']);
    const r = cp.spawnSync(c.file, c.args, { encoding: 'utf8' });
    assert.strictEqual(r.stdout, 'ran:x y z\n');
  });
});

test('describeExit', () => {
  assert.strictEqual(ext.describeExit(0, null), null);
  assert.strictEqual(ext.describeExit(3, null), 'exited 3');
  assert.strictEqual(ext.describeExit(null, 'SIGTERM'), 'killed by SIGTERM');
});

// Regression: output was decoded per pipe chunk with Buffer#toString,
// so a multi-byte character split across two reads became U+FFFD.
test('pipeOutput keeps UTF-8 intact across chunk boundaries', async () => {
  // Writes 'é' (0xC3 0xA9) as two separate writes with a pause between,
  // so the parent sees them in different 'data' events.
  const script = `
    process.stdout.write(Buffer.from([0x61, 0xc3]));
    setTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x0a])), 150);
  `;
  const run = (decodeOld) => new Promise((resolve) => {
    const child = cp.spawn(process.execPath, ['-e', script]);
    let text = '';
    let chunks = 0;
    if (decodeOld) {
      child.stdout.on('data', (d) => { chunks++; text += d.toString(); });
    } else {
      child.stdout.on('data', () => { chunks++; });
      ext.pipeOutput(child, (s) => { text += s; });
    }
    child.on('close', () => resolve({ text, chunks }));
  });
  const old = await run(true);
  assert.ok(old.chunks >= 2, 'precondition: bytes arrived in separate chunks');
  assert.notStrictEqual(old.text, 'aé\n', 'precondition: old decoding was wrong');
  const now = await run(false);
  assert.strictEqual(now.text, 'aé\n');
});

test('hostProblem: only a plain Windows extension host is refused', () => {
  const { hostProblem } = require('../extension.js');
  assert.match(hostProblem('win32'), /connected to WSL/);
  assert.strictEqual(hostProblem('linux'), null);
  assert.strictEqual(hostProblem('darwin'), null);
});
