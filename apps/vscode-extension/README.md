# ThoughtTour Companion for VS Code

Use **ThoughtTour: 打开右侧导读工作台 (Open Workbench)** from the Command Palette or click **打开右侧分屏工作台** in the ThoughtTour sidebar. The workbench opens beside the editor and follows the VS Code color theme. Files opened from the workbench and line highlights appear in the left editor group.

Select code in a workspace file and choose **ThoughtTour: 问拆解助手这段代码 (Ask Narrator)** from the editor context menu. The workbench receives the file path, line range, and up to 2,000 characters of the selection.

## Local server

The workbench attaches to `ws://127.0.0.1:4318/ws` by default. When opening it, the extension syncs the server’s workspace to the active VS Code folder. With `thoughtTour.autoStartServer` enabled, the extension can launch the built CLI from a trusted workspace if the service is unavailable. Node.js must be on the VS Code extension host’s `PATH`.

Build the ThoughtTour server and web app first. The VSIX contains the VS Code companion. When editing a different project, set `thoughtTour.serverCliPath` in VS Code Settings to the absolute path of ThoughtTour’s built `apps/server/dist/cli.js`, or start the local service separately. Set `thoughtTour.autoStartServer` to `false` to use an existing service only.

## Build and install the VSIX

Run these commands from the ThoughtTour repository root.

```sh
pnpm --filter thought-tour-vscode package:vsix
code --install-extension apps/vscode-extension/thought-tour-vscode-0.1.0.vsix
```

You can also use **Extensions: Install from VSIX…** in VS Code. Packaging requires Node.js, pnpm, and `/usr/bin/zip`.
