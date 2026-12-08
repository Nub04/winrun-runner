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

// winrun is a bash script, and plain Windows has no bash to run it with
// (the extension does not start it there either), so every test here is
// skipped on Windows.
const noBash = process.platform === 'win32' && 'winrun is a bash script';
const noWslpath = noBash || (!hasWslpath && 'wslpath not available');

// realpath: on macOS the temp folder is reached through a symlink, and bash
// reports the resolved folder in $PWD.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-script-')));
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
// The standalone WolframScript install has no version folder. This
// records today's choice: next to a versioned install, the versioned
// one wins (sort -V orders it last).
const wsStandalone = fake('Wolfram Research/WolframScript/wolframscript.exe');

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
// opts.env may replace PATH or point WINRUN_PROGRAM_FILES at another
// folder, but only one inside tmp: if the variable were ever unset the
// aliases would resolve to the real C:\Program Files.
function winrun(args, opts = {}) {
  const env = { ...ENV, ...(opts.env || {}) };
  assert.ok(env.WINRUN_PROGRAM_FILES && env.WINRUN_PROGRAM_FILES.startsWith(tmp + path.sep),
    'WINRUN_PROGRAM_FILES must stay inside the test tree');
  return cp.spawnSync('bash', [WINRUN, ...args],
    { cwd: opts.cwd || work, env, encoding: 'utf8' });
}

// winrun stops before it runs anything when wslpath cannot translate the
// working folder. Tests that do not check translation put this stand-in
// first on PATH, so they run the same with or without WSL.
const stubBin = path.join(tmp, 'stub-wslpath');
fs.mkdirSync(stubBin, { recursive: true });
fs.writeFileSync(path.join(stubBin, 'wslpath'), "#!/bin/sh\nprintf 'STUB:%s\\n' \"$2\"\n",
  { mode: 0o755 });
const withStub = (env = {}) => ({ ...env, PATH: `${stubBin}:${env.PATH || ENV.PATH}` });

test('--list resolves each alias to the newest fake, partial globs included', { skip: noBash }, () => {
  const r = winrun(['--list']);
  assert.strictEqual(r.status, 0, r.stderr);
  const line = (a) => r.stdout.split('\n').find((l) => l.trim().startsWith(a + ' '));
  assert.ok(line('matlab').endsWith(matlabNew), line('matlab'));
  assert.ok(line('wolframscript').endsWith(wsTen), line('wolframscript'));
  assert.ok(line('mathematica').endsWith(nb), line('mathematica'));
  assert.ok(line('wolframkernel').includes('(not found)'), line('wolframkernel'));
  assert.ok(!r.stdout.includes(matlabOld) && !r.stdout.includes(wsNine));
  assert.ok(!r.stdout.includes(wsStandalone), r.stdout);
});

test('usage errors are reported, not bash "unbound variable"', { skip: noBash }, () => {
  const noProg = winrun(['--dry-run']);
  assert.strictEqual(noProg.status, 2);
  assert.match(noProg.stderr, /no PROGRAM given/);
  const noDir = winrun(['-C']);
  assert.strictEqual(noDir.status, 2);
  assert.match(noDir.stderr, /-C needs a directory/);
  assert.doesNotMatch(noProg.stderr + noDir.stderr, /unbound variable/);
});

// Regression: anchoring a relative DIR with ./ turned an empty -C into
// "./", so the program quietly started in the caller's folder.
test('-C with an empty directory fails instead of running in the caller\'s folder', { skip: noBash }, () => {
  const r = winrun(['--dry-run', '-C', '', 'wolframscript']);
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /cannot enter working directory ''/);
  assert.strictEqual(r.stdout, '', 'nothing may be printed or run');
});

// A bare name found on PATH is passed to exec as given; it must not be
// turned into "$PWD/name".
test('a program found on PATH or as a builtin is used as found', { skip: noBash }, () => {
  const r = winrun(['--dry-run', 'echo', 'x'], { env: withStub() });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('exe: echo\n'), r.stdout);
});

