# Build dependency patches

`app-builder-lib@26.18.0.patch` fixes a race in the Windows portable launcher's temporary directory allocation. NSIS releases a temporary filename before creating its plugin directory at that path. Each launcher opens `YunQiaoAI-portable-init.lock` in append mode under the user's TEMP directory and holds its exclusive write handle while NSIS allocates the directory. Windows releases the handle when the launcher exits or crashes. Both launchers can then extract their archives and run concurrently in separate directories.

The launcher quotes the extracted application's path and preserves its exit code. After the application exits, the launcher retries removal of its own runtime directory for up to 10 seconds.

The patch is pinned by version and integrity in `package.json` and `pnpm-lock.yaml`; `pnpm install --frozen-lockfile` applies it. It does not change the application, macOS packaging, NSIS setup installer, or ZIP target.

Source: <https://github.com/electron-userland/electron-builder>, package `app-builder-lib` 26.18.0, `templates/nsis/portable.nsi`. Upstream is MIT licensed; see [LICENSE.electron-builder.txt](LICENSE.electron-builder.txt). The local patch retains that license.

Verify a built portable launcher with:

```powershell
python scripts/test-portable-startup.py --exe release/win-unpacked/YunQiaoAI.exe --launcher release/YunQiaoAI-0.6.0-win-x64-portable.exe
```

The test starts two isolated copies, verifies their extraction directories and single-instance behavior, then holds a native Windows read handle without delete sharing while the surviving app exits. It verifies that cleanup waits for that handle to close and removes only the current extraction directory.
