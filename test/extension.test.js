// The VS Code wiring, driven through a mock `vscode` module. Runs go to
// a FAKE winrun script, so nothing here can start a Windows program.
// Set WINRUN_EXT=/path/to/extension.js to run these against another
// copy (for example the pre-fix baseline).
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeVscode, editorFor, loadExtension } = require('./helpers/vscode-mock.js');

const EXT = process.env.WINRUN_EXT || path.join(__dirname, '..', 'extension.js');
const REPO = path.join(__dirname, '..');

// realpath: on macOS the temp folder is reached through a symlink, and bash
// reports the resolved folder in $PWD.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-ext-')));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const fakeWinrun = path.join(tmp, 'bin', 'fake-winrun');
fs.mkdirSync(path.dirname(fakeWinrun), { recursive: true });
fs.writeFileSync(fakeWinrun, `#!/usr/bin/env bash
if [ "$1" = --list ]; then sleep 0.4; echo "  matlab         FAKE-MATLAB"; exit 0; fi
d=$(cat "$PWD/.sleep" 2>/dev/null)
printf 'cwd=%s\\n' "$PWD"
for a in "$@"; do printf '<%s>\\n' "$a"; done
printf 'Gr\\xc3'; sleep 0.1; printf '\\xbc\\xc3\\x9fe\\n'
[ -n "$d" ] && sleep "$d"
[ -f "$PWD/.fail" ] && exit 3
exit 0
`, { mode: 0o755 });

// A plain Windows extension host refuses to run winrun (see hostProblem),
// so the tests of a run in a WSL or Linux window are skipped there.
const notOnWindows = process.platform === 'win32' &&
  'a plain Windows window does not run winrun';

// A stand-in for the copy of winrun bundled with the extension, in a
// folder passed as extensionPath, so no test starts the real script.
const fakeExt = path.join(tmp, 'fake-ext');
const fakeBundled = path.join(fakeExt, 'winrun');
fs.mkdirSync(fakeExt, { recursive: true });
fs.writeFileSync(fakeBundled, `#!/usr/bin/env bash
if [ "$1" = --list ]; then echo "  matlab         FAKE-BUNDLED-LIST"; exit 0; fi
echo "ran=FAKE-BUNDLED"
exit 0
`, { mode: 0o755 });

// Puts a tools/winrun in dir that must never run. If it runs, it leaves
// a marker file next to itself; returns the marker's path.
function plant(dir) {
  const p = path.join(dir, 'tools', 'winrun');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '#!/usr/bin/env bash\n: > "$0.ran"\necho PLANTED-RAN\n',
    { mode: 0o755 });
  return p + '.ran';
}

function setup(t, { config = {}, folders = [], file, extensionPath = REPO } = {}) {
  const { vscode, state } = makeVscode({
    config: { path: fakeWinrun, matlabPrelude: 'rehash;', ...config }, folders });
  const ext = loadExtension(EXT, vscode);
  if (file) state.activeTextEditor = editorFor(file);
  const ctx = { subscriptions: [], extensionPath };
  ext.activate(ctx);
  t.after(() => ctx.subscriptions.forEach((d) => d.dispose && d.dispose()));
  return { state, ext };
}

async function waitFor(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}
const text = (state) => state.output.join('');
const finished = (state) => /(exit 0|exited \d+|killed by \w+) after/.test(text(state));

// The folder name has a quote, a space and a non-ASCII letter; the file
// name is one MATLAB can run (see 'file names that need care').
function project(name) {
  const dir = path.join(tmp, name, "it's my figs é");
  fs.mkdirSync(dir, { recursive: true });
  const m = path.join(dir, 'demo.m');
  fs.writeFileSync(m, 'disp(1)\n');
  return { dir, m };
}

// VS Code disposes context.subscriptions on deactivate. Everything activate
// registers must be in there, or it stays registered, and holds the
// activation's objects, after the extension is deactivated.
test('deactivating leaves nothing registered', () => {
  const { vscode, state } = makeVscode({ config: { path: fakeWinrun } });
  const ext = loadExtension(EXT, vscode);
  for (let i = 0; i < 3; i++) {
    const ctx = { subscriptions: [], extensionPath: fakeExt };
    ext.activate(ctx);
    assert.deepStrictEqual(state.live,
      { outputChannels: 1, statusItems: 1, commands: 3, listeners: 2 });
    ctx.subscriptions.forEach((d) => d.dispose());
    ext.deactivate();
    assert.deepStrictEqual(state.live,
      { outputChannels: 0, statusItems: 0, commands: 0, listeners: 0 });
    assert.deepStrictEqual(Object.keys(state.commands), []);
    assert.strictEqual(state.editorListeners.length + state.configListeners.length, 0);
  }
});