// Regression: a bare PROGRAM name was pinned to a same-named entry in
// the current folder ("$PWD/name") instead of being looked up on PATH.
test('a bare PROGRAM name is looked up on PATH, never in the current folder', { skip: noBash }, async (t) => {
  const here = path.join(tmp, 'shadow');
  const bin = path.join(tmp, 'shadow-bin');
  fs.mkdirSync(path.join(here, 'echo'), { recursive: true });   // a folder named echo
  fs.mkdirSync(bin, { recursive: true });
  const say = (who) => `#!/usr/bin/env bash\nprintf '${who}\\n'\n`;
  fs.writeFileSync(path.join(bin, 'wr-fake-tool'), say('from-PATH'), { mode: 0o755 });
  fs.writeFileSync(path.join(here, 'wr-fake-tool'), say('from-cwd'), { mode: 0o755 });
  fs.writeFileSync(path.join(here, 'matlab'), say('local-matlab'), { mode: 0o755 });
  const emptyPF = path.join(tmp, 'empty Program Files');
  fs.mkdirSync(emptyPF, { recursive: true });

  await t.test('a folder with the same name does not hide the PATH program', () => {
    const dry = winrun(['--dry-run', 'echo', 'hi'], { cwd: here, env: withStub() });
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.ok(dry.stdout.includes('exe: echo\n'), dry.stdout);
    const r = winrun(['echo', 'hi'], { cwd: here, env: withStub() });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, 'hi\n');
  });

  await t.test('an executable file with the same name does not shadow PATH', () => {
    const env = withStub({ PATH: `${bin}:${ENV.PATH}` });
    const dry = winrun(['--dry-run', 'wr-fake-tool'], { cwd: here, env });
    assert.ok(dry.stdout.includes('exe: wr-fake-tool\n'), dry.stdout);
    const r = winrun(['wr-fake-tool'], { cwd: here, env });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, 'from-PATH\n');
  });

  // The form the extension can reach: `winrun matlab ...` with no MATLAB
  // install found and a file called matlab next to the .m file. Dry run
  // only, so nothing named matlab is ever executed here.
  await t.test('an unresolved alias does not fall back to a local file', () => {
    const r = winrun(['--dry-run', 'matlab', '-batch', 'x'],
      { cwd: here, env: { WINRUN_PROGRAM_FILES: emptyPF } });
    assert.strictEqual(r.status, 127, r.stdout);
    assert.match(r.stderr, /cannot find 'matlab'/);
  });

  await t.test('a name that is only in the current folder is not found', () => {
    const r = winrun(['--dry-run', 'wr-fake-tool'], { cwd: here });
    assert.strictEqual(r.status, 127, r.stdout);
  });

  await t.test('a path with a slash still uses the file it names', () => {
    const r = winrun(['./wr-fake-tool'], { cwd: here, env: withStub() });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, 'from-cwd\n');
  });
});

// The help text is the header comment, which used to be cut off one
// line early.
test('--help prints the whole header and no code', { skip: noBash }, () => {
  const r = winrun(['--help']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /already on PATH\.\n$/);
  assert.doesNotMatch(r.stdout, /set -uo/);
});

// Regression: printf ' [%s]' with no arguments still prints " []", so
// no arguments and one empty argument looked the same.
test('--dry-run tells no arguments apart from one empty argument',
  { skip: noBash }, () => {
  const none = winrun(['--dry-run', 'echo'], { env: withStub() });
  const empty = winrun(['--dry-run', 'echo', ''], { env: withStub() });
  assert.strictEqual(none.status, 0, none.stderr);
  assert.ok(none.stdout.endsWith('\nargs:\n'), none.stdout);
  assert.ok(empty.stdout.endsWith('\nargs: []\n'), empty.stdout);
});

// The leading-dash case on any host. The stand-in wslpath marks what winrun
// translates as STUB:<arg>, so this shows that ./-dash.wl, which the
// extension sends, is translated as a path, while a bare -dash.wl is left
// alone as a flag (why the extension adds ./).
test('./-dash.wl is translated as a path; a bare -dash.wl is left alone',
  { skip: noBash }, () => {
  const { buildInvocation } = require('../extension.js');
  const f = path.join(work, '-dash.wl');
  fs.writeFileSync(f, '');
  const inv = buildInvocation('wolframscript', f, {});
  assert.deepStrictEqual(inv.args, ['wolframscript', '-file', './-dash.wl']);
  const r = winrun(['--dry-run', ...inv.args], { cwd: inv.cwd, env: withStub() });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.endsWith('args: [-file] [STUB:./-dash.wl]\n'), r.stdout);
  const bare = winrun(['--dry-run', 'wolframscript', '-file', '-dash.wl'],
    { cwd: inv.cwd, env: withStub() });
  assert.strictEqual(bare.status, 0, bare.stderr);
  assert.ok(bare.stdout.endsWith('args: [-file] [-dash.wl]\n'), bare.stdout);
});

