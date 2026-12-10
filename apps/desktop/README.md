# ThoughtTour Desktop (Tauri v2 · Windows & macOS)

Ultra-lightweight standalone desktop application for ThoughtTour built with **Tauri v2** (reusing native Windows WebView2 and macOS WKWebView instead of bundling Chromium).

## Highlights
- **Tiny footprint**: ~6–8 MB Windows installer & native binary (vs ~117 MB Electron), low memory usage, sub-second cold start.
- **Bundled server + UI + skills**: `scripts/build-bundle.mjs` bundles minified `server/cli.cjs`, `web/`, and `skills/` into `src-tauri/resources/`.
- **Smart Node runtime discovery**: Prefers an optional bundled sidecar (`runtime/node`), then `THOUGHT_TOUR_NODE_PATH`, `PATH`, and standard Windows/macOS install locations (Program Files, Homebrew, Volta, nvm). Pass `--bundle-node` (or `THOUGHT_TOUR_BUNDLE_NODE=1`) to embed a standalone Node binary when targeting machines without Node.js.
- **Smart port coexistence (`4318 → 4320 → ephemeral`)**: Connects cleanly with the VS Code companion when `4318` is free, or falls back to `4320` when a browser daemon is already running.
- **Cross-platform native shell**: Single-instance lock, native multi-window (`+ 新建独立窗口` / `↗`), strict loopback navigation allowlist, external links routed to OS browser, macOS login-shell `PATH` hydration, and Windows `CREATE_NO_WINDOW` child process cleanup on exit.

## Prerequisites
- **Node.js** `>= 22.15.0` & **pnpm** `10.x`
- **Rust** (`rustup` + `cargo`)
  - Windows: either `x86_64-pc-windows-msvc` (Visual Studio C++ Build Tools) or `x86_64-pc-windows-gnu` (with `llvm-mingw` / MinGW `windres` + `ar` on `PATH`)
  - macOS: Xcode Command Line Tools (`xcode-select --install`)

## Commands (from repository root)

```sh
# Bundle resources and launch Tauri dev window
pnpm desktop

# Build Windows NSIS installer + standalone executable
pnpm desktop:pack:win

# Build macOS .dmg installer (run on macOS)
pnpm desktop:pack:mac
```

Build outputs are written to `apps/desktop/src-tauri/target/release/bundle/`.
