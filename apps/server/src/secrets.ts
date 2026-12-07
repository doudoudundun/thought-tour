import type { DualModelConfig } from "@thought-tour/shared";

/**
 * Stores discovered API secrets and header credentials so every HTTP/WS payload,
 * log line, and streamed chat delta is deterministically redacted before leaving memory.
 */
export class SecretVault {
  private readonly sensitive = new Set<string>();
  private redactPattern?: RegExp;

  add(values: Iterable<string>): void {
    let changed = false;
    for (const value of values) {
      if (value && !this.sensitive.has(value)) {
        this.sensitive.add(value);
        changed = true;
      }
    }
    if (changed) {
      const literals = [...this.sensitive]
        .sort((a, b) => b.length - a.length)
        .map((value) => value.replace(/[.*+?^$|{}()[\]\\]/g, "\\$&"));
      this.redactPattern = new RegExp(literals.join("|"), "g");
    }
  }

  addConfig(config: DualModelConfig): void {
    for (const endpoint of [config.actor, config.narrator]) {
      this.add([endpoint.apiKey, ...Object.values(endpoint.headers ?? {})]);
    }
  }

  readonly redact = (value: string): string =>
    this.redactPattern ? value.replace(this.redactPattern, "[redacted]") : value;

  safe<T>(value: T): T {
    if (typeof value === "string") return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((part) => this.safe(part)) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([key, part]) => [
          this.sensitive.has(key) ? "[redacted]" : key,
          this.safe(part)
        ])
      ) as T;
    }
    return value;
  }

  redactStreamChunk(value: string): { clean: string; tail: string } {
    let start = value.length;
    // A credential can be split across arbitrary provider deltas.
    for (const secret of this.sensitive) {
      for (let candidate = Math.max(0, value.length - secret.length + 1); candidate < start; candidate++) {
        if (secret.startsWith(value.slice(candidate))) {
          start = candidate;
          break;
        }
      }
    }
    if (start < value.length && this.redactPattern) {
      for (const match of value.matchAll(this.redactPattern)) {
        if (match.index < start && match.index + match[0].length > start) {
          start = match.index;
          break;
        }
      }
    }
    return { clean: this.redact(value.slice(0, start)), tail: value.slice(start) };
  }
}
