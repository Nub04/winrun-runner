# Changelog

## 0.1.2

- Windows switches such as `/c`, `/S`, `/?`, `/batch`, `/out:hello.exe` and `/p:Version=1.2.3` are passed through as typed instead of being turned into `\\wsl.localhost\...` paths. A path at the root such as `/newfile.txt`, `/newdir/` or `/a/b` is still translated.
- `-C` enters exactly the folder named, relative to the current folder. `CDPATH` and `OLDPWD` no longer change it, and `-C ''` fails with an error.
- The run commands no longer run a file whose save failed or was cancelled.
- A folder named `tools/winrun` is skipped when looking for the script.
- `--dry-run` with no arguments prints `args:` with nothing after it, where it used to print `args: []`.
