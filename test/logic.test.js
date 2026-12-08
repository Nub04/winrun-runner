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
    assert.strictEqual(ext.pickTool('/a/b/demo.wl'), 'wolframscript'));
  await t.test('.m -> matlab', () =>
    assert.strictEqual(ext.pickTool('/a/b/demo.m'), 'matlab'));
  await t.test('.M uppercase still matlab', () =>
    assert.strictEqual(ext.pickTool('/a/b/DEMO.M'), 'matlab'));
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
  // -- goes before -batch, so winrun passes the expression on as it is
  // (test/winrun-script.test.js runs it through the script).
  await t.test('matlab: cwd is the file dir, arg is basename only', () => {
    const r = ext.buildInvocation('matlab', '/w/project/demo_run.m',
      { matlabPrelude: 'rehash;' });
    assert.strictEqual(r.cwd, '/w/project');
    assert.deepStrictEqual(r.args,
      ['matlab', '--', '-batch', "rehash; run('demo_run.m');"]);
  });
  await t.test('matlab: empty prelude leaves no stray space', () => {
    const r = ext.buildInvocation('matlab', '/w/a.m', { matlabPrelude: '  ' });
    assert.strictEqual(r.args[3], "run('a.m');");
  });
  // MATLAB needs a ; or , between two statements on one line. Joined with
  // a space alone, a prelude of `format long` gave
  // `format long run('fig_2.m');`.
  await t.test('matlab: a prelude that does not end in ; or , gets a ;', () => {
    const expr = (prelude) =>
      ext.buildInvocation('matlab', '/w/fig_2.m', { matlabPrelude: prelude }).args.at(-1);
    assert.strictEqual(expr('format long'), "format long; run('fig_2.m');");
    assert.strictEqual(expr('  format long  '), "format long; run('fig_2.m');");
    assert.strictEqual(expr('rehash;'), "rehash; run('fig_2.m');");
    assert.strictEqual(expr('x = 1,'), "x = 1, run('fig_2.m');");
    for (const empty of ['', '   ', undefined]) {
      assert.strictEqual(expr(empty), "run('fig_2.m');", JSON.stringify(empty));
    }
  });
  await t.test('spaces and non-ASCII stay in one argv entry, as ./NAME', () => {
    const r = ext.buildInvocation('wolframscript', '/w/my dir/Grüße é.wl', {});
    assert.strictEqual(r.cwd, '/w/my dir');
    assert.deepStrictEqual(r.args, ['wolframscript', '-file', './Grüße é.wl']);
  });
  await t.test('unknown tool throws rather than guessing', () =>
    assert.throws(() => ext.buildInvocation('octave', '/w/a.m', {}), /no runner/));
});

// MATLAB's run() puts the script's name into statements it evaluates,
// without escaping it, so a quote in the name could end up as code. Only
// names MATLAB accepts as a script name are passed on: a letter, then
// letters, digits and underscores.
test('file names that need care', async (t) => {
  const refusedForMatlab = [
    'a"b.m', 'a\nb.m', "it's.m", '-dash.m',          // the four the review asked for
    "x'),disp(1),('.m",                               // a quote that would close which('...')
    'my file.m', 'a-b.m', '9lives.m', 'a;b.m', 'Grüße.m',
    // Run In... matlab on a file that is not .m: run('notes.m') would run
    // a different file from the one on screen.
    'notes', 'x.wl', 'demo.txt',
    // run('x.m') for a file x.M names x.m, which a Linux folder can hold
    // as a separate file.
    'x.M', 'DEMO.M',
  ];
  for (const name of refusedForMatlab) {
    await t.test(`matlab refuses ${JSON.stringify(name)}`, () => {
      const f = `/w/${name}`;
      const why = ext.nameProblem('matlab', f);
      assert.match(why || '', /^winrun: .* was not run\. MATLAB runs a script by its name/);
      assert.ok(why.includes(JSON.stringify(name)), why);
      assert.throws(() => ext.buildInvocation('matlab', f, { matlabPrelude: 'rehash;' }),
        (e) => e.message === why);
    });
  }
  await t.test('matlab takes a letter, then letters, digits and underscores', () => {
    for (const name of ['demo.m', 'Demo_2.m', 'X.m', 'a1_b2_c3.m']) {
      assert.strictEqual(ext.nameProblem('matlab', `/w/${name}`), null, name);
      const stem = name.slice(0, -2);
      assert.deepStrictEqual(ext.buildInvocation('matlab', `/w/${name}`, {}).args,
        ['matlab', '--', '-batch', `run('${stem}.m');`]);
    }
  });
  // winrun translates an existing ./NAME into one whole Windows path, and
  // never touches an argument that starts with -. So the name always goes
  // as ./NAME: a name with a leading - would otherwise reach wolframscript
  // untranslated, where it could be read as an option.
  for (const name of ['a"b.wl', 'a\nb.wl', "it's.wl", '-dash.wl', '--x.wl']) {
    await t.test(`wolframscript passes ${JSON.stringify(name)} as ./NAME`, () => {
      assert.strictEqual(ext.nameProblem('wolframscript', `/w/${name}`), null);
      assert.deepStrictEqual(ext.buildInvocation('wolframscript', `/w/${name}`, {}),
        { cwd: '/w', args: ['wolframscript', '-file', `./${name}`] });
    });
  }
});

