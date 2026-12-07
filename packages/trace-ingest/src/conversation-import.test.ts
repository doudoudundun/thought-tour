import { describe, expect, it } from "vitest";
import type { CodeGraph } from "@thought-tour/shared";
import { parseExternalConversation } from "./conversation-import.js";

const mockGraph: CodeGraph = {
  repoRoot: "/repo",
  repoName: "repo",
  scannedAt: "2026-12-07T00:00:00.000Z",
  totalFiles: 2,
  truncated: false,
  nodes: [
    {
      id: "src/auth/login.ts",
      label: "login.ts",
      moduleId: "src/auth",
      language: "typescript",
      lineCount: 40,
      inDegree: 0,
      outDegree: 0,
      pageRank: 0.5,
      isEntryPoint: true,
      symbols: [],
      x: 0,
      y: 0
    },
    {
      id: "apps/server/src/server.ts",
      label: "server.ts",
      moduleId: "apps/server",
      language: "typescript",
      lineCount: 100,
      inDegree: 0,
      outDegree: 0,
      pageRank: 0.5,
      isEntryPoint: true,
      symbols: [],
      x: 0,
      y: 0
    }
  ],
  edges: [],
  modules: [],
  entryPoints: ["src/auth/login.ts"]
};

describe("parseExternalConversation", () => {
  it("parses Markdown conversations with fenced code and extracts referenced files", () => {
    const md = [
      "# 登录鉴权重构讨论",
      "",
      "## User",
      "帮我检查 src/auth/login.ts 的过期逻辑，后续还要改 apps/server/src/server.ts。",
      "",
      "```ts",
      "## Assistant",
      "// fake heading inside code fence should not split turn",
      "```",
      "",
      "## Assistant",
      "已完成 token 过期校验：",
      "- [x] 检查 src/auth/login.ts refresh token",
      "- [ ] 在 apps/server/src/server.ts 补充速率限制"
    ].join("\n");

    const parsed = parseExternalConversation(md, "auth-chat.md", mockGraph);
    expect(parsed.format).toBe("markdown");
    expect(parsed.title).toBe("登录鉴权重构讨论");
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.messages[0]?.role).toBe("user");
    expect(parsed.messages[0]?.content).toContain("fake heading inside code fence");
    expect(parsed.messages[1]?.role).toBe("assistant");
    expect(parsed.referencedFiles).toContain("src/auth/login.ts");
    expect(parsed.referencedFiles).toContain("apps/server/src/server.ts");
  });

  it("parses Claude Code and Codex JSONL logs", () => {
    const claudeJsonl = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Fix bug in src/auth/login.ts" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Checking token expiry" },
            { type: "text", text: "Need to add unit tests in src/auth/login.ts." }
          ]
        }
      })
    ].join("\n");

    const parsedClaude = parseExternalConversation(claudeJsonl, "session.jsonl", mockGraph);
    expect(parsedClaude.format).toBe("jsonl-claude");
    expect(parsedClaude.messages).toHaveLength(2);
    expect(parsedClaude.messages[1]?.reasoning).toContain("Checking token expiry");

    const codexJsonl = [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Inspect server.ts" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Found race condition in apps/server/src/server.ts." } })
    ].join("\n");

    const parsedCodex = parseExternalConversation(codexJsonl, "rollout-1.jsonl", mockGraph);
    expect(parsedCodex.format).toBe("jsonl-codex");
    expect(parsedCodex.messages).toHaveLength(2);
    expect(parsedCodex.messages[1]?.content).toContain("apps/server/src/server.ts");
  });

  it("parses ChatGPT/generic JSON and plain text conversations", () => {
    const jsonChat = JSON.stringify({
      title: "API 拆分计划",
      messages: [
        { role: "user", content: "拆出 /api/handoff" },
        { role: "assistant", content: "好，接下来补写前端抽屉与单元测试。" }
      ]
    });
    const parsedJson = parseExternalConversation(jsonChat, "export.json");
    expect(parsedJson.format).toBe("json-chat");
    expect(parsedJson.title).toBe("API 拆分计划");
    expect(parsedJson.messages).toHaveLength(2);

    const txt = "我：把遗留的 TODO 收尾\nAI：收到，需要先处理错误处理。";
    const parsedTxt = parseExternalConversation(txt, "notes.txt");
    expect(parsedTxt.format).toBe("plain-text");
    expect(parsedTxt.messages).toHaveLength(2);
    expect(parsedTxt.messages[0]?.role).toBe("user");
    expect(parsedTxt.messages[1]?.role).toBe("assistant");
  });
});
