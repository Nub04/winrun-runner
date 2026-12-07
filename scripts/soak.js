// Soak check: replays a day of winrun runs through extension.js and checks
// that nothing the extension holds grows from round to round.
//
//   npm run soak                  one run: 200 rounds, then 50 rounds with idle gaps
//   npm run soak -- --repeat 5    five runs, one after another, each in a fresh
//                                 process; prints the medians
//   npm run soak -- --empty       rounds that do no work: the harness's own noise
//   npm run soak -- --rounds N    N rounds of the day instead of 200
//
// It loads extension.js the way the tests do, through the vscode stand-in in
// test/helpers/vscode-mock.js. Every run goes to the stand-in winrun in
// test/helpers/soak-winrun, and the soak refuses to start any other program,
// so nothing here can start the real winrun, MATLAB or Wolfram. Set
// WINRUN_EXT to soak another copy of extension.js. Needs node --expose-gc
// (the npm script passes it), bash and /proc (Linux or WSL). It exits 1 when
// a measure grows.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const ROUNDS = 200;
const IDLE_ROUNDS = 50;
const IDLE_GAP_MS = 200;
// A byte measure grows when its slope over the second half of a run is above
// this. Measured with Node 26 (5 runs each): the harness alone (--empty)
// gives 0 B per round; a normal run gives about +370 B per round of heap,
// which is V8 compiling more of the code as the day goes on (a heap snapshot
// diff shows compiled code only, and with node --jitless the slope is under
// 3 B). A planted leak of each run's argument list gave +1205 B per round.
// A count has no allowance: it grows when any round ends above its value
// after the first round.
const BYTES_PER_ROUND_LIMIT = 1024;

const MEASURES = [
  // [key, label, kind]
  ['heapUsed', 'heap used', 'bytes'],
  ['external', 'external memory', 'bytes'],
  ['arrayBuffers', 'array buffers', 'bytes'],
  ['resources', 'active handles and requests', 'count'],
  ['timers', 'timers and immediates', 'count'],
  ['children', 'child processes alive', 'count'],
  ['childObjects', 'ChildProcess objects reachable', 'count'],
  ['heldActivations', 'activations reachable after deactivate', 'count'],
  ['outputChannels', 'output channels open', 'count'],
  ['statusItems', 'status bar items', 'count'],
  ['listeners', 'listeners registered', 'count'],
  ['commands', 'commands registered', 'count'],
  ['terminals', 'terminals open', 'count'],
  ['tasks', 'tasks started', 'count'],
  ['running', 'entries in the running-runs map', 'count'],
  ['modules', 'extension modules in require.cache', 'count'],
];

// ---------------------------------------------------------------------
// Statistics (tested in test/soak.test.js)
// ---------------------------------------------------------------------

// Least-squares slope of ys against their index.
function slope(ys) {
  const n = ys.length;
  if (n < 2) return 0;
  const mx = (n - 1) / 2;
  let my = 0;
  for (const y of ys) my += y;
  my /= n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (ys[i] - my);
    den += (i - mx) * (i - mx);
  }
  return num / den;
}

