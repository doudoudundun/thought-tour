import { describe, expect, it } from "vitest";
import { captureSessionRequest } from "./sessionRequest.js";

describe("session request scope", () => {
  it("discards a delayed response after switching windows even when the session id matches", async () => {
    const epoch = { current: 0 };
    const sessionId = { current: "shared-id" };
    const request = captureSessionRequest(epoch, sessionId);
    let resolve!: (value: string) => void;
    const response = new Promise<string>((accept) => { resolve = accept; });
    let visibleValue = "new window";
    const apply = response.then((value) => {
      if (request.isCurrent()) visibleValue = value;
    });
    epoch.current++;
    resolve("old window");
    await apply;
    expect(visibleValue).toBe("new window");
  });

  it("allows the handoff's own session transition and rejects a different active session", () => {
    const epoch = { current: 0 };
    const sessionId = { current: "previous" };
    const request = captureSessionRequest(epoch, sessionId);
    sessionId.current = "unrelated";
    expect(request.isCurrent()).toBe(false);
    expect(request.isCurrent("handoff")).toBe(false);
    sessionId.current = "handoff";
    expect(request.isCurrent("handoff")).toBe(true);
    epoch.current++;
    expect(request.isCurrent("handoff")).toBe(false);
  });
});
