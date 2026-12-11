// What package.json tells VS Code about trust. VS Code enforces these
// declarations, so they are part of what the extension does.
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const fs = require('node:fs');
const path = require('node:path');

const pkg = require('../package.json');

// A setting with "machine" scope is read only from user settings or, in a
// remote window, from the remote settings. Workspace and folder settings
// cannot set it, so a folder you open cannot choose the script that runs
// or add statements to every MATLAB run.
test('winrun.path and winrun.matlabPrelude are machine-scoped', () => {
  const props = pkg.contributes.configuration.properties;
  for (const key of ['winrun.path', 'winrun.matlabPrelude']) {
    assert.ok(props[key], `${key} is declared`);
    assert.strictEqual(props[key].scope, 'machine', key);
  }
});

// Running a file runs its code, so the extension stays off in Restricted
// Mode, and says so instead of relying on the default.
test('the extension declares that it does not run in Restricted Mode', () => {
  const u = pkg.capabilities && pkg.capabilities.untrustedWorkspaces;
  assert.ok(u, 'capabilities.untrustedWorkspaces is declared');
  assert.strictEqual(u.supported, false);
  assert.strictEqual(typeof u.description, 'string');
  assert.match(u.description, /\S/);
});

test('the licence is Apache-2.0 and LICENSE holds its text', () => {
  assert.strictEqual(pkg.license, 'Apache-2.0');
  const text = fs.readFileSync(path.join(__dirname, '..', 'LICENSE'), 'utf8');
  assert.match(text, /^\s*Apache License\s+Version 2\.0, January 2004\s/);
  assert.match(text, /END OF TERMS AND CONDITIONS/);
});

// The soak script and its stand-in winrun are for development; the
// package leaves them out.
test('the package leaves out the tests and the soak script', () => {
  const ignore = fs.readFileSync(path.join(__dirname, '..', '.vscodeignore'), 'utf8')
    .split(/\r?\n/);
  for (const line of ['test/**', 'scripts/**']) assert.ok(ignore.includes(line), line);
});