test('run passes cwd and args through and decodes UTF-8 output', { skip: notOnWindows }, async (t) => {
  const { dir, m } = project('run');
  const { state } = setup(t, { file: m });
  await state.commands['winrun.runActiveFile']();
  await waitFor(() => finished(state));
  const out = text(state);
  assert.ok(out.includes(`cwd=${dir}\n`), out);
  assert.ok(out.includes('<matlab>\n<-->\n<-batch>\n'), out);
  assert.ok(out.includes("<rehash; run('demo.m');>"), out);
  assert.ok(out.includes('Grüße\n'), 'multi-byte output split across writes: ' + out);
  assert.ok(!out.includes('�'));
  assert.deepStrictEqual(state.errors, []);
});

test('a non-zero exit is reported once, with the code', { skip: notOnWindows }, async (t) => {
  const { dir, m } = project('fail');
  fs.writeFileSync(path.join(dir, '.fail'), '');
  const { state } = setup(t, { file: m });
  await state.commands['winrun.runActiveFile']();
  await waitFor(() => finished(state));
  assert.ok(text(state).includes('exited 3 after'), text(state));
  assert.strictEqual(state.errors.length, 1);
  assert.match(state.errors[0], /matlab exited 3/);
});

// Regression: a spawn failure fired 'error' and then 'close', so the
// user got two error popups, the second saying "exited -2".
test('a launch failure is reported once', { skip: notOnWindows }, async (t) => {
  const gone = path.join(tmp, 'deleted-dir', 'x.m');   // dir never created
  const { state } = setup(t, { file: gone });
  await state.commands['winrun.runActiveFile']();
  await waitFor(() => state.errors.length > 0);
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
  assert.ok(text(state).includes('failed to launch'), text(state));
});

// Regression: a second Ctrl+Alt+R while MATLAB was still running
// started a second MATLAB.
test('a second run of a file that is still running asks first', { skip: notOnWindows }, async (t) => {
  const { dir, m } = project('busy');
  fs.writeFileSync(path.join(dir, '.sleep'), '1');
  const { state } = setup(t, { file: m });
  await state.commands['winrun.runActiveFile']();
  await state.commands['winrun.runActiveFile']();      // dismissed
  const starts = () => (text(state).match(/^\$ cd /gm) || []).length;
  assert.strictEqual(starts(), 1);
  assert.strictEqual(state.warnings.length, 1);
  assert.match(state.warnings[0], /still running/);
  await waitFor(() => finished(state));
  // After it finishes, a new run starts without asking.
  await state.commands['winrun.runActiveFile']();
  assert.strictEqual(starts(), 2);
  assert.strictEqual(state.warnings.length, 1);
  await waitFor(() => (text(state).match(/exit 0 after/g) || []).length === 2);
});

test('after "Run again", the guard holds until the last run ends', { skip: notOnWindows }, async (t) => {
  const { dir, m } = project('overlap');
  const sleep = path.join(dir, '.sleep');
  const { state } = setup(t, { file: m });
  const starts = () => (text(state).match(/^\$ cd /gm) || []).length;
  const done = () => (text(state).match(/exit 0 after/g) || []).length;
  fs.writeFileSync(sleep, '0.2');
  await state.commands['winrun.runActiveFile']();
  await waitFor(() => text(state).includes('cwd='));  // first run read .sleep
  fs.writeFileSync(sleep, '2');
  state.warningAnswer = 'Run again';
  await state.commands['winrun.runActiveFile']();
  assert.strictEqual(starts(), 2);
  await waitFor(() => done() === 1);             // the short one ended
  state.warningAnswer = undefined;
  await state.commands['winrun.runActiveFile']();
  assert.strictEqual(state.warnings.length, 2, 'second run still going: must ask');
  assert.strictEqual(starts(), 2);
  await waitFor(() => done() === 2);
});

