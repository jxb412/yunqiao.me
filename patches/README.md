# Build dependency patches

`app-builder-lib@26.18.0.patch` fixes a race in the Windows portable launcher's temporary directory allocation. NSIS releases a temporary filename before creating its plugin directory at that path. Each launcher opens `YunQiaoAI-portable-init.lock` in append mode under the user's TEMP directory and holds its exclusive write handle while NSIS allocates the directory. Windows releases the handle when the launcher exits or crashes. Both launchers can then extract their archives and run concurrently in separate directories.

The launcher quotes the extracted application's path and preserves its exit code. After the application exits, the launcher retries removal of its own runtime directory for up to 10 seconds.

The patch is pinned by version and integrity in `package.json` and `pnpm-lock.yaml`; `pnpm install --frozen-lockfile` applies it. It does not change the application, macOS packaging, NSIS setup installer, or ZIP target.

Source: <https://github.com/electron-userland/electron-builder>, package `app-builder-lib` 26.18.0, `templates/nsis/portable.nsi`. Upstream is MIT licensed; see [LICENSE.electron-builder.txt](LICENSE.electron-builder.txt). The local patch retains that license.

Before packaging, `npm run package:win` and Windows CI check the actual NSIS template loaded by Electron Builder. Run `node scripts/check-portable-template.mjs [builder-root]` to inspect the current checkout or a separate project directory containing `node_modules`. Passing a directory checks that installation only. It does not redirect packaging.

If the check fails and `node_modules` is a shared directory or junction, leave it intact. In a fresh checkout of the same revision with its own dependencies, run `pnpm install --frozen-lockfile` with pnpm 9, then `npm run package:win` there.

Verify a built portable launcher with the following command.

```powershell
$version = (Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json).version
python scripts/test-portable-startup.py --exe release/win-unpacked/YunQiaoAI.exe --launcher "release/YunQiaoAI-$version-win-x64-portable.exe"
```

The test starts two isolated copies, verifies their extraction directories and single-instance behavior, then holds a native Windows read handle without delete sharing while the surviving app exits. It verifies that cleanup waits for that handle to close and removes only the current extraction directory.
