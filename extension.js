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
// All path translation is delegated to tools/winrun so there is one
// implementation of it rather than two that can drift.
'use strict';

const cp = require('child_process');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------
// Pure logic, kept free of `vscode` so it can be exercised outside the
// IDE. See selftest.js.
// ---------------------------------------------------------------------

// .wl is unambiguous. .m is NOT -- it is both a MATLAB script and a
// Mathematica package -- and guessing wrong runs a file in the wrong
// interpreter, which can fail confusingly rather than loudly. In this
// repo .m means MATLAB, so that is the default, and `Run Active File
// In...` exists for when it is wrong.
function pickTool(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.wl') return 'wolframscript';
  if (ext === '.m') return 'matlab';
  return null;
}

function buildInvocation(tool, filePath, opts) {
  const o = opts || {};
  const base = path.basename(filePath);
  const cwd = path.dirname(filePath);
  if (tool === 'matlab') {
    // run() takes the file, so it is re-read each time; the prelude is
    // still there because MATLAB's path cache can go stale on a UNC
    // path (Windows cannot watch \\wsl.localhost for changes).
    const prelude = (o.matlabPrelude || '').trim();
    const stem = base.replace(/\.m$/i, '').replace(/'/g, "''");
    const expr = `${prelude ? prelude + ' ' : ''}run('${stem}.m');`;
    return { cwd, args: ['matlab', '-batch', expr] };
  }
  if (tool === 'wolframscript') {
    return { cwd, args: ['wolframscript', '-file', base] };
  }
  throw new Error(`winrun: no runner for tool ${JSON.stringify(tool)}`);
}

// Find tools/winrun by walking up from the file, then falling back to
// the workspace roots. Walking up first means a file inside a nested
// checkout uses that checkout's winrun.
function findWinrun(startDir, roots, configured) {
  if (configured) return fs.existsSync(configured) ? configured : null;
  const tried = [];
  let dir = startDir;
  for (let i = 0; i < 40 && dir; i++) {
    const cand = path.join(dir, 'tools', 'winrun');
    tried.push(cand);
    if (fs.existsSync(cand)) return cand;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const r of roots || []) {
    const cand = path.join(r, 'pachner_rl', 'tools', 'winrun');
    if (fs.existsSync(cand)) return cand;
    const cand2 = path.join(r, 'tools', 'winrun');
    if (fs.existsSync(cand2)) return cand2;
  }
  return null;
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

  function resolveWinrun(filePath) {
    const cfg = vscode.workspace.getConfiguration('winrun');
    const configured = (cfg.get('path') || '').trim();
    const roots = (vscode.workspace.workspaceFolders || [])
      .map((f) => f.uri.fsPath);
    return findWinrun(path.dirname(filePath || ''), roots, configured);
  }

  function refreshStatus() {
    const ed = vscode.window.activeTextEditor;
    const fp = ed && ed.document.uri.scheme === 'file'
      ? ed.document.uri.fsPath : null;
    const tool = fp ? pickTool(fp) : null;
    if (!tool) { status.hide(); return; }
    const wr = resolveWinrun(fp);
    status.text = wr ? `$(play) winrun: ${tool}` : '$(warning) winrun: not found';
    status.tooltip = wr
      ? `Ctrl+Alt+R runs this file in Windows ${tool} via ${wr}`
      : 'tools/winrun was not found. Set winrun.path in settings.';
    status.show();
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(refreshStatus));
  refreshStatus();

  async function run(toolOverride) {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') {
      vscode.window.showErrorMessage('winrun: no file open in the editor.');
      return;
    }
    if (ed.document.isDirty) {
      // Running a stale file is the single most confusing failure here,
      // because MATLAB will happily execute the old copy and report a
      // result that does not match what is on screen.
      await ed.document.save();
    }
    const filePath = ed.document.uri.fsPath;
    const tool = toolOverride || pickTool(filePath);
    if (!tool) {
      vscode.window.showErrorMessage(
        `winrun: do not know how to run ${path.basename(filePath)}. ` +
        'Use "winrun: Run Active File In..." to choose a tool.');
      return;
    }
    const winrun = resolveWinrun(filePath);
    if (!winrun) {
      vscode.window.showErrorMessage(
        'winrun: could not find tools/winrun. Set "winrun.path".');
      return;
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
    const child = cp.spawn(winrun, args, { cwd });
    child.stdout.on('data', (d) => out.append(d.toString()));
    child.stderr.on('data', (d) => out.append(d.toString()));
    child.on('error', (e) => {
      out.appendLine(`winrun: failed to launch: ${e.message}`);
      vscode.window.showErrorMessage(`winrun: ${e.message}`);
    });
    child.on('close', (code) => {
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      out.appendLine('-'.repeat(60));
      out.appendLine(`exit ${code} after ${secs}s`);
      if (code !== 0) {
        vscode.window.showErrorMessage(
          `winrun: ${tool} exited ${code}. See the winrun output channel.`);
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
      const winrun = resolveWinrun(fp || '');
      out.show(true);
      out.appendLine('');
      out.appendLine('=== winrun diagnostics ===');
      out.appendLine(`active file : ${fp || '(none)'}`);
      out.appendLine(`tool guess  : ${fp ? pickTool(fp) : '(n/a)'}`);
      out.appendLine(`winrun      : ${winrun || 'NOT FOUND'}`);
      if (!winrun) return;
      const r = cp.spawnSync(winrun, ['--list'], { encoding: 'utf8' });
      out.appendLine('--- winrun --list ---');
      out.append(r.stdout || '');
      out.append(r.stderr || '');
      out.appendLine(
        'Note: this extension runs files. It does NOT restore the ' +
        'MathWorks language server, which needs a MATLAB sharing this ' +
        'filesystem -- i.e. a Linux MATLAB inside WSL.');
    }));
}

function deactivate() {}

module.exports = {
  activate, deactivate,
  // exported for selftest.js
  pickTool, buildInvocation, findWinrun,
};
