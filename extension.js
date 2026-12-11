// winrun-runner -- run the active .m / .wl file in the Windows MATLAB or
// Wolfram install, from a WSL-remote VS Code window.
//
// SCOPE, STATED HONESTLY
// ----------------------
// This does NOT replace the MathWorks language server, and it cannot.
// That extension needs a live connection to a MATLAB that shares its
// filesystem: it waits for a handshake file in Linux /tmp, and a Windows
// MATLAB resolves that path against the current drive and writes to
// C:\tmp instead. No extension can bridge that -- only a Linux MATLAB
// installed inside WSL can. Keep the MathWorks extension installed for
// syntax highlighting and snippets, with
// "MATLAB.matlabConnectionTiming": "never" so it stops trying.
//
// What this adds over tasks.json is running whatever file is open,
// rather than a fixed list, with its output in a dedicated channel.
//
// All path translation is delegated to the winrun script so there is one
// implementation of it rather than two that can drift.
'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------
// Pure logic, kept free of `vscode` so it can be exercised outside the
// IDE. See test/logic.test.js.
// ---------------------------------------------------------------------

// .wl is unambiguous. .m is NOT -- it is both a MATLAB script and a
// Mathematica package -- and guessing wrong runs a file in the wrong
// interpreter, which can fail confusingly rather than loudly. .m is
// taken to mean MATLAB, and `Run Active File In...` exists for when
// that is wrong.
function pickTool(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.wl') return 'wolframscript';
  if (ext === '.m') return 'matlab';
  return null;
}

// MATLAB runs a script by its name. Its run() function (checked in R2026b)
// puts that name, unescaped, inside a quoted string in a statement it
// evaluates, and then evaluates the name itself as a statement. Quoting
// the name in our -batch expression cannot protect that: a file name with
// a ' in it could end up as code. So only a file named NAME.m, where NAME
// is a letter followed by letters, digits and underscores, is passed on.
// The same rule keeps out a double quote, which would reach the Windows
// command line as it is, and a newline, which would split the -batch
// statement. A lowercase .m is required because run('NAME.m') names that
// file exactly: for a file called notes it would run notes.m, and for x.M
// it would name x.m, which a Linux folder can hold as a separate file.
const MATLAB_FILE = /^[A-Za-z][A-Za-z0-9_]*\.m$/;

// Why the file cannot be run safely in `tool`, or null when it can.
function nameProblem(tool, filePath) {
  if (tool !== 'matlab') return null;
  const base = path.basename(filePath);
  if (MATLAB_FILE.test(base)) return null;
  return `winrun: ${JSON.stringify(base)} was not run. MATLAB runs a script by its name, ` +
    'so the file must be named like name.m, with a lowercase .m, where the name ' +
    'starts with a letter and holds only letters, digits and underscores. ' +
    'Rename the file to run it.';
}

function buildInvocation(tool, filePath, opts) {
  const o = opts || {};
  const base = path.basename(filePath);
  const cwd = path.dirname(filePath);
  if (tool === 'matlab') {
    const problem = nameProblem(tool, filePath);
    if (problem) throw new Error(problem);
    // run() takes the file, so it is re-read each time; the prelude is
    // still there because MATLAB's path cache can go stale on a UNC
    // path (Windows cannot watch \\wsl.localhost for changes).
    // MATLAB needs a ; or , between two statements on one line, so a
    // prelude that ends in neither gets a ;. Joined with a space alone,
    // `format long` gave `format long run('NAME.m');`.
    const prelude = (o.matlabPrelude || '').trim();
    const sep = !prelude ? '' : /[;,]$/.test(prelude) ? ' ' : '; ';
    const stem = base.replace(/\.m$/, '');
    const expr = `${prelude}${sep}run('${stem}.m');`;
    // winrun translates an argument that names an existing file, or a new
    // file in an existing folder, so a file or folder named like (part of)
    // the expression would turn it into a \\wsl.localhost\... path. After
    // -- winrun translates nothing, and it drops the -- itself.
    return { cwd, args: ['matlab', '--', '-batch', expr] };
  }
  if (tool === 'wolframscript') {
    // ./NAME is an existing path in the working folder, so winrun turns it
    // into one whole \\wsl.localhost\... path. winrun leaves an argument
    // that starts with - alone, so a bare name like -x.wl would reach
    // wolframscript untranslated, where it could be read as an option.
    return { cwd, args: ['wolframscript', '-file', `./${base}`] };
  }
  throw new Error(`winrun: no runner for tool ${JSON.stringify(tool)}`);
}

// Text from a file name, made safe to show in a notification. VS Code turns
// [label](target) in a notification into a link, and a command: link runs
// that command when it is clicked, so a file named like one would give a
// working link. [ and ] become the full-width U+FF3B and U+FF3D, which
// look alike and form no link. The output channel shows the real name.
function noLinks(text) {
  return String(text).replace(/\[/g, '\uFF3B').replace(/\]/g, '\uFF3D');
}

// existsSync is also true for a folder, which cannot be run.
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}

