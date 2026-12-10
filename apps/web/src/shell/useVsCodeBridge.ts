import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { ChatAttachment } from "@thought-tour/shared";
import type { CodeHoverTarget } from "../lib/stepPresentation.js";

const HOST_TOKEN_VARS = [
  ["editorBg", "--tt-host-editor-bg"],
  ["sideBarBg", "--tt-host-sidebar-bg"],
  ["widgetBg", "--tt-host-widget-bg"],
  ["inputBg", "--tt-host-input-bg"],
  ["panelBorder", "--tt-host-border"],
  ["foreground", "--tt-host-fg"],
  ["descriptionForeground", "--tt-host-muted"]
] as const;

function sanitizeHostCssColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (/[;{}<>]|url\s*\(/i.test(trimmed)) return null;
  return trimmed;
}

export interface AskSelectionPayload {
  relPath: string;
  startLine: number;
  endLine: number;
  selectedText: string;
  customPrompt?: string;
}

export interface UseVsCodeBridgeOptions {
  isVsCodeEmbed: boolean;
  vscodeClients: number;
  hoverTarget: CodeHoverTarget | null;
  pinnedTarget: CodeHoverTarget | null;
  codePaneRef: RefObject<HTMLDivElement | null>;
  inspectFile: (relPath: string, line?: number) => void;
  sendEditorFocus: (relPath: string, startLine?: number, endLine?: number) => void;
  onSetTheme: (theme: "dark" | "light") => void;
  onAskSelection: (payload: AskSelectionPayload) => void;
  onAttachFiles?: (
    target: "narrator" | "actor",
    attachments: ChatAttachment[],
    prompt?: string,
    openChatTab?: boolean
  ) => void;
  onOpenDrawer: (drawer: "dsh" | "config") => void;
}

/**
 * Bridges embedded VS Code Webview host messages, CSS theme token injection,
 * debounced hover-target highlighting, and bidirectional editor file focus.
 */
