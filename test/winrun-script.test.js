// The bundled bash script, run against a tree of FAKE Windows programs.
// WINRUN_PROGRAM_FILES points the aliases at that tree and PATH is cut
// down to the fake bin plus system dirs, so no real MATLAB or Wolfram
// can be started from here.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WINRUN = path.join(__dirname, '..', 'winrun');
const hasWslpath = cp.spawnSync('wslpath', ['-w', '/'], { encoding: 'utf8' }).status === 0;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-script-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PF = path.join(tmp, 'Program Files');
const FAKE = `#!/usr/bin/env bash
printf 'fake:%s\\n' "$(basename "$0")"
printf 'pwd:%s\\n' "$PWD"
for a in "$@"; do printf 'arg:[%s]\\n' "$a"; done
`;
function fake(rel) {
  const p = path.join(PF, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, FAKE, { mode: 0o755 });
  return p;
}
const matlabOld = fake('MATLAB/R2025a/bin/matlab.exe');
const matlabNew = fake('MATLAB/R2026b/bin/matlab.exe');
const wsNine = fake('Wolfram Research/Wolfram/9.0/wolframscript.exe');
const wsTen = fake('Wolfram Research/Wolfram/10.0/wolframscript.exe');
// Only the 14.x+ notebook front end exists, so one of the two
// `mathematica` globs is unmatched: the partial-glob case.
const nb = fake('Wolfram Research/Wolfram/10.0/WolframNB.exe');

const work = path.join(tmp, 'work dir', 'Grüße');
fs.mkdirSync(path.join(work, 'sub'), { recursive: true });
fs.writeFileSync(path.join(work, 'a b.wl'), 'Print[1]\n');
fs.writeFileSync(path.join(work, 'sub', 'inner.wl'), 'Print[2]\n');

const ENV = {
  HOME: process.env.HOME || tmp,
  PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  WINRUN_PROGRAM_FILES: PF,
  LANG: 'C.UTF-8',
};
function winrun(args, opts = {}) {
  assert.strictEqual(ENV.WINRUN_PROGRAM_FILES, PF);
  return cp.spawnSync('bash', [WINRUN, ...args],
    { cwd: opts.cwd || work, env: ENV, encoding: 'utf8' });
}

test('--list resolves each alias to the newest fake, partial globs included', () => {
  const r = winrun(['--list']);
  assert.strictEqual(r.status, 0, r.stderr);
  const line = (a) => r.stdout.split('\n').find((l) => l.trim().startsWith(a + ' '));
  assert.ok(line('matlab').endsWith(matlabNew), line('matlab'));
  assert.ok(line('wolframscript').endsWith(wsTen), line('wolframscript'));
  assert.ok(line('mathematica').endsWith(nb), line('mathematica'));
  assert.ok(line('wolframkernel').includes('(not found)'), line('wolframkernel'));
  assert.ok(!r.stdout.includes(matlabOld) && !r.stdout.includes(wsNine));
});

test('usage errors are reported, not bash "unbound variable"', () => {
  const noProg = winrun(['--dry-run']);
  assert.strictEqual(noProg.status, 2);
  assert.match(noProg.stderr, /no PROGRAM given/);
  const noDir = winrun(['-C']);
  assert.strictEqual(noDir.status, 2);
  assert.match(noDir.stderr, /-C needs a directory/);
  assert.doesNotMatch(noProg.stderr + noDir.stderr, /unbound variable/);
});

// A bare name found by `command -v` may be a builtin with no path; it
// must not be turned into "$PWD/name".
test('a program found on PATH or as a builtin is used as found', () => {
  const r = winrun(['--dry-run', 'echo', 'x']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('exe: echo\n'), r.stdout);
});

test('unknown program exits 127', () => {
  const r = winrun(['no-such-program-xyz']);
  assert.strictEqual(r.status, 127);
  assert.match(r.stderr, /cannot find 'no-such-program-xyz'/);
});

test('path translation', { skip: !hasWslpath && 'wslpath not available' }, async (t) => {
  const wp = (p) => cp.spawnSync('wslpath', ['-w', p], { encoding: 'utf8' }).stdout.trim();

  await t.test('flags and MATLAB expressions pass through byte for byte', () => {
    const expr = "rehash; run('a b.m');";
    const r = winrun(['--dry-run', 'matlab', '-batch', expr]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`exe: ${matlabNew}`), r.stdout);
    assert.ok(r.stdout.includes(`args: [-batch] [${expr}]`), r.stdout);
    assert.ok(r.stdout.includes(`cwd: ${wp(work)}`), r.stdout);
  });

  await t.test('existing file with spaces and non-ASCII is translated whole', () => {
    const r = winrun(['--dry-run', 'wolframscript', '-file', 'a b.wl']);
    assert.strictEqual(r.status, 0, r.stderr);
    const want = wp(path.join(work, 'a b.wl'));
    assert.match(want, /^\\\\wsl/);
    assert.ok(r.stdout.includes(`[${want}]`), r.stdout);
  });

  await t.test('output path in an existing dir is translated, others are not', () => {
    const r = winrun(['--dry-run', 'wolframscript', 'sub/new.txt',
      'missing/x.txt', '--', 'sub/inner.wl']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`[${wp(path.join(work, 'sub'))}\\new.txt]`), r.stdout);
    assert.ok(r.stdout.includes('[missing/x.txt]'), r.stdout);
    assert.ok(r.stdout.includes('[sub/inner.wl]'), 'after -- nothing is translated');
  });

  // Regression: with -C, relative arguments were resolved against the
  // caller's directory, not DIR, so they silently went untranslated.
  await t.test('-C DIR resolves relative arguments against DIR', () => {
    const r = winrun(['--dry-run', '-C', 'sub', 'wolframscript', '-file', 'inner.wl']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`cwd: ${wp(path.join(work, 'sub'))}`), r.stdout);
    assert.ok(r.stdout.includes(`[${wp(path.join(work, 'sub', 'inner.wl'))}]`), r.stdout);
  });

  await t.test('-C to a missing directory fails cleanly', () => {
    const r = winrun(['--dry-run', '-C', 'nope', 'matlab']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /cannot enter working directory/);
  });

  await t.test('a real run execs the fake in DIR with translated args', () => {
    // Fail safe: only run for real if the alias resolves into the fake tree.
    const dry = winrun(['--dry-run', 'wolframscript']);
    assert.ok(dry.stdout.includes(`exe: ${PF}/`), 'alias escaped the fake tree: ' + dry.stdout);
    const r = winrun(['wolframscript', '-file', 'a b.wl']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('fake:wolframscript.exe'), r.stdout);
    assert.ok(r.stdout.includes(`pwd:${work}\n`), r.stdout);
    assert.ok(r.stdout.includes(`arg:[${wp(path.join(work, 'a b.wl'))}]`), r.stdout);
  });

  // Regression: a relative PROGRAM path was looked up from the caller's
  // directory but exec'd after cd'ing to -C DIR, so it was not found.
  await t.test('relative PROGRAM path still works with -C', () => {
    const rel = path.relative(work, matlabNew);
    const r = winrun(['-C', 'sub', rel, '-batch', 'x']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('fake:matlab.exe'), r.stdout);
    assert.ok(r.stdout.includes(`pwd:${path.join(work, 'sub')}\n`), r.stdout);
  });
});