// Regression: diagnostics used spawnSync, which froze the extension
// host for as long as `winrun --list` took to glob the Windows drive.
test('diagnostics does not block the extension host', { skip: notOnWindows }, async (t) => {
  const { m } = project('diag');
  const { state } = setup(t, { file: m });
  const t0 = process.hrtime.bigint();
  const p = state.commands['winrun.diagnostics']();
  const blockedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(blockedMs < 200, `handler blocked for ${blockedMs.toFixed(0)} ms`);
  await p;
  await waitFor(() => text(state).includes('FAKE-MATLAB'));
  assert.ok(text(state).includes(`winrun      : ${fakeWinrun}`), text(state));
});

// Regression: installed standalone, the extension looked only for
// tools/winrun near the file, so it never found the script it ships.
test('with winrun.path empty the bundled copy is used', { skip: notOnWindows }, (t) => {
  const { m } = project('standalone');
  const { state } = setup(t, { file: m, config: { path: '' } });
  assert.strictEqual(state.status.visible, true);
  assert.strictEqual(state.status.text, '$(play) winrun: matlab');
  assert.ok(state.status.tooltip.includes(path.join(REPO, 'winrun')), state.status.tooltip);
});

// Before 0.1.6 a tools/winrun in a workspace folder, or in any folder above
// the file, ran in place of the bundled copy, on Run and on Show
// Diagnostics, so a folder you opened could choose the program that ran.
function demoFile(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const m = path.join(dir, 'demo.m');
  fs.writeFileSync(m, 'disp(1)\n');
  return m;
}

async function expectOnlyBundled(t, { file, folders, markers }) {
  const { state } = setup(t, { file, folders, config: { path: '' }, extensionPath: fakeExt });
  assert.strictEqual(state.status.text, '$(play) winrun: matlab');
  assert.ok(state.status.tooltip.includes(fakeBundled), state.status.tooltip);
  await state.commands['winrun.runActiveFile']();
  await waitFor(() => finished(state));
  await state.commands['winrun.diagnostics']();
  const out = text(state);
  assert.ok(out.includes('ran=FAKE-BUNDLED\n'), out);
  assert.ok(out.includes(`winrun      : ${fakeBundled}\n`), out);
  assert.ok(out.includes('FAKE-BUNDLED-LIST'), out);
  assert.ok(!out.includes('PLANTED-RAN'), out);
  for (const mk of markers) assert.ok(!fs.existsSync(mk), `planted script ran: ${mk}`);
  assert.deepStrictEqual(state.errors, []);
}

test('a tools/winrun in a workspace folder is not used', { skip: notOnWindows }, async (t) => {
  const ws = path.join(tmp, 'planted-ws');
  const markers = [plant(ws)];
  const m = demoFile(path.join(tmp, 'outside-ws'));
  await expectOnlyBundled(t, { file: m, folders: [ws], markers });
});

test('a tools/winrun in a folder above the file is not used', { skip: notOnWindows }, async (t) => {
  const top = path.join(tmp, 'planted-above');
  const dir = path.join(top, 'src', 'deep');
  const markers = [plant(top), plant(path.join(top, 'src')), plant(dir)];
  const m = demoFile(dir);
  await expectOnlyBundled(t, { file: m, folders: [], markers });
});

// The same check through Show Diagnostics alone, which also runs on a
// plain Windows host: it names the script before it reports the host.
test('Show Diagnostics names the bundled copy, not a nearby tools/winrun', async (t) => {
  const top = path.join(tmp, 'planted-diag');
  const dir = path.join(top, 'src');
  const markers = [plant(top), plant(dir)];
  const m = demoFile(dir);
  const { state } = setup(t, { file: m, folders: [top], config: { path: '' },
    extensionPath: fakeExt });
  await state.commands['winrun.diagnostics']();
  assert.ok(text(state).includes(`winrun      : ${fakeBundled}\n`), text(state));
  assert.ok(!text(state).includes('PLANTED-RAN'), text(state));
  for (const mk of markers) assert.ok(!fs.existsSync(mk), `planted script ran: ${mk}`);
});

