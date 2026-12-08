# winrun-runner

Source code, releases and issues: [github.com/Nub04/winrun-runner](https://github.com/Nub04/winrun-runner)

A small VS Code extension for a WSL-remote window. It runs the active `.m`
file in the Windows MATLAB install, or the active `.wl` file in Windows
`wolframscript`, and shows the output in a `winrun` output channel.

It does this through `winrun`, a bash script that starts a Windows program
from WSL and translates its path arguments and working directory to Windows
form (`\\wsl.localhost\...`). A copy of the script ships with the extension.

## What it does not do

It does not replace the MathWorks language server. That server needs a MATLAB
that shares the Linux filesystem: it waits for a handshake file in Linux
`/tmp`, and a Windows MATLAB writes it to `C:\tmp` instead. Only a Linux MATLAB
inside WSL fixes that. Keep the MathWorks extension for highlighting and
snippets, and set `"MATLAB.matlabConnectionTiming": "never"` so it stops
trying to connect.

## Commands

| Command | Default key | What it does |
| --- | --- | --- |
| `winrun: Run Active File in Windows MATLAB / Wolfram` | `Ctrl+Alt+R` | Saves the file, then runs it. `.m` goes to MATLAB, `.wl` to wolframscript. |
| `winrun: Run Active File In... (pick tool)` | | Same, but you pick the program. Use it for a `.m` that is a Mathematica package. |
| `winrun: Show Diagnostics` | | Shows which `winrun` is used and what `winrun --list` finds on this machine. |

MATLAB runs `matlab -batch "rehash; run('<file>.m');"` in the file's folder.
wolframscript runs `wolframscript -file ./<file>.wl` in the file's folder, and
`winrun` turns `./<file>.wl` into one `\\wsl.localhost\...` path. If you
start a run while the same file is still running, the extension asks before
starting a second copy. Scripts cannot read keyboard input: a run starts with
its standard input empty (`/dev/null`), so a script that asks for input gets
end of input at once instead of waiting.

A `.m` file is run only when its name is a letter followed by letters, digits
and underscores, such as `fig_2.m`. For any other name the status bar shows
"winrun: rename to run" with the reason, and a run says why and starts
nothing. MATLAB's `run` puts the script's name, unescaped, into
statements it evaluates, so a quote in a file name could otherwise become
code. A file that does not end in a lowercase `.m` is not run in MATLAB
either, since `run('<name>.m')` would name a different file: a Linux folder
can hold `x.M` and `x.m` as two files.

## Which winrun runs

The extension runs only the `winrun` script it ships with, unless `winrun.path`
is set in your user settings or, in a WSL window, in the remote settings. It
does not look for a `winrun` in the folder you open, and workspace or folder
settings cannot set `winrun.path` or `winrun.matlabPrelude`. The reason: Run
and Show Diagnostics (the status bar item) both start `winrun`, so a folder
that could pick the script, or add statements to every MATLAB run, could make
the extension run a program you did not choose. Versions before 0.1.6 used a
`tools/winrun` found above the file or in a workspace folder.

The extension is off in Restricted Mode, because running a file runs its code.
Trust the folder to use it.

## Settings

Both settings have machine scope. In a WSL window VS Code reads them only
from the remote settings, not from your local user settings.

- `winrun.path`: absolute path to a `winrun` script to run instead of the
  bundled copy. Empty by default, which means the bundled copy. A path that is
  set but is not absolute, or is not a file, is reported as "not found"; there
  is no silent fallback. A relative path is refused because it would be
  checked from one folder and started from the file's folder.
- `winrun.matlabPrelude`: statements run before the file, `rehash;` by
  default. Windows cannot watch a `\\wsl.localhost` folder for changes, so
  without it MATLAB may run a cached copy of a file you just edited. The
  prelude goes on the same line as `run('<file>.m')`, so it must not hold a
  `%` comment or a `...` continuation: either turns the `run` into comment
  text, and MATLAB exits 0 without running the file.

## The winrun script

```
winrun [-C DIR] PROGRAM [ARGS...]
winrun --list
winrun --dry-run matlab -batch "run('x.m')"
```

`PROGRAM` is an alias (`matlab`, `wolframscript`, `mathematica`,
`wolframkernel`), a path to an `.exe`, or a name on `PATH`. Aliases pick the
newest install under `C:\Program Files`. A name without a slash is looked up on
`PATH` only, never in the current folder; a relative path such as `./tool.exe`
is resolved from the folder you call `winrun` from, even with `-C`. An argument
is translated to a Windows path if it exists, or if it is a new file in a
folder that exists (an output file). An argument that starts with one `/` is
also translated when it looks like a path: its name has a `.` in it, it ends
with `/`, or it has more than one part, as in `/newfile.txt`, `/newdir/` or
`/a/b`. A single word after a `/`, such as `/c`, `/S`, `/?` or `/batch`, is
taken for a Windows switch and passed through unchanged, unless a file or
folder by that name exists. So is an argument whose first part, up to the
next `/`, has a `:` or `=` in it, even when its value has a `.` or a `/`, as in
`/out:hello.exe`, `/p:Version=1.2.3` or `/p:OutDir=bin/x`. Flags starting with `-`, paths starting with `//`
and everything after `--` are also passed through unchanged. `-C DIR` only sets the folder the program starts in; relative arguments are
still read from the folder you call `winrun` from. Set
`WINRUN_PROGRAM_FILES` to look for the aliases somewhere other than
`/mnt/c/Program Files`; the tests use this to point at fake programs.

The script was first written for another project and has since been changed
here; see the git log for what and why.

## Development

```
npm test          # node --test; needs no npm ci
npm run package   # vsce package --no-dependencies (run npm ci first)
npm run soak      # memory over a simulated day (Linux or WSL; see Performance)
```

The tests never start MATLAB or Wolfram. Script tests run `winrun` against a
tree of fake `.exe` scripts, and extension tests drive `extension.js` through a
mock `vscode` module with a fake `winrun`.

CI runs `npm test` on Linux, macOS and Windows. Tests that check path
translation need `wslpath`, so they run only under WSL. On Windows the tests
that need bash are skipped, since the extension does not start `winrun` there;
the message a plain Windows window shows is tested there as it is. After the
tests pass, CI packages the .vsix on Linux with vsce 4.1.1 and keeps it as a
run artifact for 14 days.

## Performance

Bitwise operators do not apply to a bash script; the only lever is how many processes one call starts. A measured pass tried cutting them: a here-string in place of the `printf | sort | tail` pipe took the extension path from 6 forks to 4 and `--list` from 8 to 4, and all 59 tests passed. Over 200 interleaved runs on a single-version install the time was 2.93 ms before and 2.85 ms after (medians), which is noise, so the change was reverted. Merging the `wslpath` calls is not possible, since `wslpath` takes one path per call, and `extension.js` loads in about 6 ms, no slower than a module that only loads its imports.

Memory over a day: `npm run soak` drives `extension.js` through the tests' `vscode` stand-in and a stand-in `winrun` that starts no Windows program, for 200 rounds and then 50 with idle gaps: runs that succeed, fail, are cancelled or are killed, 3 MB of output a round, editor and setting changes, and a deactivate and activate every round. Under WSL2 with Node 26.3.1, median of 5 runs, nothing grew: no child process, timer, terminal or task was left after a round, only the current activation's registrations remained, no earlier activation was reachable and no output was kept. The heap rose 370 B a round over rounds 100 to 200, which is V8 compiling code (flat with `node --jitless`). Over its heap before loading, the soak process held 59 KB after activation, 196 KB after the first run and 193 KB after deactivate, nearly all of it compiled code (some of it the soak's own) and source text.

In VS Code 1.149.0 in Windows Sandbox, in a plain Windows window (where 0.1.6 shows "winrun: needs WSL" and runs nothing), with one `.m` file open and the heap read 60 s after start after a forced garbage collection, 0.1.6 added 0.11 MB to the extension host's heap on the first start and 0.20 MB on later starts, compared with the same steps and no extension installed. Against 0.1.5 the difference was within 0.02 MB. Activation starts no child process. A WSL window, where the extension normally runs, was not measured, and neither were MATLAB and Wolfram. These figures vary by machine.

## Licence

This extension is licensed under the Apache License 2.0; see [LICENSE](LICENSE).