function median(xs) {
  const s = Array.from(xs).sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// First, median and last value of one measure over a run, its slope over
// the second half (so warm-up does not count), and whether it grows.
function summarize(values, kind) {
  const ys = Array.from(values);
  const s = slope(ys.slice(Math.floor(ys.length / 2)));
  const max = Math.max(...ys);
  const grows = kind === 'bytes' ? s > BYTES_PER_ROUND_LIMIT : max > ys[0];
  // For a count, the first round (from 1) that ended above the first round.
  const firstAbove = ys.findIndex((y) => y > ys[0]) + 1;
  return { first: ys[0], median: median(ys), last: ys[ys.length - 1], max, slope: s, grows, firstAbove };
}

function verdict(sum, kind) {
  if (!sum.grows) return 'flat';
  if (kind === 'bytes') {
    return `grows by ${Math.round(sum.slope)} B per round (limit ${BYTES_PER_ROUND_LIMIT})`;
  }
  const rose = `rose from ${sum.first} to ${sum.max} (first in round ${sum.firstAbove})`;
  return sum.slope > 0 ? `grows by ${sum.slope.toFixed(3)} per round; ${rose}` : rose;
}

// ---------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));

// Forced GC, with a turn of the event loop after each, so
// FinalizationRegistry callbacks can run.
async function settle() {
  for (let i = 0; i < 4; i++) {
    global.gc();
    await tick();
  }
}

// A FinalizationRegistry callback can run a few turns after the forced GC
// that freed its object (up to 5 seen), so a count kept by one is read
// after up to 16 more. Something still held stays counted through them.
async function settledCount(get) {
  for (let i = 0; i < 16 && get() > 0; i++) {
    global.gc();
    await tick();
  }
  return get();
}

async function until(pred, what, ms = 10000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`soak: timed out waiting for ${what}`);
    await sleep(2);
  }
}

function check(ok, what) {
  if (!ok) throw new Error(`soak: expected ${what}`);
}

// Children of this process, from /proc (zombies included).
function childrenAlive() {
  let n = 0;
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    let stat;
    try { stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8'); } catch (_) { continue; }
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (ppid === process.pid) n++;
  }
  return n;
}

// Reads the size of the `running` map from the closure of a command that
// the current activation registered, through the inspector, so
// extension.js does not have to export it.
function makeProbe() {
  const inspector = require('node:inspector');
  const session = new inspector.Session();
  session.connect();
  const post = (method, params) => new Promise((resolve, reject) =>
    session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));
  const props = (objectId) => post('Runtime.getProperties', { objectId, ownProperties: true });
  async function runningEntries(fn) {
    globalThis.__winrunSoakProbe = fn;
    try {
      const { result } = await post('Runtime.evaluate',
        { expression: 'globalThis.__winrunSoakProbe', objectGroup: 'soak' });
      const { internalProperties = [] } = await props(result.objectId);
      const scopes = internalProperties.find((p) => p.name === '[[Scopes]]');
      const { result: chain } = await props(scopes.value.objectId);
      for (const scope of chain) {
        if (!scope.value || !/^Closure/.test(scope.value.description || '')) continue;
        const { result: vars } = await props(scope.value.objectId);
        const v = vars.find((p) => p.name === 'running');
        if (v && v.value && v.value.objectId) {
          const { result: size } = await post('Runtime.callFunctionOn', {
            objectId: v.value.objectId, returnByValue: true,
            functionDeclaration: 'function () { return this.size; }',
          });
          return size.value;
        }
      }
      throw new Error('soak: no `running` map in the command\'s closure');
    } finally {
      delete globalThis.__winrunSoakProbe;
      await post('Runtime.releaseObjectGroup', { objectGroup: 'soak' });
    }
  }
  return { runningEntries, close: () => session.disconnect() };
}