// A relative winrun.path was checked from the extension host's folder but
// spawned from the file's folder, so a copy inside the workspace could run,
// and Run and Show Diagnostics could run different files.
test('a relative winrun.path is refused, so no copy in the workspace runs',
  { skip: notOnWindows }, async (t) => {
    const rel = path.join('rel', 'winrun');
    const hostDir = path.join(tmp, 'relpath-host');
    const hostCopy = path.join(hostDir, rel);
    fs.mkdirSync(path.dirname(hostCopy), { recursive: true });
    fs.copyFileSync(fakeWinrun, hostCopy);
    fs.chmodSync(hostCopy, 0o755);
    const fileDir = path.join(tmp, 'relpath-ws', 'src');
    const planted = path.join(fileDir, rel);
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.writeFileSync(planted, '#!/usr/bin/env bash\n: > "$PWD/planted.ran"\necho PLANTED-RAN\n',
      { mode: 0o755 });
    const m = demoFile(fileDir);
    const here = process.cwd();
    process.chdir(hostDir);
    t.after(() => process.chdir(here));
    const { state } = setup(t, { file: m, config: { path: rel }, extensionPath: fakeExt });
    assert.strictEqual(state.status.text, '$(warning) winrun: not found');
    await state.commands['winrun.runActiveFile']();
    await state.commands['winrun.diagnostics']();
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!fs.existsSync(path.join(fileDir, 'planted.ran')), 'the copy in the workspace ran');
    assert.ok(!text(state).includes('PLANTED-RAN'), text(state));
    assert.ok(!text(state).includes('$ cd '), 'a run was started: ' + text(state));
    assert.ok(text(state).includes('winrun      : NOT FOUND\n'), text(state));
    assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
    assert.match(state.errors[0], /could not find winrun\. Check "winrun\.path"/);
  });

test('changing winrun.path refreshes the status bar', { skip: notOnWindows }, (t) => {
  const { m } = project('cfg');
  const { state } = setup(t, { file: m, extensionPath: path.join(tmp, 'no-ext') });
  assert.strictEqual(state.status.text, '$(play) winrun: matlab');
  state.config.path = path.join(tmp, 'missing-winrun');
  for (const f of state.configListeners) {
    f({ affectsConfiguration: (s) => s === 'winrun' || s.startsWith('winrun.') });
  }
  assert.strictEqual(state.status.text, '$(warning) winrun: not found');
});

// Regression: the result of save() was ignored, so when the save failed
// or was cancelled the old copy on disk was run anyway.
test('a dirty file that fails to save is not run', { skip: notOnWindows }, async (t) => {
  const { m } = project('unsaved');
  const { state } = setup(t, { file: m });
  let saves = 0;
  Object.assign(state.activeTextEditor.document, {
    isDirty: true, save: () => { saves++; return Promise.resolve(false); },
  });
  await state.commands['winrun.runActiveFile']();
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(saves, 1);
  assert.ok(!text(state).includes('$ cd '), 'a run was started: ' + text(state));
  assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
  assert.match(state.errors[0], /not saved/);
});

test('a dirty file that saves is run', { skip: notOnWindows }, async (t) => {
  const { m } = project('saved');
  const { state } = setup(t, { file: m });
  Object.assign(state.activeTextEditor.document, {
    isDirty: true, save: () => Promise.resolve(true),
  });
  await state.commands['winrun.runActiveFile']();
  await waitFor(() => finished(state));
  assert.deepStrictEqual(state.errors, []);
});

test('an untitled buffer is not run', { skip: notOnWindows }, async (t) => {
  const { state } = setup(t);
  state.activeTextEditor = {
    document: { uri: { scheme: 'untitled', fsPath: 'Untitled-1' }, isDirty: true,
      save: () => Promise.resolve(false) },
  };
  await state.commands['winrun.runActiveFile']();
  assert.ok(!text(state).includes('$ cd '), text(state));
  assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
});

test('with no winrun anywhere, a run reports it once and starts nothing', { skip: notOnWindows }, async (t) => {
  const { m } = project('nowinrun');
  const { state } = setup(t, { file: m, config: { path: '' },
    extensionPath: path.join(tmp, 'no-ext') });
  assert.strictEqual(state.status.text, '$(warning) winrun: not found');
  await state.commands['winrun.runActiveFile']();
  assert.ok(!text(state).includes('$ cd '), text(state));
  assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
  assert.match(state.errors[0], /could not find winrun/);
});

test('activation does no work for files it cannot run', (t) => {
  const p = path.join(tmp, 'x.py');
  const { state } = setup(t, { file: p });
  assert.strictEqual(state.status.visible, false);
});

