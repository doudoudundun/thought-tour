import type { WorkspaceWindowSummary } from "@thought-tour/shared";
import { getActiveWindowId, WINDOW_ID_HEADER } from "./windowContext.js";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly windowId?: string;
  readonly sessionId?: string;
  readonly window?: WorkspaceWindowSummary;

  constructor(
    message: string,
    status: number,
    details?: {
      code?: string;
      windowId?: string;
      sessionId?: string;
      window?: WorkspaceWindowSummary;
    }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = details?.code;
    this.windowId = details?.windowId;
    this.sessionId = details?.sessionId;
    this.window = details?.window;
  }
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!headers.has(WINDOW_ID_HEADER)) {
    headers.set(WINDOW_ID_HEADER, getActiveWindowId());
  }
  const resp = await fetch(url, {
    ...init,
    headers
  });
  const data = (await resp.json().catch(() => ({}))) as T & {
    error?: string;
    code?: string;
    windowId?: string;
    sessionId?: string;
    window?: WorkspaceWindowSummary;
  };
  if (!resp.ok) {
    throw new ApiError(data.error || `请求失败 (${resp.status})`, resp.status, {
      code: typeof data.code === "string" ? data.code : undefined,
      windowId: typeof data.windowId === "string" ? data.windowId : undefined,
      sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
      window: data.window
    });
  }
  return data;
}
