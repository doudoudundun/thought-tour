export function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export function isTokenBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_.-]/.test(ch);
}

export function isExactPathLeftBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_.\/-]/.test(ch);
}

export function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function isIdentChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "$"
  );
}

export function hasIdentifierMatch(haystack: string, name: string, minLength = 2): boolean {
  if (!haystack || name.length < minLength) return false;
  let from = 0;
  while (from <= haystack.length - name.length) {
    const idx = haystack.indexOf(name, from);
    if (idx < 0) return false;
    const left = idx > 0 ? haystack[idx - 1] : undefined;
    const right = idx + name.length < haystack.length ? haystack[idx + name.length] : undefined;
    if (!isIdentChar(left) && !isIdentChar(right)) {
      return true;
    }
    from = idx + 1;
  }
  return false;
}