// File names with a double quote, a newline, a single quote or a leading -,
// through the fake winrun. The files are made inside each test: Windows
// does not allow " or a newline in a file name.
test('a MATLAB file whose name MATLAB cannot take is refused, and nothing starts',
  { skip: notOnWindows }, async (t) => {
    let i = 0;
    for (const name of ['a"b.m', 'a\nb.m', "it's.m", '-dash.m']) {
      await t.test(JSON.stringify(name), async (st) => {
        const dir = path.join(tmp, 'names-m', String(i++));
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, name);
        fs.writeFileSync(f, 'disp(1)\n');
        const { state } = setup(st, { file: f });
        await state.commands['winrun.runActiveFile']();
        await new Promise((r) => setTimeout(r, 300));
        assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
        assert.match(state.errors[0], /^winrun: .* was not run\. MATLAB runs a script by its name/);
        assert.ok(state.errors[0].includes(JSON.stringify(name)), state.errors[0]);
        assert.strictEqual(text(state), '', 'nothing was started');
      });
    }
  });

// Run Active File In... (pick tool): the picked tool overrides the guess
// from the extension, and the same name rules apply.
test('Run In... matlab on a .wl file is refused, and nothing starts', { skip: notOnWindows },
  async (t) => {
    const dir = path.join(tmp, 'pick-matlab');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'demo.wl');
    fs.writeFileSync(f, 'Print[1]\n');
    const { state } = setup(t, { file: f });
    state.quickPickAnswer = 'matlab';
    await state.commands['winrun.runActiveFileIn']();
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
    assert.match(state.errors[0], /^winrun: "demo\.wl" was not run\. MATLAB runs a script by its name/);
    assert.strictEqual(text(state), '', 'nothing was started');
  });

test('Run In... wolframscript on a .m file passes ./NAME', { skip: notOnWindows },
  async (t) => {
    const { dir, m } = project('pick-wolfram');
    const { state } = setup(t, { file: m });
    state.quickPickAnswer = 'wolframscript';
    await state.commands['winrun.runActiveFileIn']();
    await waitFor(() => finished(state));
    assert.ok(text(state).includes(`cwd=${dir}\n<wolframscript>\n<-file>\n<./demo.m>\n`),
      text(state));
    assert.deepStrictEqual(state.errors, []);
  });

test('Run In... with the pick dismissed does nothing', { skip: notOnWindows }, async (t) => {
  const { m } = project('pick-none');
  const { state } = setup(t, { file: m });
  state.quickPickAnswer = undefined;
  await state.commands['winrun.runActiveFileIn']();
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(text(state), '');
  assert.deepStrictEqual(state.errors, []);
});

test('the status bar warns about a file name a run would refuse', { skip: notOnWindows },
  async (t) => {
    let i = 0;
    for (const name of ["it's.m", 'DEMO.M']) {
      await t.test(name, (st) => {
        const dir = path.join(tmp, 'names-status', String(i++));
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, name);
        fs.writeFileSync(f, 'disp(1)\n');
        const { state, ext } = setup(st, { file: f });
        assert.strictEqual(state.status.visible, true);
        assert.strictEqual(state.status.text, '$(warning) winrun: rename to run');
        assert.strictEqual(state.status.tooltip, ext.nameProblem('matlab', f));
      });
    }
    await t.test('a name MATLAB takes still shows the tool', (st) => {
      const { state } = setup(st, { file: project('names-status-ok').m });
      assert.strictEqual(state.status.text, '$(play) winrun: matlab');
    });
  });

test('wolframscript gets ./NAME for names with quotes, a newline or a leading -',
  { skip: notOnWindows }, async (t) => {
    let i = 0;
    for (const name of ['a"b.wl', 'a\nb.wl', "it's.wl", '-dash.wl']) {
      await t.test(JSON.stringify(name), async (st) => {
        const dir = path.join(tmp, 'names-wl', String(i++));
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, name);
        fs.writeFileSync(f, 'Print[1]\n');
        const { state } = setup(st, { file: f });
        await state.commands['winrun.runActiveFile']();
        await waitFor(() => finished(state));
        const out = text(state);
        assert.ok(out.includes(`cwd=${dir}\n<wolframscript>\n<-file>\n<./${name}>\n`), out);
        assert.deepStrictEqual(state.errors, []);
      });
    }
  });

