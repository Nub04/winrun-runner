// A minimal stand-in for the `vscode` module: just the calls
// extension.js makes, recording what it does so tests can assert on it.
'use strict';

const Module = require('module');

function makeVscode({ config = {}, folders = [] } = {}) {
  const state = {
    output: [],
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
  };
  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    window: {
      createOutputChannel: () => ({
        show() {}, dispose() {},
        append(s) { state.output.push(s); },
        appendLine(s) { state.output.push(s + '\n'); },
      }),
      createStatusBarItem: () => ({
        dispose() {},
        show() { state.status.visible = true; },
        hide() { state.status.visible = false; },
        set text(v) { state.status.text = v; },
        get text() { return state.status.text; },
        set tooltip(v) { state.status.tooltip = v; },
        get tooltip() { return state.status.tooltip; },
      }),
      onDidChangeActiveTextEditor(f) {
        state.editorListeners.push(f); return { dispose() {} };
      },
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
      onDidChangeConfiguration(f) {
        state.configListeners.push(f); return { dispose() {} };
      },
    },
    commands: {
      registerCommand(id, f) { state.commands[id] = f; return { dispose() {} }; },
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