// findWinrun(configured, bundled): winrun.path when it is set, else the
// copy bundled with the extension. Nothing near the file or in the
// workspace is looked at; test/extension.test.js checks that end to end.
test('findWinrun', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-find-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const configured = path.join(tmp, 'my tools', 'winrun');
  const bundled = path.join(tmp, 'ext', 'winrun');
  const folder = path.join(tmp, 'a folder', 'winrun');
  for (const d of [path.dirname(configured), path.dirname(bundled), folder]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(configured, '#!/bin/sh\n');
  fs.writeFileSync(bundled, '#!/bin/sh\n');

  await t.test('winrun.path is used when it is a file', () =>
    assert.strictEqual(ext.findWinrun(configured, bundled), configured));
  await t.test('winrun.path that does NOT exist -> null, no silent fallback', () =>
    assert.strictEqual(
      ext.findWinrun(path.join(tmp, 'missing', 'winrun'), bundled), null));
  // Regression: existsSync is true for a folder, so a folder called
  // winrun was returned, and every run failed with EACCES.
  await t.test('winrun.path that is a folder -> null', () =>
    assert.strictEqual(ext.findWinrun(folder, bundled), null));
  // A relative path was checked against the extension host's folder but
  // run from the file's folder, so it could name two different files.
  await t.test('a relative winrun.path -> null, even when it exists from here', (st) => {
    const here = process.cwd();
    process.chdir(tmp);
    st.after(() => process.chdir(here));
    const rel = path.join('my tools', 'winrun');
    assert.ok(fs.statSync(rel).isFile(), 'precondition: the relative path exists from here');
    assert.strictEqual(ext.findWinrun(rel, bundled), null);
    assert.strictEqual(ext.findWinrun(`.${path.sep}${rel}`, bundled), null);
  });
  await t.test('empty winrun.path -> the bundled copy', () =>
    assert.strictEqual(ext.findWinrun('', bundled), bundled));
  await t.test('a bundled path that is missing is not returned', () =>
    assert.strictEqual(ext.findWinrun('', path.join(tmp, 'nope')), null));
});

// Windows has no execute bit to check (X_OK only tests that the file
// exists) and no bash, and the extension does not start winrun there.
test('winrunCommand', { skip: process.platform === 'win32' && 'POSIX modes and bash only' },
  async (t) => {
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

// VS Code turns [label](target) in a notification into a link, and a
// command: link runs that command when it is clicked. noLinks is applied
// to file names in messages; test/extension.test.js checks each message.
test('noLinks swaps [ and ] for full-width ones, so no link can form', () => {
  const name = '[Rename it](command:workbench.action.terminal.sendSequence?%7B...%7D).m';
  const shown = ext.noLinks(name);
  assert.strictEqual(shown,
    '\uFF3BRename it\uFF3D(command:workbench.action.terminal.sendSequence?%7B...%7D).m');
  assert.ok(!/[[\]]/.test(shown), shown);
  assert.strictEqual(ext.noLinks('a[1]]['), 'a\uFF3B1\uFF3D\uFF3D\uFF3B');
  assert.strictEqual(ext.noLinks('fig_2.m'), 'fig_2.m');
});

test('hostProblem: only a plain Windows extension host is refused', () => {
  const { hostProblem } = require('../extension.js');
  assert.match(hostProblem('win32'), /connected to WSL/);
  assert.strictEqual(hostProblem('linux'), null);
  assert.strictEqual(hostProblem('darwin'), null);
});
