// A minimal stand-in for the `vscode` module: just the calls
// extension.js makes, recording what it does so tests can assert on it.
'use strict';

const Module = require('module');

// keepOutput: false counts output (outputBytes, and the last 4 KB in
// outputTail) instead of keeping all of it, for long runs such as the soak.
function makeVscode({ config = {}, folders = [], keepOutput = true } = {}) {
  const state = {
    output: [],
    outputBytes: 0,
    outputTail: '',
    errors: [],
    warnings: [],
    warningAnswer: undefined,
    quickPickAnswer: undefined,   // what showQuickPick resolves to
    status: { text: '', tooltip: '', visible: false },
    commands: {},
    editorListeners: [],
    configListeners: [],
    activeTextEditor: null,
    config: { ...config },
    // What is registered or created and not yet disposed, by kind.
    live: { outputChannels: 0, statusItems: 0, commands: 0, listeners: 0 },
  };
  // As in VS Code, a registration holds until its Disposable is disposed.
  function disposable(kind, undo) {
    state.live[kind]++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      state.live[kind]--;
      if (undo) undo();
    };
  }
  function listen(list, f) {
    list.push(f);
    return {
      dispose: disposable('listeners', () => {
        const i = list.indexOf(f);
        if (i >= 0) list.splice(i, 1);
      }),
    };
  }
  function write(s) {
    state.outputBytes += s.length;
    if (keepOutput) state.output.push(s);
    else state.outputTail = (state.outputTail + s).slice(-4096);
  }
  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    window: {
      createOutputChannel: () => ({
        show() {}, dispose: disposable('outputChannels'),
        append(s) { write(s); },
        appendLine(s) { write(s + '\n'); },
      }),
      createStatusBarItem: () => ({
        dispose: disposable('statusItems'),
        show() { state.status.visible = true; },
        hide() { state.status.visible = false; },
        set text(v) { state.status.text = v; },
        get text() { return state.status.text; },
        set tooltip(v) { state.status.tooltip = v; },
        get tooltip() { return state.status.tooltip; },
      }),
      onDidChangeActiveTextEditor(f) { return listen(state.editorListeners, f); },
      get activeTextEditor() { return state.activeTextEditor; },
      showErrorMessage(m) { state.errors.push(m); return Promise.resolve(); },
      showWarningMessage(m) {
        state.warnings.push(m); return Promise.resolve(state.warningAnswer);
      },
      showQuickPick: () => Promise.resolve(state.quickPickAnswer),
    },
    workspace: {
      getConfiguration: () => ({ get: (k) => state.config[k] }),
      get workspaceFolders() {
        return folders.map((f) => ({ uri: { fsPath: f } }));
      },
      onDidChangeConfiguration(f) { return listen(state.configListeners, f); },
    },
    commands: {
      registerCommand(id, f) {
        state.commands[id] = f;
        return {
          dispose: disposable('commands', () => {
            if (state.commands[id] === f) delete state.commands[id];
          }),
        };
      },
    },
  };
  return { vscode, state };
}

function editorFor(fsPath) {
  return {
    document: {
      uri: { scheme: 'file', fsPath },
      isDirty: false,
      save: () => Promise.resolve(true),
    },
  };
}

// `vscode` resolves to whichever mock loadExtension was last given.
// node --test runs each test file in its own process, so the hook does
// not leak between files.
let current = null;
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  return req === 'vscode' && current ? current : origLoad.call(this, req, ...rest);
};

// A fresh copy of extension.js that will see `vscode` as the mock.
function loadExtension(extPath, vscode) {
  current = vscode;
  delete require.cache[require.resolve(extPath)];
  return require(extPath);
}

module.exports = { makeVscode, editorFor, loadExtension };
