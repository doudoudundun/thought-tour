# Changelog

All notable changes to the **ThoughtTour Companion** VS Code extension will be documented in this file.

## [0.2.0] - 2026-12-11

### Added
- Live `session.reviews` sync with unresolved Review Annotation CodeLenses directly in VS Code editors.
- Editor context-menu command **ThoughtTour: 添加行内 Review 批注** (`thoughtTour.addReviewAnnotation`) to create `bug / risk / suggestion / question` annotations from any selection.
- Bundled server & web upgrades: lossless static HTML-to-live dynamic session round-trip import (`POST /api/session/import-html`, drag-and-drop & drawer upload), one-step CLI `diff` / headless `export` / `import`, Exploration Graph per-module collapse/expand & standalone SVG/PNG export, and 14-language AST/Call Hierarchy support (adding Swift, Dart, PHP, and Ruby).

## [0.1.1] - 2026-12-11

### Added
- Single-file offline interactive HTML tour export (embedded Fog-of-War SVG graph, code/diff viewer, narrator cards, pinned notes, and review annotations).
- Git Commit / PR topological walkthrough generator (`POST /api/tour/git-diff`) directly inside the Changes Overview modal.
- Inline Review Annotations in CodeViewer with slide-over Review Queue, structured Fix Prompt copy, and one-click dispatch to Actor / ACP Agent.
- Rust AST & syntax highlighting support plus multi-hop function-level Call Hierarchy panel (`Incoming` / `Outgoing`).
- Cross-session v2 full-text search across files, symbols, notes, and review annotations, plus lightweight GitHub Release update check.

## [0.1.0] - 2026-12-10

### Added
- Synchronized VS Code split workbench with live code-reading steps, Fog-of-War exploration graph, and dual-model chat.
- Multi-agent local log discovery & replay/live-follow for DSH, Claude Code, Codex CLI, and Gemini CLI.
- Word-level symbol highlighting, CodeLens step/bridge bookmarks, Overview Ruler markers, and native `vscode.diff` integration.
- Ask Selection & Send to Narrator actions directly from editor and explorer context menus.
- Self-contained VSIX bundle with local server, built web workbench, and built-in analysis skills.
- Marketplace & Open VSX packaging metadata (`icon.png`, `LICENSE`, `CHANGELOG.md`, manifest assets).