function makeHarness({ extPath, tmp }) {
  const cp = require('node:child_process');
  const { makeVscode, editorFor, loadExtension } = require('../test/helpers/vscode-mock.js');

  // The stand-in winrun, as winrun.path and as the copy bundled with a fake
  // extension folder (used when winrun.path is empty).
  const standIn = path.join(REPO, 'test', 'helpers', 'soak-winrun');
  const extDir = path.join(tmp, 'ext');
  const bundled = path.join(extDir, 'winrun');
  fs.mkdirSync(extDir);
  fs.copyFileSync(standIn, bundled);
  fs.chmodSync(bundled, 0o755);
  const allowed = new Set([standIn, bundled]);

  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  const file = (name) => {
    const p = path.join(work, name);
    fs.writeFileSync(p, name.endsWith('.m') ? 'disp(1)\n' : 'Print[1]\n');
    return p;
  };
  const f = {
    okM: file('ok.m'), okWl: file('ok.wl'), failM: file('fail.m'), failWl: file('fail.wl'),
    bigM: file('big.m'), bigWl: file('big.wl'), slowM: file('slow.m'), slowWl: file('slow.wl'),
    badName: file('bad name.m'), txt: file('notes.txt'),
    gone: path.join(tmp, 'gone', 'ok.m'),   // its folder is never made
  };
  const missingWinrun = path.join(tmp, 'missing-winrun');

  // Every child the extension starts: refused unless it is the stand-in,
  // counted, and tracked until it closes.
  const live = new Set();
  const tally = { runCommands: 0, children: 0 };
  const counts = { childObjects: 0, activations: 0 };
  const objects = new FinalizationRegistry((kind) => { counts[kind]--; });
  function guard(file, args) {
    const prog = file === 'bash' ? args && args[0] : file;
    if (!allowed.has(prog)) throw new Error(`soak: refused to start ${file}`);
  }
  function track(child) {
    tally.children++;
    counts.childObjects++;
    objects.register(child, 'childObjects');
    live.add(child);
    child.once('close', () => live.delete(child));
    return child;
  }
  const realSpawn = cp.spawn;
  const realExecFile = cp.execFile;
  cp.spawn = function (file, args, ...rest) {
    guard(file, args);
    return track(realSpawn.call(this, file, args, ...rest));
  };
  cp.execFile = function (file, args, ...rest) {
    guard(file, args);
    return track(realExecFile.call(this, file, args, ...rest));
  };
  process.on('exit', () => { for (const c of live) c.kill('SIGKILL'); });

  const { vscode, state } = makeVscode({ config: { path: standIn }, keepOutput: false });
  // VS Code has these; the stand-in counts them so a terminal or task the
  // extension opened would show.
  const opened = { terminals: 0, tasks: 0 };
  vscode.window.createTerminal = () => {
    opened.terminals++;
    return { show() {}, sendText() {}, dispose() { opened.terminals--; } };
  };
  vscode.tasks = { executeTask: async () => { opened.tasks++; } };
  // One output channel per activation: while it is reachable, so is the
  // activation that made it.
  const createOutputChannel = vscode.window.createOutputChannel;
  vscode.window.createOutputChannel = (...a) => {
    const ch = createOutputChannel(...a);
    counts.activations++;
    objects.register(ch, 'activations');
    return ch;
  };

  let ext = null;
  let ctx = null;
  const h = {
    state, f, live, tally, counts, opened, standIn, missingWinrun,
    // One spawn and one execFile of the stand-in, outside the extension, so
    // Node's own child-process code is in use before the heap baseline.
    async warmUp() {
      const child = realSpawn(standIn, ['matlab', '-batch', "run('ok.m');"], { cwd: work });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', () => {});
      child.stderr.on('data', () => {});
      await new Promise((r) => child.once('close', r));
      await new Promise((r) => realExecFile(standIn, ['--list'], { encoding: 'utf8' }, r));
    },
    load() { ext = loadExtension(extPath, vscode); },
    activate() {
      ctx = { subscriptions: [], extensionPath: extDir };
      ext.activate(ctx);
    },
    deactivate() {
      for (const d of ctx.subscriptions) d.dispose();
      ctx = null;
      ext.deactivate();
    },
    editor(fp, { scheme = 'file', dirty = false } = {}) {
      let ed = null;
      if (fp) {
        ed = editorFor(fp);
        ed.document.uri.scheme = scheme;
        if (dirty) {
          ed.document.isDirty = true;
          ed.document.save = () => Promise.resolve(false);
        }
      }
      state.activeTextEditor = ed;
      for (const l of [...state.editorListeners]) l(ed);
    },
    configChanged(section) {
      const e = { affectsConfiguration: (s) => section === s || section.startsWith(s + '.') };
      for (const l of [...state.configListeners]) l(e);
    },
    async command(id) {
      if (id !== 'winrun.diagnostics') tally.runCommands++;
      await state.commands[id]();
    },
    async allEnded() {
      await until(() => live.size === 0, 'every run to end', 15000);
      await tick();
    },
    // Forgets what the stand-in recorded, so it does not pile up.
    clear() {
      state.errors.length = 0;
      state.warnings.length = 0;
      state.outputTail = '';
    },
    modules() {
      const dir = path.dirname(extPath);
      const own = (k) => k === extPath || (k.startsWith(dir + path.sep) &&
        !/[\\/](test|scripts|node_modules)[\\/]/.test(k.slice(dir.length)));
      return Object.keys(require.cache).filter(own).length;
    },
    runCommand() { return state.commands['winrun.runActiveFile']; },
  };
  return h;
}

