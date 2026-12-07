import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { createMcpToolProvider, type McpProviderOptions } from "./tools.js";

const SUPPORTED_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rpcResult(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
}

function rpcError(id: unknown, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n";
}

export interface StdioMcpServerOptions extends McpProviderOptions {
  input?: Readable;
  output?: Writable;
}

/**
 * Starts a newline-delimited JSON-RPC 2.0 Model Context Protocol stdio server over
 * injectable streams (never emitting non-protocol output to stdout).
 */
export function startMcpStdioServer(options: StdioMcpServerOptions) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const provider = createMcpToolProvider(options);

  const rl = createInterface({ input, crlfDelay: Infinity });
  let closed = false;

  async function dispatch(req: JsonRpcRequest): Promise<void> {
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      if (req.id !== undefined) {
        output.write(rpcError(req.id ?? null, -32600, "Invalid JSON-RPC request"));
      }
      return;
    }

    const id = req.id;
    const hasId = id !== undefined && id !== null;
    const params = isObject(req.params) ? req.params : {};

    try {
      switch (req.method) {
        case "notifications/initialized":
        case "notifications/cancelled":
          return;

        case "initialize": {
          const clientVer = typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
          const protocolVersion = SUPPORTED_VERSIONS.has(clientVer) ? clientVer : "2024-11-05";
          if (hasId) {
            output.write(
              rpcResult(id, {
                protocolVersion,
                capabilities: {
                  tools: { listChanged: false },
                  resources: { listChanged: false }
                },
                serverInfo: { name: "thought-tour-mcp", version: "0.1.0" }
              })
            );
          }
          return;
        }

        case "ping": {
          if (hasId) output.write(rpcResult(id, {}));
          return;
        }

        case "tools/list": {
          if (hasId) output.write(rpcResult(id, { tools: provider.tools }));
          return;
        }

        case "tools/call": {
          const name = typeof params.name === "string" ? params.name : "";
          if (!name || !provider.hasTool(name)) {
            if (hasId) output.write(rpcError(id, -32602, `Unknown MCP tool: ${name || "(empty)"}`));
            return;
          }
          try {
            const result = await provider.callTool(name, params.arguments);
            if (hasId) output.write(rpcResult(id, result));
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Tool invocation failed";
            if (hasId) {
              output.write(
                rpcResult(id, {
                  isError: true,
                  content: [{ type: "text", text: msg }]
                })
              );
            }
          }
          return;
        }

        case "resources/list": {
          if (hasId) output.write(rpcResult(id, { resources: provider.resources }));
          return;
        }

        case "resources/read": {
          const uri = typeof params.uri === "string" ? params.uri : "";
          if (!uri) {
            if (hasId) output.write(rpcError(id, -32602, "Resource URI is required"));
            return;
          }
          try {
            const item = await provider.readResource(uri);
            if (hasId) output.write(rpcResult(id, { contents: [item] }));
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Resource not found";
            if (hasId) output.write(rpcError(id, -32602, msg));
          }
          return;
        }

        default: {
          if (hasId) output.write(rpcError(id, -32601, `Method not found: ${req.method}`));
        }
      }
    } catch (error) {
      if (hasId) {
        const message = error instanceof Error ? error.message : "Internal MCP server error";
        output.write(rpcError(id, -32603, message));
      }
    }
  }

  let chain = Promise.resolve();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed || closed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      output.write(rpcError(null, -32700, "Parse error"));
      return;
    }
    chain = chain.then(() => dispatch(parsed)).catch(() => undefined);
  });

  const done = new Promise<void>((resolve) => {
    rl.on("close", () => {
      closed = true;
      void chain.finally(() => resolve());
    });
  });

  return {
    done,
    close() {
      closed = true;
      rl.close();
    }
  };
}
