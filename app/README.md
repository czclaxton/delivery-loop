# Delivery Loop desktop app

Build 1, step 1 packages the Claude and Codex relay checks for Windows x64. Run these commands from the app directory with the installed dependencies and system Node 22.

```powershell
npm run typecheck
node --test test/core/*.test.mjs
npm run build
npm run package
npm run qualify
```

Packaging uses the cached Electron distribution and stages the helper under `resources/helper`. The manifest lives in `app.asar/.vite/build/helper-manifest.json`. Startup verifies the staged files before forking. A job setup error appears in the window title and leaves the helper down.

The qualification driver sets `DELIVERY_LOOP_QUALIFY=1` on the packaged main process. It uses a disposable user-data directory, empty Notes roots and a copy of the package in a temp path containing spaces. The flag exposes `globalThis.__dlQualify` to Playwright main-process evaluation. Its methods are `members()`, `activeProcesses()` and `spawnGrandchild()`. The last method runs the fixed cmd/ping fixture. Buttons in the window deliver every user decision. After a Codex Allow case, qualification starts a separate read-only control session with a unique turn ID for the Windows observer.

The driver prints the path of `gate/qualify-<run>/report.json` under its temp directory. Exit codes are 0 for pass, 1 for a contradiction, and 2 for missing evidence. The outside observer compares CIM rows and retained process creation times with job membership. The G0 repository-open counter covers the main application's Node file APIs. Qualification traces in disposable user data contain case metadata and observations. The app's default settings have no Notes roots.
