import type { ChatAttachment, ChatAttachmentSource } from "@thought-tour/shared";

export const MAX_CHAT_ATTACHMENTS = 8;
export const MAX_IMAGE_DATA_URL_BYTES = 5 * 1024 * 1024;
export const MAX_RAW_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_ATTACHMENT_BYTES = 160 * 1024;
export const MAX_TEXT_ATTACHMENT_CHARS = 60_000;
export const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

const SENSITIVE_ATTACHMENT_NAME_RE =
  /^(?:\.(?:git|dsh|claude|codex|gemini|ssh|aws|gnupg)|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.?secrets?(?:\.ya?ml|\.json|\.toml)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;

const BINARY_EXTENSION_RE =
  /\.(?:exe|dll|so|dylib|bin|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|mov|avi|mkv|webm|sqlite3?|db|class|jar|pyc|pyo|o|obj|a|lib|ico|icns|bmp|tiff?)$/i;

const IMAGE_EXTENSION_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif"
};

function makeAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `att-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `att-${Math.random().toString(36).slice(2, 10)}`;
}

function fileExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

function baseFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function isSensitiveAttachmentName(nameOrPath: string): boolean {
  const normalized = nameOrPath.replace(/\\/g, "/");
  return normalized.split("/").some((part) => Boolean(part) && SENSITIVE_ATTACHMENT_NAME_RE.test(part));
}

export function resolveImageMimeType(file: { name: string; type?: string }): string | null {
  const normalizedType = (file.type ?? "").trim().toLowerCase();
  if (ALLOWED_IMAGE_MIME_TYPES.has(normalizedType)) return normalizedType;
  if (normalizedType === "image/jpg") return "image/jpeg";
  return IMAGE_EXTENSION_MIME[fileExtension(file.name)] ?? null;
}

export function isSupportedImageFile(file: { name: string; type?: string }): boolean {
  return resolveImageMimeType(file) !== null;
}

export function formatAttachmentSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) return "";
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("无法读取图片内容"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片解码失败"));
    img.src = src;
  });
}

export async function compressImageIfNeeded(
  dataUrl: string,
  mimeType: string
): Promise<{ dataUrl: string; mimeType: string }> {
  const normalizedMime = mimeType === "image/jpg" ? "image/jpeg" : mimeType.toLowerCase();
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return { dataUrl, mimeType: normalizedMime };
  }
  if (normalizedMime === "image/gif" && dataUrl.length <= MAX_IMAGE_DATA_URL_BYTES) {
    return { dataUrl, mimeType: normalizedMime };
  }
  try {
    const img = await loadImageElement(dataUrl);
    const maxEdge = 1920;
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    const needsResize = width > maxEdge || height > maxEdge;
    const needsReencode = needsResize || dataUrl.length > 1_500_000;
    if (!needsReencode || !width || !height) {
      return { dataUrl, mimeType: normalizedMime };
    }
    const scale = needsResize ? Math.min(1, maxEdge / Math.max(width, height)) : 1;
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { dataUrl, mimeType: normalizedMime };
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
    const targetMime = normalizedMime === "image/png" ? "image/png" : "image/webp";
    let candidate = canvas.toDataURL(targetMime, 0.86);
    if (candidate.length > MAX_IMAGE_DATA_URL_BYTES) {
      candidate = canvas.toDataURL("image/jpeg", 0.78);
      return { dataUrl: candidate, mimeType: "image/jpeg" };
    }
    return { dataUrl: candidate, mimeType: targetMime };
  } catch {
    return { dataUrl, mimeType: normalizedMime };
  }
}

export async function readBrowserFilesAsAttachments(
  files: FileList | readonly File[],
  source: ChatAttachmentSource = "upload"
): Promise<{ attachments: ChatAttachment[]; warnings: string[] }> {
  const list = Array.from(files);
  const attachments: ChatAttachment[] = [];
  const warnings: string[] = [];

  for (const file of list) {
    const name = file.name?.trim() || (source === "paste" ? "pasted-image.png" : "attachment");
    if (isSensitiveAttachmentName(name)) {
      warnings.push(`已跳过敏感文件：${name}`);
      continue;
    }

    const imageMime = resolveImageMimeType({ name, type: file.type });
    if (imageMime) {
      if (file.size > MAX_RAW_IMAGE_BYTES) {
        warnings.push(`图片过大（超过 10MB）：${name}`);
        continue;
      }
      try {
        const rawUrl = await readBlobAsDataUrl(file);
        const compressed = await compressImageIfNeeded(rawUrl, imageMime);
        if (compressed.dataUrl.length > MAX_IMAGE_DATA_URL_BYTES) {
          warnings.push(`图片压缩后仍过大：${name}`);
          continue;
        }
        attachments.push({
          id: makeAttachmentId(),
          kind: "image",
          name,
          mimeType: compressed.mimeType,
          size: file.size,
          dataUrl: compressed.dataUrl,
          source
        });
      } catch {
        warnings.push(`无法读取图片：${name}`);
      }
      continue;
    }

    if (BINARY_EXTENSION_RE.test(name)) {
      warnings.push(`不支持二进制文件作为文本附件：${name}`);
      continue;
    }

    if (file.size > MAX_TEXT_ATTACHMENT_BYTES) {
      try {
        const slice = file.slice(0, MAX_TEXT_ATTACHMENT_BYTES);
        const rawText = await slice.text();
        if (rawText.includes("\0")) {
          warnings.push(`已跳过二进制文件：${name}`);
          continue;
        }
        attachments.push({
          id: makeAttachmentId(),
          kind: "file",
          name,
          mimeType: file.type || "text/plain",
          size: file.size,
          textContent: rawText.slice(0, MAX_TEXT_ATTACHMENT_CHARS),
          truncated: true,
          source
        });
      } catch {
        warnings.push(`无法读取文件：${name}`);
      }
      continue;
    }

    try {
      const rawText = await file.text();
      if (rawText.includes("\0")) {
        warnings.push(`已跳过二进制文件：${name}`);
        continue;
      }
      const truncated = rawText.length > MAX_TEXT_ATTACHMENT_CHARS;
      attachments.push({
        id: makeAttachmentId(),
        kind: "file",
        name,
        mimeType: file.type || "text/plain",
        size: file.size,
        textContent: truncated ? rawText.slice(0, MAX_TEXT_ATTACHMENT_CHARS) : rawText,
        ...(truncated ? { truncated: true } : {}),
        source
      });
    } catch {
      warnings.push(`无法读取文件：${name}`);
    }
  }

  return { attachments, warnings };
}

export function createCodeAttachment(input: {
  relPath: string;
  textContent?: string;
  startLine?: number;
  endLine?: number;
  mimeType?: string;
  size?: number;
  source?: ChatAttachmentSource;
}): ChatAttachment {
  const normalizedRel = input.relPath.replace(/\\/g, "/");
  const truncated = input.textContent !== undefined && input.textContent.length > MAX_TEXT_ATTACHMENT_CHARS;
  const textContent = input.textContent !== undefined ? input.textContent.slice(0, MAX_TEXT_ATTACHMENT_CHARS) : undefined;
  return {
    id: makeAttachmentId(),
    kind: "file",
    name: baseFileName(normalizedRel) || normalizedRel,
    relPath: normalizedRel,
    mimeType: input.mimeType ?? "text/plain",
    size: input.size ?? (textContent !== undefined ? textContent.length : 0),
    ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
    ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
    ...(textContent !== undefined ? { textContent } : {}),
    ...(truncated ? { truncated: true } : {}),
    source: input.source ?? "workspace"
  };
}

function attachmentKey(att: ChatAttachment): string {
  if (att.kind === "image") {
    return `img:${att.name}:${att.size}:${(att.dataUrl ?? "").slice(0, 96)}`;
  }
  if (att.relPath) {
    return `ws:${att.relPath}:${att.startLine ?? 0}:${att.endLine ?? 0}`;
  }
  return `file:${att.name}:${att.size}:${(att.textContent ?? "").slice(0, 96)}`;
}

export function mergeAttachments(
  current: readonly ChatAttachment[],
  incoming: readonly ChatAttachment[],
  maxCount = MAX_CHAT_ATTACHMENTS
): { next: ChatAttachment[]; rejectedCount: number } {
  const seen = new Set(current.map(attachmentKey));
  const next = [...current];
  let rejectedCount = 0;
  for (const item of incoming) {
    const key = attachmentKey(item);
    if (seen.has(key)) continue;
    if (next.length >= maxCount) {
      rejectedCount += 1;
      continue;
    }
    seen.add(key);
    next.push(item);
  }
  return { next, rejectedCount };
}