const PRELUDES = ['rehash;', '', 'format compact; rehash;'];

// Runs the file and waits for the run to end; checks how it ended.
async function runAndWait(h, fp, end) {
  h.editor(fp);
  h.clear();
  const before = h.tally.children;
  await h.command('winrun.runActiveFile');
  check(h.tally.children === before + 1, `a run of ${path.basename(fp)}`);
  await h.allEnded();
  check(end.test(h.state.outputTail), `${end} after ${path.basename(fp)}`);
}

// One round of a working day. r is the round's number.
async function round(h, r, notes) {
  const { state, f } = h;

  // Settings change between runs: the prelude every round, winrun.path
  // between the stand-in and empty (the bundled copy) every other round.
  state.config.matlabPrelude = PRELUDES[r % PRELUDES.length];
  h.configChanged('winrun.matlabPrelude');
  state.config.path = r % 2 ? '' : h.standIn;
  h.configChanged('winrun.path');
  h.configChanged('editor.fontSize');   // not ours: ignored

  await runAndWait(h, f.okM, /exit 0 after/);
  check(state.status.text === '$(play) winrun: matlab', 'the status bar to offer a run');

  // Run Active File In..., picking Wolfram.
  h.editor(f.okWl);
  h.clear();
  state.quickPickAnswer = 'wolframscript';
  await h.command('winrun.runActiveFileIn');
  await h.allEnded();
  check(/exit 0 after/.test(state.outputTail), 'ok.wl to run');

  await runAndWait(h, f.failM, /exited 3 after/);
  check(state.errors.some((e) => /matlab exited 3/.test(e)), 'a failure message');
  await runAndWait(h, f.failWl, /exited 3 after/);

  // A few megabytes of output.
  const bytes = state.outputBytes;
  await runAndWait(h, r % 2 ? f.bigWl : f.bigM, /exit 0 after/);
  check(state.outputBytes - bytes > 3e6, '3 MB of output');

  // A run that is killed, after a second run of the same file was asked for
  // and dismissed (or, every tenth round, accepted).
  h.editor(f.slowM);
  h.clear();
  await h.command('winrun.runActiveFile');
  await until(() => state.outputTail.includes('slow: started'), 'the slow run to start');
  const again = r % 10 === 9;
  state.warningAnswer = again ? 'Run again' : undefined;
  const before = h.tally.children;
  await h.command('winrun.runActiveFile');
  state.warningAnswer = undefined;
  check(state.warnings.length === 1, 'a still-running warning');
  check(h.tally.children === before + (again ? 1 : 0), 'a second run only after Run again');
  const sig = r % 2 ? 'SIGKILL' : 'SIGTERM';
  for (const c of h.live) c.kill(sig);
  await h.allEnded();
  check(state.outputTail.includes(`killed by ${sig} after`), `a run killed by ${sig}`);

  // Cancelled or refused before anything starts.
  h.clear();
  const started = h.tally.children;
  state.quickPickAnswer = undefined;
  h.editor(f.okWl);
  await h.command('winrun.runActiveFileIn');            // pick dismissed
  h.editor(f.okM, { dirty: true });
  await h.command('winrun.runActiveFile');              // save cancelled
  h.editor(f.badName);
  check(state.status.text === '$(warning) winrun: rename to run', 'the rename warning');
  await h.command('winrun.runActiveFile');              // name refused
  h.editor(f.txt);
  check(!state.status.visible, 'no status item for a .txt file');
  h.editor(f.okM, { scheme: 'untitled' });
  h.editor(null);
  await h.command('winrun.runActiveFile');              // no file open
  check(h.tally.children === started, 'nothing started');
  check(state.errors.length === 3, 'three refusals');
  h.clear();

  if (r % 5 === 4) {                                    // winrun.path wrong
    state.config.path = h.missingWinrun;
    h.configChanged('winrun.path');
    h.editor(f.okM);
    check(state.status.text === '$(warning) winrun: not found', 'the not-found status');
    await h.command('winrun.runActiveFile');
    check(h.tally.children === started && state.errors.length === 1, 'no run without winrun');
    state.config.path = h.standIn;
    h.configChanged('winrun.path');
    h.clear();
  }

  if (r % 10 === 4) {                                   // launch failure
    h.editor(f.gone);
    await h.command('winrun.runActiveFile');
    await h.allEnded();
    check(state.errors.some((e) => /ENOENT/.test(e)), 'a launch failure');
    h.clear();
  }

  h.editor(f.okM);
  await h.command('winrun.diagnostics');
  await h.allEnded();
  check(state.outputTail.includes('STAND-IN'), 'the diagnostics list');
  h.clear();

  // Every twentieth round the extension is deactivated while a run is still
  // going; the run ends afterwards.
  if (r % 20 === 19) {
    h.editor(f.slowWl);
    await h.command('winrun.runActiveFile');
    await until(() => state.outputTail.includes('slow: started'), 'the slow run to start');
    h.deactivate();
    await settle();
    notes.heldWhileRunning.push(h.counts.activations);
    for (const c of h.live) c.kill('SIGTERM');
    await h.allEnded();
    h.clear();
  } else {
    h.deactivate();
  }
}

