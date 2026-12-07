/** Format a byte size into compact B / KB / MB text. */
export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Format an ISO or date timestamp into concise relative Chinese labels. */
export function formatRelativeTime(isoOrDate: string, nowMs = Date.now()): string {
  const raw = isoOrDate.trim();
  if (!raw) return "";
  const date = new Date(raw);
  const ts = date.getTime();
  if (Number.isNaN(ts)) return raw;

  const diffMs = nowMs - ts;
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs >= 0 && diffMs < 6 * 3_600_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`;

  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (diffMs >= 0 && sameDay) return `${Math.floor(diffMs / 3_600_000)} 小时前`;

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (isYesterday) return `昨天 ${hhmm}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${hhmm}`;
  }
  return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/** Normalize a filesystem path for reliable cross-format comparison. */
export function normalizePath(fullPath: string): string {
  const unified = fullPath.trim().replace(/\\/g, "/");
  if (!unified || unified === "/") return unified;
  if (/^[A-Za-z]:\/+$/.test(unified)) return unified.slice(0, 3);
  return unified.replace(/\/+$/, "");
}

/**
 * Split a repository or working directory path into its highlighted folder name
 * and a compact parent trail with home-directory and depth shortening.
 */
export function splitCompactPath(fullPath: string): { name: string; parent: string } {
  const normalized = normalizePath(fullPath);
  if (!normalized) return { name: "", parent: "" };

  const collapsed = normalized
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/i, "~");

  if (collapsed === "/" || collapsed === "~" || /^[A-Za-z]:\/$/.test(collapsed)) {
    return { name: collapsed, parent: "" };
  }

  const lastSlash = collapsed.lastIndexOf("/");
  if (lastSlash < 0) return { name: collapsed, parent: "" };

  const name = collapsed.slice(lastSlash + 1);
  const rawParent = lastSlash === 0 ? "/" : collapsed.slice(0, lastSlash);

  if (rawParent === "/" || rawParent === "~" || /^[A-Za-z]:$/.test(rawParent)) {
    return {
      name,
      parent: /^[A-Za-z]:$/.test(rawParent) ? `${rawParent}/` : rawParent
    };
  }

  if (rawParent.startsWith("~/")) {
    const subParts = rawParent.slice(2).split("/").filter(Boolean);
    const parent =
      subParts.length > 2 ? `~/…/${subParts.slice(-2).join("/")}` : rawParent;
    return { name, parent };
  }

  const parts = rawParent.split("/").filter(Boolean);
  if (parts.length > 2) {
    return { name, parent: `…/${parts.slice(-2).join("/")}` };
  }
  return { name, parent: rawParent };
}

/** Format a context window size into compact K / M tokens, or null if absent. */
export function formatContextWindow(tokens?: number): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  if (tokens >= 1_000_000) {
    const m = (tokens / 1_000_000).toFixed(1).replace(/\.0$/, "");
    return `${m}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${Math.round(tokens)}`;
}

/** Strip URL scheme and trailing slashes to show concise provider endpoint text. */
export function formatHost(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.host}${path}`;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  }
}

/** Format CLI arguments into space-separated text, quoting arguments containing spaces or quotes. */
export function formatArgsText(args: readonly string[]): string {
  return args
    .filter((arg) => arg.length > 0)
    .map((arg) => {
      if (!/[\s"']/.test(arg)) return arg;
      const escaped = arg
        .replace(/(\\*)"/g, '$1$1\\"')
        .replace(/(\\+)$/, "$1$1");
      return `"${escaped}"`;
    })
    .join(" ");
}

/** Split CLI argument text on whitespace while honoring quotes and preserving Windows backslashes. */
export function splitArgsText(raw: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === "\\") {
        let j = i;
        while (j < raw.length && raw[j] === "\\") j += 1;
        const count = j - i;
        if (raw[j] === '"') {
          current += "\\".repeat(Math.floor(count / 2));
          if (count % 2 === 1) {
            current += '"';
            i = j + 1;
          } else {
            i = j;
          }
        } else {
          current += "\\".repeat(count);
          i = j;
        }
        continue;
      }
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        result.push(current);
        current = "";
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (current.length > 0) {
    result.push(current);
  }
  return result;
}
