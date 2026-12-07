# Changelog

## 0.1.6

- In a plain Windows VS Code window (not connected to WSL), winrun now says it runs from a WSL window: the status bar shows "winrun: needs WSL" and a run explains how to open the folder in WSL. Before, a run there failed with a bare `spawn ...\winrun ENOENT`, because Windows has no bash to run the winrun script. Found in a Windows Sandbox test.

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