async function sample(h, probe, store, i) {
  await settle();
  const mem = process.memoryUsage();
  const res = process.getActiveResourcesInfo();
  const row = {
    heapUsed: mem.heapUsed,
    external: mem.external,
    arrayBuffers: mem.arrayBuffers,
    resources: res.length,
    timers: res.filter((t) => t === 'Timeout' || t === 'Immediate').length,
    children: childrenAlive(),
    childObjects: await settledCount(() => h.counts.childObjects),
    outputChannels: h.state.live.outputChannels,
    statusItems: h.state.live.statusItems,
    listeners: h.state.live.listeners,
    commands: h.state.live.commands,
    terminals: h.opened.terminals,
    tasks: h.opened.tasks,
    modules: h.modules(),
  };
  // Last: the inspector allocates while it reads.
  row.running = await probe.runningEntries(h.runCommand());
  for (const [k] of MEASURES) if (k in row) store[k][i] = row[k];
}

async function soak({ empty, rounds: dayRounds = ROUNDS }) {
  if (typeof global.gc !== 'function') {
    throw new Error('soak: run with node --expose-gc (npm run soak does)');
  }
  const extPath = path.resolve(process.env.WINRUN_EXT || path.join(REPO, 'extension.js'));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'winrun-soak-')));
  process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
  const h = makeHarness({ extPath, tmp });
  const probe = makeProbe();
  const notes = { heldWhileRunning: [] };

  // Heap the extension holds: after activation, after its first use, and
  // after it is deactivated and an idle gap has passed, over the heap
  // before extension.js was loaded.
  await h.warmUp();
  await settle();
  const base = process.memoryUsage().heapUsed;
  h.load();
  h.activate();
  await settle();
  const held = { afterActivation: process.memoryUsage().heapUsed - base };
  await runAndWait(h, h.f.okM, /exit 0 after/);
  await h.command('winrun.diagnostics');
  await h.allEnded();
  h.clear();
  await settle();
  held.afterFirstUse = process.memoryUsage().heapUsed - base;
  h.deactivate();
  await sleep(1000);
  await settle();
  held.afterClose = process.memoryUsage().heapUsed - base;
  held.activations = await settledCount(() => h.counts.activations);
  h.activate();

  const variants = { day: dayRounds, idle: IDLE_ROUNDS };
  const results = {};
  const t0 = Date.now();
  for (const [name, rounds] of Object.entries(variants)) {
    const store = {};
    for (const [k] of MEASURES) store[k] = new Float64Array(rounds);
    for (let i = 0; i < rounds; i++) {
      if (empty) {
        await settle();
        store.heldActivations[i] = 0;
      } else {
        await round(h, i, notes);
        await settle();
        store.heldActivations[i] = await settledCount(() => h.counts.activations);
        h.activate();
      }
      if (name === 'idle') await sleep(IDLE_GAP_MS);
      await sample(h, probe, store, i);
    }
    results[name] = {};
    for (const [k, , kind] of MEASURES) results[name][k] = summarize(store[k], kind);
  }
  probe.close();
  return {
    node: process.version, platform: `${process.platform} ${process.arch}`,
    ext: path.relative(REPO, extPath) || extPath, empty: Boolean(empty), rounds: dayRounds,
    seconds: (Date.now() - t0) / 1000, tally: h.tally, held, notes, results,
  };
}