// The winrun to run: winrun.path when it is set, else the copy bundled
// with the extension. Nothing in the workspace or near the file is used,
// so a folder you open cannot choose the program that runs; winrun.path
// is machine-scoped in package.json, so a workspace cannot set it either.
// A winrun.path that is not a file gives null rather than the bundled
// copy, so a wrong path is reported instead of quietly replaced. So does
// a relative one: it would be checked from the extension host's folder
// but started from the file's folder, which could be a different file.
function findWinrun(configured, bundled) {
  if (configured) {
    return path.isAbsolute(configured) && isFile(configured) ? configured : null;
  }
  return bundled && isFile(bundled) ? bundled : null;
}

// How to start winrun. It is a bash script; when the file has lost its
// execute bit (copied off a Windows drive, or unpacked from a zip that
// did not keep modes) spawning it directly fails with EACCES, so run it
// through bash instead.
function winrunCommand(winrun, args) {
  try {
    fs.accessSync(winrun, fs.constants.X_OK);
    return { file: winrun, args };
  } catch (_) {
    return { file: 'bash', args: [winrun, ...args] };
  }
}

// Why this extension host cannot run winrun, or null when it can. winrun is
// a bash script that reaches Windows programs through WSL interop, so it runs
// in a VS Code window connected to WSL (the extension host is then Linux).
// A plain Windows window has no bash to run it with.
function hostProblem(platform) {
  if (platform === 'win32') {
    return 'winrun runs from a VS Code window connected to WSL. ' +
      'Open this folder in WSL (Remote Explorer, or "code ." in a WSL terminal) and run it there.';
  }
  return null;
}

// Wires a child's output into `sink` (a function taking a string).
// setEncoding makes Node decode through a StringDecoder, so a UTF-8
// character split across two pipe reads is not turned into U+FFFD.
function pipeOutput(child, sink) {
  for (const s of [child.stdout, child.stderr]) {
    if (!s) continue;
    s.setEncoding('utf8');
    s.on('data', sink);
  }
}

// One line describing how a child ended, or null for a clean exit.
function describeExit(code, signal) {
  if (code === 0) return null;
  if (signal) return `killed by ${signal}`;
  return `exited ${code}`;
}

// ---------------------------------------------------------------------
// VS Code wiring. `vscode` is required lazily so the module above can be
// loaded by a plain node test harness.
// ---------------------------------------------------------------------

