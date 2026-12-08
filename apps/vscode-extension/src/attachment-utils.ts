import { open, realpath, stat } from "node:fs/promises";
import * as path from "node:path";

export const MAX_EXTENSION_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_EXTENSION_TEXT_BYTES = 160 * 1024;
export const MAX_EXTENSION_TEXT_CHARS = 60_000;

export const SECRET_SEGMENT_RE =
  /^(?:\.(?:git|dsh|claude|codex|gemini|ssh|aws|gnupg)|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;

export const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

export const BINARY_EXT_RE =
  /\.(?:exe|dll|so|dylib|bin|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|mov|avi|mkv|webm|sqlite3?|db|class|jar|pyc|pyo|o|obj|a|lib|ico|icns|bmp|tiff?)$/i;

export function isSensitiveFsPath(fsPath: string): boolean {
  return fsPath.split(/[/\\]/).some((part) => Boolean(part) && SECRET_SEGMENT_RE.test(part));
}

/**
 * Validates that neither the original path nor its resolved realpath points to a sensitive dotfile/key
 * or non-regular file, preventing symlink bypasses when attaching workspace files.
 */
export async function resolveSafeAttachmentPath(fsPath: string): Promise<string> {
  const name = path.basename(fsPath);
  if (isSensitiveFsPath(fsPath)) {
    throw new Error(`出于安全策略，禁止附加敏感文件：${name}`);
  }
  const canonical = await realpath(fsPath);
  if (isSensitiveFsPath(canonical)) {
    throw new Error(`出于安全策略，禁止附加敏感文件：${name}`);
  }
  const info = await stat(canonical);
  if (!info.isFile()) {
    throw new Error(`仅支持将普通文件或图片放入对话附件：${name}`);
  }
  return canonical;
}

/**
 * Reads at most `MAX_EXTENSION_TEXT_BYTES` bytes from a canonical text file and flags truncation accurately
 * whether the cap hit on byte limit or character limit.
 */
export async function readBoundedTextFile(
  canonicalFile: string,
  name: string
): Promise<{ textContent: string; size: number; truncated: boolean }> {
  const handle = await open(canonicalFile, "r");
  let bytesRead = 0;
  let totalSize = 0;
  const buf = Buffer.allocUnsafe(MAX_EXTENSION_TEXT_BYTES);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`仅支持将普通文件放入对话附件：${name}`);
    }
    totalSize = info.size;
    while (bytesRead < MAX_EXTENSION_TEXT_BYTES) {
      const chunk = await handle.read(buf, bytesRead, MAX_EXTENSION_TEXT_BYTES - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
  } finally {
    await handle.close();
  }
  const rawText = buf.subarray(0, bytesRead).toString("utf8");
  if (rawText.includes("\0")) {
    throw new Error(`已跳过二进制文件：${name}`);
  }
  const truncated = totalSize > MAX_EXTENSION_TEXT_BYTES || rawText.length > MAX_EXTENSION_TEXT_CHARS;
  return {
    textContent: rawText.slice(0, MAX_EXTENSION_TEXT_CHARS),
    size: totalSize,
    truncated
  };
}