export function useVsCodeBridge({
  isVsCodeEmbed,
  vscodeClients,
  hoverTarget,
  pinnedTarget,
  codePaneRef,
  inspectFile,
  sendEditorFocus,
  onSetTheme,
  onAskSelection,
  onAttachFiles,
  onOpenDrawer
}: UseVsCodeBridgeOptions) {
  const onSetThemeRef = useRef(onSetTheme);
  onSetThemeRef.current = onSetTheme;
  const onAskSelectionRef = useRef(onAskSelection);
  onAskSelectionRef.current = onAskSelection;
  const onAttachFilesRef = useRef(onAttachFiles);
  onAttachFilesRef.current = onAttachFiles;
  const onOpenDrawerRef = useRef(onOpenDrawer);
  onOpenDrawerRef.current = onOpenDrawer;

  useEffect(() => {
    if (!isVsCodeEmbed) return;
    document.documentElement.setAttribute("data-embed", "vscode");
    return () => {
      document.documentElement.removeAttribute("data-embed");
      for (const [, cssVar] of HOST_TOKEN_VARS) {
        document.documentElement.style.removeProperty(cssVar);
      }
    };
  }, [isVsCodeEmbed]);

  useEffect(() => {
    if (!isVsCodeEmbed) return;
    function onMessage(event: MessageEvent) {
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

      if (msg.type === "thought-tour:theme") {
        if (msg.theme === "light" || msg.theme === "dark") {
          onSetThemeRef.current(msg.theme);
        }
        const rawTokens =
          msg.tokens && typeof msg.tokens === "object" && !Array.isArray(msg.tokens)
            ? (msg.tokens as Record<string, unknown>)
            : null;
        if (rawTokens) {
          for (const [key, cssVar] of HOST_TOKEN_VARS) {
            const safe = sanitizeHostCssColor(rawTokens[key]);
            if (safe) {
              document.documentElement.style.setProperty(cssVar, safe);
            } else {
              document.documentElement.style.removeProperty(cssVar);
            }
          }
        }
      } else if (msg.type === "thought-tour:ask-selection") {
        const relPath = typeof msg.relPath === "string" ? msg.relPath : "";
        const startLine = typeof msg.startLine === "number" ? msg.startLine : 1;
        const endLine = typeof msg.endLine === "number" ? msg.endLine : startLine;
        const selectedText = typeof msg.selectedText === "string" ? msg.selectedText : "";
        const customPrompt = typeof msg.prompt === "string" ? msg.prompt.trim() : "";
        onAskSelectionRef.current({ relPath, startLine, endLine, selectedText, customPrompt });
      } else if (msg.type === "thought-tour:attach-files") {
        const target = msg.target === "actor" ? "actor" : "narrator";
        const attachments = Array.isArray(msg.attachments) ? (msg.attachments as ChatAttachment[]) : [];
        const prompt = typeof msg.prompt === "string" ? msg.prompt : undefined;
        const openChatTab = msg.openChat !== false;
        if (attachments.length || prompt?.trim()) {
          onAttachFilesRef.current?.(target, attachments, prompt, openChatTab);
        }
      } else if (msg.type === "thought-tour:open-drawer") {
        if (msg.drawer === "import") {
          onOpenDrawerRef.current("dsh");
        } else if (msg.drawer === "config") {
          onOpenDrawerRef.current("config");
        }
      }
    }
    window.addEventListener("message", onMessage);
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "thought-tour:ready" }, "*");
    }
    return () => window.removeEventListener("message", onMessage);
  }, [isVsCodeEmbed]);

  useEffect(() => {
    if (!isVsCodeEmbed || !window.parent || window.parent === window) return;
    if (hoverTarget) {
      const timer = window.setTimeout(() => {
        window.parent.postMessage(
          {
            type: "thought-tour:hover-target",
            relPath: hoverTarget.file,
            line: hoverTarget.line,
            endLine: hoverTarget.endLine ?? hoverTarget.line,
            term: hoverTarget.term
          },
          "*"
        );
      }, 140);
      return () => window.clearTimeout(timer);
    }
    window.parent.postMessage(
      {
        type: "thought-tour:hover-target",
        clear: true,
        fallback: pinnedTarget
          ? {
              relPath: pinnedTarget.file,
              line: pinnedTarget.line,
              endLine: pinnedTarget.endLine ?? pinnedTarget.line,
              term: pinnedTarget.term
            }
          : undefined
      },
      "*"
    );
  }, [hoverTarget, isVsCodeEmbed, pinnedTarget]);

  const focusCodeLocation = useCallback(
    (relPath: string, line?: number, endLine?: number, term?: string) => {
      inspectFile(relPath, line);
      if (isVsCodeEmbed && window.parent && window.parent !== window) {
        window.parent.postMessage(
          { type: "thought-tour:open-file", relPath, line, endLine, term },
          "*"
        );
      } else if (!isVsCodeEmbed && vscodeClients > 0) {
        sendEditorFocus(relPath, line, endLine);
      }
      if (!isVsCodeEmbed && window.matchMedia("(max-width: 760px)").matches) {
        codePaneRef.current?.scrollIntoView({ block: "start" });
      }
    },
    [codePaneRef, inspectFile, isVsCodeEmbed, sendEditorFocus, vscodeClients]
  );

  const requestVsCodeLeftContext = useCallback(
    (target: "narrator" | "actor" = "narrator"): boolean => {
      if (!isVsCodeEmbed || !window.parent || window.parent === window) return false;
      window.parent.postMessage({ type: "thought-tour:capture-left", target }, "*");
      return true;
    },
    [isVsCodeEmbed]
  );

  const openCodeDiff = useCallback(
    (stepIndex?: number, relPath?: string): boolean => {
      if (!isVsCodeEmbed || !window.parent || window.parent === window) return false;
      window.parent.postMessage(
        { type: "thought-tour:open-diff", stepIndex, relPath },
        "*"
      );
      return true;
    },
    [isVsCodeEmbed]
  );

  const requestVsCodePickAttachments = useCallback(
    (target: "narrator" | "actor", kind: "image" | "file" | "any" = "any"): boolean => {
      if (!isVsCodeEmbed || !window.parent || window.parent === window) return false;
      window.parent.postMessage({ type: "thought-tour:pick-attachments", target, kind }, "*");
      return true;
    },
    [isVsCodeEmbed]
  );

  return { focusCodeLocation, openCodeDiff, requestVsCodeLeftContext, requestVsCodePickAttachments };
}