// The MATLAB expression the extension sends goes after --, so winrun never
// takes it for a path. Without --, a file named like the expression, or a
// folder named like the part of it before a /, turned it into a
// \\wsl.localhost\... path, which MATLAB cannot parse. The -- itself is
// not passed on. The stand-in wslpath marks what winrun translates.
test('the extension\'s MATLAB expression is passed on untranslated', { skip: noBash },
  async (t) => {
    const { buildInvocation } = require('../extension.js');
    const cases = [
      ['a file named like the expression', 'rehash;',
        (dir) => fs.writeFileSync(path.join(dir, "rehash; run('fig_2.m');"), '')],
      ['a prelude with a / and a folder named like the part before it', "addpath('lib/x');",
        (dir) => fs.mkdirSync(path.join(dir, "addpath('lib"))],
    ];
    let i = 0;
    for (const [label, prelude, plantIn] of cases) {
      await t.test(label, () => {
        const dir = path.join(tmp, 'expr', String(i++));
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, 'fig_2.m');
        fs.writeFileSync(f, 'disp(1)\n');
        plantIn(dir);
        const expr = `${prelude} run('fig_2.m');`;
        const opts = { cwd: dir, env: withStub() };
        const bare = winrun(['--dry-run', 'matlab', '-batch', expr], opts);
        assert.match(bare.stdout, /\nargs: \[-batch\] \[STUB:/,
          'precondition: without -- the expression is translated');
        const inv = buildInvocation('matlab', f, { matlabPrelude: prelude });
        assert.strictEqual(inv.cwd, dir);
        const dry = winrun(['--dry-run', ...inv.args], opts);
        assert.strictEqual(dry.status, 0, dry.stderr);
        assert.ok(dry.stdout.includes(`exe: ${PF}/`), 'alias escaped the fake tree: ' + dry.stdout);
        assert.ok(dry.stdout.endsWith(`args: [-batch] [${expr}]\n`), dry.stdout);
        // The fake matlab.exe prints each argument it gets.
        const r = winrun(inv.args, opts);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(r.stdout.endsWith(`arg:[-batch]\narg:[${expr}]\n`), r.stdout);
      });
    }
  });

test('--list with nothing installed reports every alias as not found', { skip: noBash }, () => {
  const none = path.join(tmp, 'nothing installed');
  fs.mkdirSync(none, { recursive: true });
  const r = winrun(['--list'], { env: { WINRUN_PROGRAM_FILES: none } });
  assert.strictEqual(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines.length, 4, r.stdout);
  for (const l of lines) assert.match(l, /\(not found\)$/);
});

// A wslpath that always fails stands in for running outside WSL or a
// broken interop setup. Runs everywhere, wslpath installed or not.
test('a failing wslpath stops the run before anything starts', { skip: noBash }, () => {
  const bin = path.join(tmp, 'broken-wslpath');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'wslpath'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = { PATH: `${bin}:${ENV.PATH}` };
  for (const pre of [['--dry-run'], []]) {
    const r = winrun([...pre, 'wolframscript', '-file', 'a b.wl'], { env });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stderr, /cannot translate working directory/);
    assert.strictEqual(r.stdout, '', 'the fake program must not have run');
  }
});

test('unknown program exits 127', { skip: noBash }, () => {
  const r = winrun(['no-such-program-xyz']);
  assert.strictEqual(r.status, 127);
  assert.match(r.stderr, /cannot find 'no-such-program-xyz'/);
});

