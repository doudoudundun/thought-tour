# ThoughtTour Companion for VS Code

Self-contained VS Code companion for the ThoughtTour open-CoT code-reading & architecture workbench. The VSIX package bundles the extension host, the local ThoughtTour server (`dist/server/cli.cjs`), the built web workbench (`dist/web`), and built-in analysis skills (`dist/skills`), so it works out of the box on any local repository without separate server setup.

## Features

- **Synchronized Split Workbench (`ThoughtTour: 打开右侧导读工作台`)**: Opens the ThoughtTour graph, exploration steps, and chat workbench beside your VS Code editor and follows the active VS Code light/dark theme.
- **Multi-Agent Log Import (`ThoughtTour: 导入本地 Agent 日志`)**: Automatically discovers and replays/follows local traces from **DSH**, **Claude Code**, **Codex CLI**, and **Gemini CLI**.
- **Multi-Source Model & Credential Configuration (`ThoughtTour: 模型与资源设置`)**: Aggregates endpoints from local agent configs (DSH / Codex), environment variables, and built-in presets, keeping plaintext secrets on the local server.
- **Word-Level Code Highlight, CodeLens & Overview Ruler**: Hovering or pinning symbols in the workbench highlights exact identifier occurrences in the left editor group and jumps to the matching line; native VS Code CodeLenses and Overview Ruler lanes surface active/other step ranges on the same file as well as clickable `→ #N` bridge bookmarks.
- **Native Side-by-Side Step Diff (`ThoughtTour: 查看当前步骤原生 Diff`)**: Open structured edit/diff steps directly inside VS Code's built-in `vscode.diff` editor from CodeLens, the embedded workbench, or the Activity Bar sidebar.
- **Ask Selection (`ThoughtTour: 问拆解助手这段代码`)**: Select any code snippet in the editor and open the editor context menu to ask the Narrator assistant directly with file path and line context.

## Local Server & Settings

By default, opening the workbench attaches to `ws://127.0.0.1:4318/ws` and starts the bundled server using VS Code's built-in Node runtime (`ELECTRON_RUN_AS_NODE=1`) if the port is idle.

Available settings:

- `thoughtTour.serverUrl`: Local daemon WebSocket URL (`ws://127.0.0.1:4318/ws`).
- `thoughtTour.autoStartServer`: Start the bundled server automatically when needed (default `true`).
- `thoughtTour.serverCliPath`: Optional path to an external ThoughtTour CLI entrypoint (overrides the bundled server).
- `thoughtTour.nodePath`: Optional Node.js binary path for launching the local server.

Additional commands in the Command Palette:

- `ThoughtTour: 重启本地服务 (Restart Local Server)`
- `ThoughtTour: 下一步 (Next Step)` / `ThoughtTour: 上一步 (Previous Step)` / `ThoughtTour: 切换 Live 跟随`

## Build and Install the VSIX Locally

From the ThoughtTour repository root:

```sh
pnpm build:vscode
pnpm --filter thought-tour-vscode package:vsix
```

Then install `apps/vscode-extension/thought-tour-vscode-0.1.0.vsix` via the VS Code Command Palette (**Extensions: Install from VSIX...**) or `code --install-extension apps/vscode-extension/thought-tour-vscode-0.1.0.vsix`.

## Publishing to VS Code Marketplace & Open VSX

After packaging the `.vsix` file above:

- **Visual Studio Marketplace**:
  ```sh
  npx @vscode/vsce publish --packagePath apps/vscode-extension/thought-tour-vscode-0.1.0.vsix -p "$VSCE_PAT"
  ```
- **Open VSX Registry** (for Cursor / Windsurf / VSCodium / Trae):
  ```sh
  npx ovsx publish apps/vscode-extension/thought-tour-vscode-0.1.0.vsix -p "$OVSX_PAT"
  ```

Note: ensure the `publisher` field in `apps/vscode-extension/package.json` matches your registered publisher namespace before publishing.
