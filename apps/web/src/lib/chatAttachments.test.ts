import { describe, expect, it } from "vitest";
import {
  createCodeAttachment,
  formatAttachmentSize,
  isSensitiveAttachmentName,
  MAX_CHAT_ATTACHMENTS,
  mergeAttachments,
  resolveImageMimeType
} from "./chatAttachments.js";

describe("chatAttachments", () => {
  it("resolves supported image MIME types and rejects unsupported extensions", () => {
    expect(resolveImageMimeType({ name: "shot.PNG", type: "" })).toBe("image/png");
    expect(resolveImageMimeType({ name: "photo.jpg", type: "image/jpg" })).toBe("image/jpeg");
    expect(resolveImageMimeType({ name: "diagram.webp", type: "image/webp" })).toBe("image/webp");
    expect(resolveImageMimeType({ name: "anim.gif", type: "image/gif" })).toBe("image/gif");
    expect(resolveImageMimeType({ name: "archive.zip", type: "application/zip" })).toBeNull();
  });

  it("detects sensitive file names and directory segments", () => {
    expect(isSensitiveAttachmentName(".env")).toBe(true);
    expect(isSensitiveAttachmentName("config/.env.production")).toBe(true);
    expect(isSensitiveAttachmentName("certs/server.key")).toBe(true);
    expect(isSensitiveAttachmentName(".git/config")).toBe(true);
    expect(isSensitiveAttachmentName("src/index.ts")).toBe(false);
  });

  it("creates line-range code attachments and formats human sizes", () => {
    const att = createCodeAttachment({
      relPath: "apps\\server\\src\\state.ts",
      startLine: 10,
      endLine: 25,
      textContent: "export const a = 1;",
      source: "left-pane"
    });
    expect(att).toMatchObject({
      kind: "file",
      name: "state.ts",
      relPath: "apps/server/src/state.ts",
      mimeType: "text/plain",
      startLine: 10,
      endLine: 25,
      source: "left-pane",
      textContent: "export const a = 1;"
    });
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2048)).toBe("2.0 KB");
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  it("deduplicates matching attachments and caps total at MAX_CHAT_ATTACHMENTS", () => {
    const first = createCodeAttachment({ relPath: "src/a.ts", startLine: 1, endLine: 10 });
    const dup = createCodeAttachment({ relPath: "src/a.ts", startLine: 1, endLine: 10 });
    const differentSlice = createCodeAttachment({ relPath: "src/a.ts", startLine: 20, endLine: 30 });

    const { next: merged } = mergeAttachments([first], [dup, differentSlice]);
    expect(merged).toHaveLength(2);

    const many = Array.from({ length: 12 }, (_, idx) =>
      createCodeAttachment({ relPath: `src/file-${idx}.ts` })
    );
    const capped = mergeAttachments([], many);
    expect(capped.next).toHaveLength(MAX_CHAT_ATTACHMENTS);
    expect(capped.rejectedCount).toBe(12 - MAX_CHAT_ATTACHMENTS);
  });
});
