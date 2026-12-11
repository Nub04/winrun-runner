# Changelog

## 0.1.6

- In a plain Windows VS Code window (not connected to WSL), winrun now says it runs from a WSL window: the status bar shows "winrun: needs WSL" and a run explains how to open the folder in WSL. Before, a run there failed with a bare `spawn ...\winrun ENOENT`, because Windows has no bash to run the winrun script. Found in a Windows Sandbox test.
- The extension runs only the `winrun` script it ships with, or the one `winrun.path` names. It no longer looks for a `tools/winrun` above the file or in a workspace folder, so a folder you open cannot choose the program that runs on Run or on Show Diagnostics. `winrun.path` must be an absolute path: a relative one was checked from the extension host's folder but started from the file's folder, so it could run a copy inside the workspace.
- `winrun.path` and `winrun.matlabPrelude` have machine scope, so workspace and folder settings cannot set them. In a WSL window VS Code reads them only from the remote settings: if you set either one in your local user settings, set it again in the remote settings.
- A `.m` file is run only when its name is a letter followed by letters, digits and underscores. For any other name, and for a file that does not end in a lowercase `.m` (such as `x.M`, or any file picked with Run Active File In... MATLAB), the status bar shows "winrun: rename to run" with the reason, and a run says why and starts nothing. MATLAB's `run` puts the script's name, unescaped, into statements it evaluates, so a quote in a file name could have become code.
- A `.wl` file whose name starts with `-` now reaches wolframscript as one Windows path. Before, it was passed as a bare `-name.wl`, which wolframscript could read as an option.
- A run's standard input is now empty (`/dev/null`) instead of a pipe that nothing wrote to or closed. A program that reads it, as a script that asks for input with MATLAB's `input` may, now gets end of input at once; before, the read waited for ever with the program still loaded, and nothing could be typed into it. What MATLAB and Wolfram do on end of input was not tested. Show Diagnostics also closes the standard input of `winrun --list`.
- A `winrun.matlabPrelude` that does not end in `;` or `,` now gets a `;` before the `run`: `format long` runs as `format long; run('fig_2.m');`. Before, the two were joined by a space alone, as `format long run('fig_2.m');`.
- The MATLAB statement reaches MATLAB as it is. `winrun` turns an argument into a `\\wsl.localhost\...` path when a file or folder of that name exists, or, for an argument that does not start with `/`, when the folder before its last `/` exists. So a file in the file's folder named like the statement, or a folder named like the part of `winrun.matlabPrelude` before its last `/`, made MATLAB receive a path in place of the statement. The extension now passes `--` before `-batch`; `winrun` drops it, and the output channel shows it.
- A file name shown in an error or warning message has its `[` and `]` shown as the full-width `［` and `］`, so it cannot form a link there. VS Code turns `[text](target)` in a message into a link, and a `command:` link runs a VS Code command when it is clicked. The output channel shows the real name.
- package.json states that the extension is off in Restricted Mode. This was already the default.
- The extension is licensed under the Apache License 2.0 (`LICENSE`).
- New `npm run soak` (for development; not in the package) replays a day of use through the extension with a stand-in `winrun` and checks that nothing it holds grows. Measured under WSL2 with Node 26.3.1 and the tests' `vscode` stand-in, median of 5 runs of 200 rounds plus 50 with idle gaps (2,838 run commands a run, including failed, cancelled and killed runs and 3 MB of output a round): every measure stayed flat. After each round no child process, timer, terminal or task was left, nothing beyond the current activation's output channel, status item, 2 listeners and 3 commands was registered, no earlier activation was reachable and no output was kept, so the soak itself called for no change to the extension. It was measured before the standard-input, `--`, prelude and message changes above and has not been run since. The soak process's heap over its heap before loading was 59 KB after activation, 196 KB after the first run and 193 KB after deactivate, nearly all of it compiled code (some of it the soak's own) and source text.
- Measured in VS Code 1.149.0 in Windows Sandbox, in a plain Windows window 60 s after start with one `.m` file open: 0.1.6 added 0.11 MB of extension host heap on the first start and 0.20 MB on later starts over no extension, within 0.02 MB of 0.1.5. Activation starts no child process. Figures vary by machine.

## 0.1.5

- The extension's details page links to its GitHub repository and issue tracker.

## 0.1.4

- The publisher is now `Nub04`, matching the GitHub account, so the extension id is `Nub04.winrun-runner`. Install 0.1.4, then uninstall any older copy listed under `local` or `Nub-04`. Settings under `winrun.*` are kept.

## 0.1.3

- The publisher is now `Nub-04` instead of `local`, so the Extensions view shows it under that name. This changes the extension id from `local.winrun-runner` to `Nub-04.winrun-runner`, so VS Code treats it as a new extension: install 0.1.3, then uninstall the old `local` copy. Settings are kept, since they are stored under `winrun.*`, not under the id.

## 0.1.2

- Windows switches such as `/c`, `/S`, `/?`, `/batch`, `/out:hello.exe` and `/p:Version=1.2.3` are passed through as typed instead of being turned into `\\wsl.localhost\...` paths. A path at the root such as `/newfile.txt`, `/newdir/` or `/a/b` is still translated.
- `-C` enters exactly the folder named, relative to the current folder. `CDPATH` and `OLDPWD` no longer change it, and `-C ''` fails with an error.
- The run commands no longer run a file whose save failed or was cancelled.
- A folder named `tools/winrun` is skipped when looking for the script.
- `--dry-run` with no arguments prints `args:` with nothing after it, where it used to print `args: []`.
