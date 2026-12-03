#!/usr/bin/env node
// Exercises the parts of extension.js that do not need VS Code, plus a
// real end-to-end winrun --dry-run. Run:  node selftest.js
//
// What this does NOT cover: the IDE wiring (command registration,
// status bar, output channel). Those need a running VS Code.
'use strict';

const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ext = require('./extension.js');

let pass = 0;
function t(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

console.log('pickTool');
t('.wl -> wolframscript', () =>
  assert.strictEqual(ext.pickTool('/a/b/decay.wl'), 'wolframscript'));
t('.m -> matlab', () =>
  assert.strictEqual(ext.pickTool('/a/b/decay.m'), 'matlab'));
t('.M uppercase still matlab', () =>
  assert.strictEqual(ext.pickTool('/a/b/DECAY.M'), 'matlab'));
t('.py -> null (do not guess)', () =>
  assert.strictEqual(ext.pickTool('/a/b/x.py'), null));
t('no extension -> null', () =>
  assert.strictEqual(ext.pickTool('/a/b/Makefile'), null));
t('empty/undefined -> null', () => {
  assert.strictEqual(ext.pickTool(''), null);
  assert.strictEqual(ext.pickTool(undefined), null);
});

console.log('buildInvocation');
t('matlab: cwd is the file dir, arg is basename only', () => {
  const r = ext.buildInvocation('matlab', '/w/figspec/decay_thm51.m',
    { matlabPrelude: 'rehash;' });
  assert.strictEqual(r.cwd, '/w/figspec');
  assert.deepStrictEqual(r.args,
    ['matlab', '-batch', "rehash; run('decay_thm51.m');"]);
});
t('matlab: empty prelude leaves no stray space', () => {
  const r = ext.buildInvocation('matlab', '/w/a.m', { matlabPrelude: '  ' });
  assert.strictEqual(r.args[2], "run('a.m');");
});
t("matlab: apostrophe in filename is escaped for MATLAB", () => {
  const r = ext.buildInvocation('matlab', "/w/it's.m", {});
  // MATLAB escapes ' inside a single-quoted string by doubling it.
  assert.ok(r.args[2].includes("run('it''s.m')"), r.args[2]);
});
t('wolframscript: -file with basename', () => {
  const r = ext.buildInvocation('wolframscript', '/w/figspec/decay.wl', {});
  assert.strictEqual(r.cwd, '/w/figspec');
  assert.deepStrictEqual(r.args, ['wolframscript', '-file', 'decay.wl']);
});
t('unknown tool throws rather than guessing', () =>
  assert.throws(() => ext.buildInvocation('octave', '/w/a.m', {}), /no runner/));

console.log('findWinrun');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-selftest-'));
fs.mkdirSync(path.join(tmp, 'repo', 'tools'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'repo', 'a', 'b', 'c'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'repo', 'tools', 'winrun'), '#!/bin/sh\n');
t('walks up from a nested dir', () =>
  assert.strictEqual(
    ext.findWinrun(path.join(tmp, 'repo', 'a', 'b', 'c'), [], ''),
    path.join(tmp, 'repo', 'tools', 'winrun')));
t('returns null when absent, does not loop forever at /', () =>
  assert.strictEqual(ext.findWinrun('/', [], ''), null));
t('explicit winrun.path wins when it exists', () =>
  assert.strictEqual(
    ext.findWinrun('/nowhere', [], path.join(tmp, 'repo', 'tools', 'winrun')),
    path.join(tmp, 'repo', 'tools', 'winrun')));
t('explicit winrun.path that does NOT exist -> null, no silent fallback', () =>
  assert.strictEqual(ext.findWinrun(path.join(tmp, 'repo', 'a'), [],
    '/does/not/exist/winrun'), null));
fs.rmSync(tmp, { recursive: true, force: true });

console.log('end-to-end against the real winrun');
const here = __dirname;
const real = ext.findWinrun(here, [], '');
t('the repo winrun is discoverable from this extension dir', () =>
  assert.ok(real, 'tools/winrun not found from ' + here));
if (real) {
  const figspec = path.resolve(here, '..', '..', 'paper', 'figspec');
  if (fs.existsSync(path.join(figspec, 'decay_thm51.m'))) {
    const inv = ext.buildInvocation(
      'matlab', path.join(figspec, 'decay_thm51.m'), { matlabPrelude: 'rehash;' });
    const r = cp.spawnSync(real, ['--dry-run', ...inv.args],
      { cwd: inv.cwd, encoding: 'utf8' });
    t('winrun --dry-run succeeds', () =>
      assert.strictEqual(r.status, 0, r.stderr));
    t('the -batch flag is NOT path-translated', () =>
      assert.ok(r.stdout.includes('[-batch]'), r.stdout));
    t('the MATLAB expression is NOT path-translated', () =>
      assert.ok(r.stdout.includes("[rehash; run('decay_thm51.m');]"), r.stdout));
    t('cwd is handed over as a Windows path', () =>
      assert.ok(/cwd: \\\\wsl|cwd: [A-Z]:\\/.test(r.stdout), r.stdout));

    const winv = ext.buildInvocation(
      'wolframscript', path.join(figspec, 'decay_thm51.wl'), {});
    const w = cp.spawnSync(real, ['--dry-run', ...winv.args],
      { cwd: winv.cwd, encoding: 'utf8' });
    t('an existing .wl IS path-translated to Windows form', () =>
      assert.ok(/\[(\\\\wsl|[A-Z]:\\).*decay_thm51\.wl\]/.test(w.stdout), w.stdout));
  } else {
    console.log('  skip end-to-end: paper/figspec not present');
  }

  // Regression: an alias whose candidate list is only PARTIALLY matched
  // must still resolve. `winrun` runs under `pipefail`, and collecting
  // candidates with a single `ls` made one unmatched glob fail the whole
  // pipeline -- silently reporting "not found" for a program that was
  // installed. Asserted as an invariant rather than against this
  // machine's layout: if the target exists, --list must report it.
  console.log('winrun --list (partial-glob regression)');
  const list = cp.spawnSync(real, ['--list'], { encoding: 'utf8' });
  t('--list exits 0', () => assert.strictEqual(list.status, 0, list.stderr));
  const probes = [
    ['mathematica', '/mnt/c/Program Files/Wolfram Research/Wolfram'],
    ['matlab', '/mnt/c/Program Files/MATLAB'],
  ];
  for (const [alias, root] of probes) {
    if (!fs.existsSync(root)) {
      console.log(`  skip ${alias}: ${root} not present`);
      continue;
    }
    t(`${alias} resolves when its program is installed`, () => {
      const line = list.stdout.split('\n').find((l) => l.includes(alias));
      assert.ok(line, `no --list line for ${alias}`);
      assert.ok(!line.includes('(not found)'),
        `${alias} reported not found though ${root} exists: ${line}`);
    });
  }
}

console.log(`\n${pass} passed${process.exitCode ? ', SOME FAILED' : ''}`);