// ---------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------

const kb = (b) => `${(b / 1024).toFixed(1)} KB`;
const fmt = (v, kind) => (kind === 'bytes' ? kb(v) : String(Math.round(v * 10) / 10));
const fmtSlope = (s, kind) => (kind === 'bytes' ? `${s >= 0 ? '+' : ''}${s.toFixed(0)} B`
  : `${s >= 0 ? '+' : ''}${s.toFixed(3)}`);

function table(results, verdictOf) {
  const lines = [];
  const pad = (s, n) => String(s).padStart(n);
  lines.push(`  ${'measure'.padEnd(40)}${pad('first', 11)}${pad('median', 11)}` +
    `${pad('last', 11)}${pad('slope/round', 13)}  verdict`);
  for (const [k, label, kind] of MEASURES) {
    const s = results[k];
    lines.push(`  ${label.padEnd(40)}${pad(fmt(s.first, kind), 11)}` +
      `${pad(fmt(s.median, kind), 11)}${pad(fmt(s.last, kind), 11)}` +
      `${pad(fmtSlope(s.slope, kind), 13)}  ${verdictOf(k, kind)}`);
  }
  return lines.join('\n');
}

function header(r, runs) {
  const h = r.held;
  return [
    `winrun-runner soak${r.empty ? ' (empty rounds)' : ''}: ${r.rounds} rounds, then ` +
      `${IDLE_ROUNDS} rounds with ${IDLE_GAP_MS} ms idle gaps${runs ? `; median of ${runs} runs` : ''}`,
    `${r.node} on ${r.platform}; ${r.ext} through test/helpers/vscode-mock.js, ` +
      'runs to test/helpers/soak-winrun',
    `per run: ${r.tally.runCommands} run commands, ${r.tally.children} child processes, ` +
      `${r.seconds.toFixed(0)} s`,
    `heap held over the heap before loading: after activation ${kb(h.afterActivation)}, ` +
      `after first use ${kb(h.afterFirstUse)}, after deactivate and idle ${kb(h.afterClose)} ` +
      `(activations still reachable: ${h.activations})`,
    r.notes.heldWhileRunning.length
      ? 'deactivated with a run still going: activations reachable while the run went on: ' +
        `${[...new Set(r.notes.heldWhileRunning)].join(', ')}` : '',
    `a byte measure grows above ${BYTES_PER_ROUND_LIMIT} B per round (least squares over ` +
      'the second half); a count grows if any round ends above its first round',
  ].filter(Boolean).join('\n');
}