// A run's stdin was an open pipe that nothing wrote to or closed, so a
// script that read input (MATLAB's input or keyboard, Wolfram's Input[])
// waited for ever, with the program still loaded. Now the child starts
// with stdin closed and such a read gets end of input at once. This fake
// winrun reads stdin with a 4 s timeout: read returns 1 at end of input
// and more than 128 when the timeout ends a read that was still waiting,
// but bash 3.2 (macOS) returns 1 for a timeout too. So a run also reports
// whether its stdin is a character device: /dev/null is, a pipe is not.
const readsInput = path.join(tmp, 'bin', 'reads-input');
fs.writeFileSync(readsInput, `#!/usr/bin/env bash
if [ "$1" = --list ]; then read -t 4 x; echo "list-read-rc=$?"; exit 0; fi
if [ -c /dev/stdin ]; then echo "stdin-chardev=yes"; else echo "stdin-chardev=no"; fi
read -t 4 x
echo "read-rc=$?"
`, { mode: 0o755 });

// Records each cp.spawn call extension.js makes, and still makes it.
function recordSpawns(t) {
  const calls = [];
  const real = cp.spawn;
  cp.spawn = function (file, args, opts) {
    calls.push({ file, args, opts });
    return real.apply(this, arguments);
  };
  t.after(() => { cp.spawn = real; });
  return calls;
}

// The same spawn starts winrun directly and, when it has lost its execute
// bit, through bash.
const noExecReadsInput = path.join(tmp, 'bin', 'reads-input-noexec');
fs.copyFileSync(readsInput, noExecReadsInput);
fs.chmodSync(noExecReadsInput, 0o644);
const stdinCases = [
  ['winrun started directly', readsInput, readsInput],
  ['winrun without the execute bit, started through bash', noExecReadsInput, 'bash'],
];