function activate(context) {
  const vscode = require('vscode');
  const out = vscode.window.createOutputChannel('winrun');
  context.subscriptions.push(out);

  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right, 100);
  status.command = 'winrun.diagnostics';
  context.subscriptions.push(status);

  const bundled = path.join(context.extensionPath, 'winrun');

  function resolveWinrun() {
    const cfg = vscode.workspace.getConfiguration('winrun');
    return findWinrun((cfg.get('path') || '').trim(), bundled);
  }

  function refreshStatus() {
    const ed = vscode.window.activeTextEditor;
    const fp = ed && ed.document.uri.scheme === 'file'
      ? ed.document.uri.fsPath : null;
    const tool = fp ? pickTool(fp) : null;
    if (!tool) { status.hide(); return; }
    const problem = hostProblem(process.platform);
    if (problem) {
      status.text = '$(warning) winrun: needs WSL';
      status.tooltip = problem;
      status.show();
      return;
    }
    const nameBad = nameProblem(tool, fp);
    if (nameBad) {
      status.text = '$(warning) winrun: rename to run';
      status.tooltip = nameBad;
      status.show();
      return;
    }
    const wr = resolveWinrun();
    status.text = wr ? `$(play) winrun: ${tool}` : '$(warning) winrun: not found';
    status.tooltip = wr
      ? `Ctrl+Alt+R runs this file in Windows ${tool} via ${wr}`
      : 'winrun was not found. Check winrun.path, or clear it to use the bundled copy.';
    status.show();
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(refreshStatus),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('winrun')) refreshStatus();
    }));
  refreshStatus();

  // Runs in progress, per file. A second Ctrl+Alt+R on the same file
  // would otherwise start a second MATLAB, which costs a gigabyte or
  // more of memory and races the first one on the same outputs.
  const running = new Map();
  const runStarted = (f) => running.set(f, (running.get(f) || 0) + 1);
  const runEnded = (f) => {
    const n = (running.get(f) || 0) - 1;
    if (n > 0) running.set(f, n); else running.delete(f);
  };

  async function run(toolOverride) {
    const problem = hostProblem(process.platform);
    if (problem) {
      vscode.window.showErrorMessage(`winrun: ${problem}`);
      return;
    }
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') {
      vscode.window.showErrorMessage('winrun: no file open in the editor.');
      return;
    }
    if (ed.document.isDirty) {
      // Running a stale file is the single most confusing failure here,
      // because MATLAB will happily execute the old copy and report a
      // result that does not match what is on screen. save() resolves
      // false when the save fails or is cancelled; do not run then.
      if (!(await ed.document.save())) {
        vscode.window.showErrorMessage(
          `winrun: ${noLinks(path.basename(ed.document.uri.fsPath))} was not saved, ` +
          'so it was not run.');
        return;
      }
    }
    const filePath = ed.document.uri.fsPath;
    const tool = toolOverride || pickTool(filePath);
    if (!tool) {
      vscode.window.showErrorMessage(
        `winrun: do not know how to run ${noLinks(path.basename(filePath))}. ` +
        'Use "winrun: Run Active File In..." to choose a tool.');
      return;
    }
    const nameBad = nameProblem(tool, filePath);
    if (nameBad) {
      vscode.window.showErrorMessage(noLinks(nameBad));
      return;
    }
    const winrun = resolveWinrun();
    if (!winrun) {
      vscode.window.showErrorMessage(
        'winrun: could not find winrun. Check "winrun.path", ' +
        'or clear it to use the copy bundled with the extension.');
      return;
    }
    if (running.has(filePath)) {
      const again = await vscode.window.showWarningMessage(
        `winrun: ${noLinks(path.basename(filePath))} is still running. ` +
        'Start another run alongside it?', 'Run again');
      if (again !== 'Run again') return;
    }

    const cfg = vscode.workspace.getConfiguration('winrun');
    const { cwd, args } = buildInvocation(tool, filePath, {
      matlabPrelude: cfg.get('matlabPrelude'),
    });

    out.show(true);
    out.appendLine('');
    out.appendLine(`$ cd ${cwd}`);
    out.appendLine(`$ ${winrun} ${args.join(' ')}`);
    out.appendLine('-'.repeat(60));

    const started = Date.now();
    const cmd = winrunCommand(winrun, args);
    // stdin is closed (/dev/null): nothing can type into a run, and an open
    // pipe that is never written would leave a script that reads input
    // (MATLAB's input or keyboard) waiting for ever, with MATLAB loaded.
    // Closed, such a read gets end of input at once.
    const child = cp.spawn(cmd.file, cmd.args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    runStarted(filePath);
    let launchFailed = false;
    pipeOutput(child, (s) => out.append(s));
    child.on('error', (e) => {
      // 'close' still follows; it must not report a second failure.
      if (!launchFailed) runEnded(filePath);
      launchFailed = true;
      out.appendLine(`winrun: failed to launch: ${e.message}`);
      // The message names the winrun script, so it is a path too.
      vscode.window.showErrorMessage(`winrun: ${noLinks(e.message)}`);
    });
    child.on('close', (code, signal) => {
      if (launchFailed) return;
      runEnded(filePath);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const bad = describeExit(code, signal);
      out.appendLine('-'.repeat(60));
      out.appendLine(`${bad || 'exit 0'} after ${secs}s`);
      if (bad) {
        vscode.window.showErrorMessage(
          `winrun: ${tool} ${bad}. See the winrun output channel.`);
      }
    });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('winrun.runActiveFile', () => run(null)),
    vscode.commands.registerCommand('winrun.runActiveFileIn', async () => {
      const pick = await vscode.window.showQuickPick(
        ['matlab', 'wolframscript'],
        { placeHolder: 'Run the active file in which Windows program?' });
      if (pick) run(pick);
    }),
    vscode.commands.registerCommand('winrun.diagnostics', () => {
      const ed = vscode.window.activeTextEditor;
      const fp = ed && ed.document.uri.scheme === 'file'
        ? ed.document.uri.fsPath : null;
      const winrun = resolveWinrun();
      out.show(true);
      out.appendLine('');
      out.appendLine('=== winrun diagnostics ===');
      out.appendLine(`active file : ${fp || '(none)'}`);
      out.appendLine(`tool guess  : ${fp ? pickTool(fp) : '(n/a)'}`);
      out.appendLine(`winrun      : ${winrun || 'NOT FOUND'}`);
      const problem = hostProblem(process.platform);
      if (problem) {
        out.appendLine(`host        : ${problem}`);
        return undefined;
      }
      if (!winrun) return undefined;
      // Asynchronous on purpose: --list globs the Windows drive over
      // the WSL file bridge, and a synchronous spawn would freeze every
      // extension in this host until it returns.
      return new Promise((resolve) => {
        const cmd = winrunCommand(winrun, ['--list']);
        const child = cp.execFile(cmd.file, cmd.args, { encoding: 'utf8', timeout: 30000 },
          (err, stdout, stderr) => {
            out.appendLine('--- winrun --list ---');
            out.append(stdout || '');
            out.append(stderr || '');
            if (err && !stdout) out.appendLine(`winrun: ${err.message}`);
            out.appendLine(
              'Note: this extension runs files. It does NOT restore the ' +
              'MathWorks language server, which needs a MATLAB sharing ' +
              'this filesystem -- i.e. a Linux MATLAB inside WSL.');
            resolve();
          });
        // execFile has no stdio option (it passes only its own options on
        // to spawn), so stdin is closed here, as it is for a run.
        if (child.stdin) child.stdin.end();
      });
    }));
}

function deactivate() {}

module.exports = {
  activate, deactivate,
  // exported for the tests in test/
  pickTool, buildInvocation, nameProblem, noLinks, findWinrun, winrunCommand, pipeOutput,
  hostProblem, describeExit,
};