function printOne(r) {
  const out = [header(r)];
  for (const name of ['day', 'idle']) {
    out.push('', name === 'day' ? `day (${r.rounds} rounds)` : `idle gaps (${IDLE_ROUNDS} rounds)`);
    out.push(table(r.results[name], (k, kind) => verdict(r.results[name][k], kind)));
  }
  console.log(out.join('\n'));
}

// Medians over several runs, and in how many runs each measure grew.
function printMedians(runs) {
  const mid = (get) => median(runs.map(get));
  const r0 = runs[0];
  const merged = {
    ...r0,
    seconds: mid((r) => r.seconds),
    held: {
      afterActivation: mid((r) => r.held.afterActivation),
      afterFirstUse: mid((r) => r.held.afterFirstUse),
      afterClose: mid((r) => r.held.afterClose),
      activations: Math.max(...runs.map((r) => r.held.activations)),
    },
    notes: { heldWhileRunning: runs.flatMap((r) => r.notes.heldWhileRunning) },
  };
  const out = [header(merged, runs.length)];
  for (const name of ['day', 'idle']) {
    const res = {};
    for (const [k] of MEASURES) {
      res[k] = {};
      for (const f of ['first', 'median', 'last', 'slope']) {
        res[k][f] = mid((r) => r.results[name][k][f]);
      }
    }
    out.push('', name === 'day' ? `day (${r0.rounds} rounds)` : `idle gaps (${IDLE_ROUNDS} rounds)`);
    out.push(table(res, (k, kind) => {
      const n = runs.filter((r) => r.results[name][k].grows).length;
      const said = n ? `grows in ${n} of ${runs.length} runs` : `flat in ${runs.length} of ${runs.length} runs`;
      if (kind !== 'bytes') return said;
      const slopes = runs.map((r) => r.results[name][k].slope);
      return `${said} (slopes ${fmtSlope(Math.min(...slopes), kind)} to ${fmtSlope(Math.max(...slopes), kind)})`;
    }));
  }
  console.log(out.join('\n'));
}

const anyGrows = (r) => Object.values(r.results)
  .some((res) => Object.values(res).some((s) => s.grows));

async function main(argv) {
  const empty = argv.includes('--empty');
  const ri = argv.indexOf('--rounds');
  const rounds = ri >= 0 ? Number(argv[ri + 1]) : ROUNDS;
  if (!(rounds >= 4)) throw new Error('soak: --rounds needs a number of at least 4');
  const at = argv.indexOf('--repeat');
  if (at >= 0) {
    const n = Number(argv[at + 1]);
    if (!(n >= 1)) throw new Error('soak: --repeat needs a number');
    const { spawnSync } = require('node:child_process');
    const runs = [];
    for (let i = 0; i < n; i++) {
      process.stderr.write(`soak: run ${i + 1} of ${n}\n`);
      const one = spawnSync(process.execPath,
        ['--expose-gc', __filename, '--json', '--rounds', String(rounds),
          ...(empty ? ['--empty'] : [])],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      // 1 means a measure grew: the run still printed its numbers.
      if (one.status !== 0 && one.status !== 1) {
        throw new Error(`soak: run ${i + 1} failed (${one.error || `exit ${one.status}`})`);
      }
      runs.push(JSON.parse(one.stdout));
    }
    printMedians(runs);
    return runs.some(anyGrows) ? 1 : 0;
  }
  const r = await soak({ empty, rounds });
  if (argv.includes('--json')) console.log(JSON.stringify(r));
  else printOne(r);
  return anyGrows(r) ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 2;
  });
}

module.exports = { slope, median, summarize, verdict, BYTES_PER_ROUND_LIMIT };