test('a run is spawned with stdin ignored', { skip: notOnWindows }, async (t) => {
  let i = 0;
  for (const [label, winrun, file] of stdinCases) {
    await t.test(label, async (st) => {
      const spawns = recordSpawns(st);
      const { dir, m } = project(`stdin-opts-${i++}`);
      const { state } = setup(st, { file: m, config: { path: winrun } });
      await state.commands['winrun.runActiveFile']();
      assert.strictEqual(spawns.length, 1, JSON.stringify(spawns));
      assert.strictEqual(spawns[0].file, file);
      assert.deepStrictEqual(spawns[0].opts, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      await waitFor(() => finished(state), 8000);
    });
  }
});

test('a script that reads input gets end of input at once', { skip: notOnWindows },
  async (t) => {
    let i = 0;
    for (const [label, winrun] of stdinCases) {
      await t.test(label, async (st) => {
        const { m } = project(`stdin-read-${i++}`);
        const { state } = setup(st, { file: m, config: { path: winrun } });
        const t0 = Date.now();
        await state.commands['winrun.runActiveFile']();
        await waitFor(() => finished(state), 8000);
        const ms = Date.now() - t0;
        assert.ok(text(state).includes('stdin-chardev=yes\n'), `after ${ms} ms: ${text(state)}`);
        assert.ok(text(state).includes('read-rc=1\n'), `after ${ms} ms: ${text(state)}`);
        assert.ok(ms < 3000, `the run took ${ms} ms`);
        assert.deepStrictEqual(state.errors, []);
      });
    }
  });

// execFile takes no stdio option, so the extension closes the pipe itself.
test('Show Diagnostics starts winrun --list with stdin closed', { skip: notOnWindows },
  async (t) => {
    const { m } = project('stdin-list');
    const { state } = setup(t, { file: m, config: { path: readsInput } });
    const t0 = Date.now();
    await state.commands['winrun.diagnostics']();
    const ms = Date.now() - t0;
    assert.ok(text(state).includes('list-read-rc=1\n'), text(state));
    assert.ok(ms < 3000, `winrun --list took ${ms} ms`);
  });

// VS Code turns [label](target) in a notification into a link, and a
// command: link runs that command when it is clicked. So [ and ] in a file
// name are shown full-width in every message that names a file. The output
// channel makes no links and shows the real name.
const LINK = '[Rename it](command:workbench.action.terminal.sendSequence?%7B...%7D)';
test('a file name in a message cannot form a link', { skip: notOnWindows }, async (t) => {
  const noLink = (msg) => {
    assert.ok(!msg.includes(']('), msg);
    assert.ok(msg.includes('\uFF3BRename it\uFF3D(command:'), msg);
  };
  let i = 0;
  const fileIn = (ext) => {
    const dir = path.join(tmp, 'link-names', String(i++));
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, LINK + ext);
    fs.writeFileSync(f, '');
    return { dir, f };
  };

  await t.test('a .m file MATLAB cannot take', async (st) => {
    const { f } = fileIn('.m');
    const { state } = setup(st, { file: f });
    await state.commands['winrun.runActiveFile']();
    assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
    noLink(state.errors[0]);
    assert.strictEqual(text(state), '', 'nothing was started');
  });

  await t.test('a file of a type winrun does not know', async (st) => {
    const { f } = fileIn('.txt');
    const { state } = setup(st, { file: f });
    await state.commands['winrun.runActiveFile']();
    assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
    noLink(state.errors[0]);
  });

  await t.test('a file that was not saved', async (st) => {
    const { f } = fileIn('.wl');
    const { state } = setup(st, { file: f });
    Object.assign(state.activeTextEditor.document,
      { isDirty: true, save: () => Promise.resolve(false) });
    await state.commands['winrun.runActiveFile']();
    assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
    noLink(state.errors[0]);
  });

  await t.test('a file that is still running', async (st) => {
    const { dir, f } = fileIn('.wl');
    fs.writeFileSync(path.join(dir, '.sleep'), '1');
    const { state } = setup(st, { file: f });
    await state.commands['winrun.runActiveFile']();
    await state.commands['winrun.runActiveFile']();      // dismissed
    assert.strictEqual(state.warnings.length, 1, JSON.stringify(state.warnings));
    noLink(state.warnings[0]);
    await waitFor(() => finished(state));
    assert.ok(text(state).includes(`<./${LINK}.wl>\n`), text(state));
    assert.deepStrictEqual(state.errors, []);
  });

  // The message of a launch failure names the winrun script.
  await t.test('a launch failure', async (st) => {
    const dir = path.join(tmp, 'link-winrun', LINK);
    fs.mkdirSync(dir, { recursive: true });
    const winrun = path.join(dir, 'winrun');
    fs.copyFileSync(fakeWinrun, winrun);
    fs.chmodSync(winrun, 0o755);
    const gone = path.join(tmp, 'link-deleted-dir', 'x.m');   // dir never created
    const { state } = setup(st, { file: gone, config: { path: winrun } });
    await state.commands['winrun.runActiveFile']();
    await waitFor(() => state.errors.length > 0);
    assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
    noLink(state.errors[0]);
    assert.ok(text(state).includes(`failed to launch: spawn ${winrun} ENOENT`), text(state));
  });
});

// A plain Windows window (no WSL) has no bash for the winrun script. Before
// 0.1.6 a run there failed with a bare "spawn ...\winrun ENOENT". Elsewhere
// these tests pretend to be Windows; on a Windows host they run as they are.
function asWindows(t) {
  if (process.platform === 'win32') return;
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', real));
}

test('in a plain Windows window the status bar says winrun needs WSL', (t) => {
  asWindows(t);
  const { m } = project('win-status');
  const { state } = setup(t, { file: m });
  assert.strictEqual(state.status.visible, true);
  assert.strictEqual(state.status.text, '$(warning) winrun: needs WSL');
  assert.match(state.status.tooltip, /runs from a VS Code window connected to WSL/);
});

test('in a plain Windows window a run explains WSL and starts nothing', async (t) => {
  asWindows(t);
  const { m } = project('win-run');
  const { state } = setup(t, { file: m });
  await state.commands['winrun.runActiveFile']();
  assert.strictEqual(state.errors.length, 1);
  assert.match(state.errors[0], /^winrun: winrun runs from a VS Code window connected to WSL/);
  assert.doesNotMatch(state.errors[0], /ENOENT/);
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(text(state), '', 'nothing was launched');
});

test('in a plain Windows window diagnostics name the problem', async (t) => {
  asWindows(t);
  const { m } = project('win-diag');
  const { state } = setup(t, { file: m });
  await state.commands['winrun.diagnostics']();
  assert.match(text(state), /host {8}: winrun runs from a VS Code window connected to WSL/);
  assert.doesNotMatch(text(state), /--- winrun --list ---/);
});