test('path translation', { skip: noWslpath }, async (t) => {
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

  // Regression: a Windows-style switch such as /c or /S was taken for an
  // output path, because its parent "/" exists, and became
  // \\wsl.localhost\<distro>\c. A single bare name under / is taken
  // for a switch; an output path in a real folder is still translated.
  await t.test('Windows-style /switches are not taken for output paths', () => {
    const sw = ['/wr-no-such-c', '/WR-NO-SUCH-S', '/wr-no-such=C:\\x', '/?'];
    const r = winrun(['--dry-run', 'wolframscript', ...sw, '/tmp/wr-no-such.txt']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`args: ${sw.map((s) => `[${s}]`).join(' ')} `), r.stdout);
    assert.ok(r.stdout.includes(`[${wp('/tmp')}\\wr-no-such.txt]`), r.stdout);
  });

  // Regression: the switch exception above also caught new paths at the
  // root, so /newfile.txt and /newdir/ went to Windows verbatim and were
  // read against the current drive. A single bare name with no "." and
  // no trailing "/" is a switch, and so is a /name:value or /name=value
  // (next test); anything else is a path, even when its parent folder
  // does not exist (/a/b). Names that exist on this
  // machine would be translated anyway, so they are left out.
  const switches = ['/c', '/S', '/?', '/batch', '/nosplash', '/r', '/wr-no-such=C:\\x'];
  const rootPaths = ['/newfile.txt', '/newdir/', '/a/b'];
  await t.test('/switches pass through, root paths are translated',
    { skip: [...switches, ...rootPaths].some((a) => fs.existsSync(a)) && 'a test name exists here' },
    () => {
      const r = winrun(['--dry-run', 'wolframscript', ...switches, ...rootPaths]);
      assert.strictEqual(r.status, 0, r.stderr);
      const root = wp('/').replace(/\\$/, '');
      const want = [...switches, `${root}\\newfile.txt`, `${root}\\newdir`, `${root}\\a\\b`];
      assert.ok(r.stdout.endsWith(`args: ${want.map((a) => `[${a}]`).join(' ')}\n`), r.stdout);
    });

  // Regression: the path-shape rule above caught Windows switches whose
  // value has a "." or a "/", so /out:hello.exe became
  // \\wsl.localhost\<distro>\out:hello.exe and /p:OutDir=bin/x lost its
  // colon. A "/" argument whose first segment holds ":" or "=" is a
  // switch. A ":" or "=" in a later segment does not make it one.
  const valueSwitches = ['/out:hello.exe', '/p:Version=1.2.3', '/Fe:a.exe', '/D_X=1.0',
    '/p:OutDir=bin/x'];
  const kept = ['/c', '/S', '/?', '/batch', '//server/share'];
  const keptPaths = ['/newfile.txt', '/newdir/', '/a/b', '/a/b=c.txt'];
  await t.test('/switches with a value pass through, root paths are still translated',
    { skip: [...valueSwitches, ...kept, ...keptPaths, '/p', '/a'].some((a) => fs.existsSync(a))
      && 'a test name exists here' },
    () => {
      const r = winrun(['--dry-run', 'wolframscript', ...valueSwitches, ...kept, ...keptPaths]);
      assert.strictEqual(r.status, 0, r.stderr);
      const root = wp('/').replace(/\\$/, '');
      const want = [...valueSwitches, ...kept, `${root}\\newfile.txt`, `${root}\\newdir`,
        `${root}\\a\\b`, `${root}\\a\\b=c.txt`];
      assert.ok(r.stdout.endsWith(`args: ${want.map((a) => `[${a}]`).join(' ')}\n`), r.stdout);

      const empty = winrun(['--dry-run', '-C', '', 'wolframscript', ...valueSwitches]);
      assert.strictEqual(empty.status, 1, empty.stdout);
      assert.match(empty.stderr, /cannot enter working directory ''/);
      assert.strictEqual(empty.stdout, '');
    });

  // The parent-"/" exception must not reach a drive root, whose parent
  // is /mnt/c rather than /. Dry run only; nothing is created there.
  await t.test('an output path at the root of a Windows drive becomes C:\\name',
    { skip: !fs.existsSync('/mnt/c/') && 'no /mnt/c' }, () => {
      const r = winrun(['--dry-run', 'wolframscript', '/mnt/c/wr-no-such.txt']);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes(`[${wp('/mnt/c').replace(/\\$/, '')}\\wr-no-such.txt]`), r.stdout);
    });

  // What the extension sends for a .wl file, through the real script:
  // the bare name must come out as one whole Windows path, whatever
  // shell-special characters it holds.
  await t.test('the extension\'s -file NAME survives quotes, $, backticks and brackets', () => {
    const { buildInvocation } = require('../extension.js');
    const name = 'it\'s $HOME `id` (1) [2] {3} & ; | "q" é😀.wl';
    fs.writeFileSync(path.join(work, name), '');
    const inv = buildInvocation('wolframscript', path.join(work, name), {});
    const r = winrun(['--dry-run', ...inv.args], { cwd: inv.cwd });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.endsWith(`args: [-file] [${wp(path.join(work, name))}]\n`), r.stdout);
  });

  // The same for a double quote, a newline, a single quote and a leading -.
  // The extension sends ./NAME, so winrun translates even a name that
  // starts with -. wslpath turns the characters Windows does not allow in
  // a file name, such as " and a newline, into private-use characters, so
  // neither reaches the Windows command line.
  await t.test('the extension\'s -file ./NAME is one Windows path for awkward names', () => {
    const { buildInvocation } = require('../extension.js');
    const dry = winrun(['--dry-run', 'wolframscript']);
    assert.ok(dry.stdout.includes(`exe: ${PF}/`), 'alias escaped the fake tree: ' + dry.stdout);
    for (const name of ['q"q.wl', 'nl\nnl.wl', "it's.wl", '-dash.wl']) {
      fs.writeFileSync(path.join(work, name), '');
      const inv = buildInvocation('wolframscript', path.join(work, name), {});
      const want = wp(path.join(work, name));
      assert.match(want, /^\\\\wsl/);
      assert.doesNotMatch(want, /["\n]/);
      const d = winrun(['--dry-run', ...inv.args], { cwd: inv.cwd });
      assert.strictEqual(d.status, 0, d.stderr);
      assert.ok(d.stdout.endsWith(`args: [-file] [${want}]\n`), JSON.stringify(d.stdout));
      const r = winrun(inv.args, { cwd: inv.cwd });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.endsWith(`arg:[-file]\narg:[${want}]\n`), JSON.stringify(r.stdout));
    }
  });

  await t.test('Windows-shaped arguments pass through unchanged', () => {
    const win = ['C:\\x', 'C:/wr-no-such/y.txt', '\\\\server\\share\\x', '//server/share/x'];
    const r = winrun(['--dry-run', 'wolframscript', ...win]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.endsWith(`args: ${win.map((a) => `[${a}]`).join(' ')}\n`), r.stdout);
  });

  // Documented behaviour: -C only sets the working directory. A relative
  // argument that exists only inside DIR is not looked up there.
  await t.test('-C DIR does not resolve relative arguments against DIR', () => {
    const r = winrun(['--dry-run', '-C', 'sub', 'wolframscript', '-file', 'inner.wl']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`cwd: ${wp(path.join(work, 'sub'))}`), r.stdout);
    assert.ok(r.stdout.includes('[inner.wl]'), r.stdout);
  });

  // Baseline behaviour, kept: an argument that exists relative to the
  // caller's folder is translated even when -C names another folder.
  await t.test('-C DIR still translates arguments relative to the caller', () => {
    const r = winrun(['--dry-run', '-C', 'sub', 'wolframscript', '-file', 'a b.wl']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`[${wp(path.join(work, 'a b.wl'))}]`), r.stdout);
  });

  await t.test('-C DIR: the caller\'s folder wins when a name exists in both', () => {
    fs.writeFileSync(path.join(work, 'both.wl'), '');
    fs.writeFileSync(path.join(work, 'sub', 'both.wl'), '');
    const r = winrun(['--dry-run', '-C', 'sub', 'wolframscript', 'both.wl', 'sub/out.txt']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`[${wp(path.join(work, 'both.wl'))}]`), r.stdout);
    assert.ok(r.stdout.includes(`[${wp(path.join(work, 'sub'))}\\out.txt]`), r.stdout);
  });

  await t.test('-C DIR: an output path is only tried in the caller\'s folder', () => {
    fs.mkdirSync(path.join(work, 'sub', 'deep'), { recursive: true });
    const r = winrun(['--dry-run', '-C', 'sub', 'wolframscript', 'deep/new.txt', 'nope/new.txt']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('[deep/new.txt]'), r.stdout);
    assert.ok(r.stdout.includes('[nope/new.txt]'), r.stdout);
  });

  await t.test('a bare name that does not exist is not treated as an output path', () => {
    const r = winrun(['--dry-run', '-C', 'sub', 'wolframscript', 'fresh.txt']);
    assert.ok(r.stdout.includes('[fresh.txt]'), r.stdout);
  });

  // The caller-first lookup must not turn '' into the caller's folder.
  await t.test('an empty argument passes through, with or without -C', () => {
    for (const pre of [[], ['-C', 'sub']]) {
      const r = winrun(['--dry-run', ...pre, 'wolframscript', '', 'x']);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes('args: [] [x]\n'), r.stdout);
    }
  });

  // Regression: `cd -- "$CWD"` followed CDPATH and treated "-" as
  // $OLDPWD, so -C went to another folder and printed its name on stdout.
  await t.test('-C DIR is the folder named, whatever CDPATH and OLDPWD say', () => {
    const elsewhere = path.join(tmp, 'cdpath');
    fs.mkdirSync(path.join(elsewhere, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(work, '-'), { recursive: true });
    const env = { CDPATH: elsewhere, OLDPWD: elsewhere };
    for (const [dir, want] of [['sub', path.join(work, 'sub')], ['-', path.join(work, '-')]]) {
      const r = winrun(['--dry-run', '-C', dir, 'wolframscript'], { env });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.startsWith(`cwd: ${wp(want)}\n`), r.stdout);
    }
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
