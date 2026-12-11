import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReleaseCheckResponse } from "@thought-tour/shared";

const DEFAULT_REPO = "doudoudundun/thought-tour";
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4_000;

let cachedCheck: { expiresAt: number; payload: ReleaseCheckResponse } | null = null;

function parseSemver(raw: string): [number, number, number, string] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ""];
}

/** Returns true strictly when `latest` represents a newer semver release than `current`. */
export function isNewerSemver(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  // Stable release beats pre-release of the same X.Y.Z
  if (!a[3] && b[3]) return true;
  if (a[3] && !b[3]) return false;
  return a[3] > b[3];
}

export function resolveCurrentAppVersion(): string {
  const fromEnv = process.env.THOUGHT_TOUR_APP_VERSION?.trim();
  if (fromEnv) return fromEnv.replace(/^v/i, "");
  try {
    const dir = typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));
    for (const rel of ["../package.json", "../../package.json", "../../../package.json"]) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, rel), "utf8")) as { version?: unknown };
        if (typeof parsed.version === "string" && parsed.version.trim()) {
          return parsed.version.trim();
        }
      } catch {
        // continue searching
      }
    }
  } catch {
    // ignore
  }
  return "0.1.1";
}

export async function checkLatestRelease(options: {
  force?: boolean;
  repo?: string;
  fetcher?: typeof fetch;
} = {}): Promise<ReleaseCheckResponse> {
  const currentVersion = resolveCurrentAppVersion();
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();

  if (
    process.env.THOUGHT_TOUR_DISABLE_UPDATE_CHECK === "1" ||
    (!options.fetcher && (process.env.NODE_ENV === "test" || Boolean(process.env.VITEST)))
  ) {
    return { currentVersion, hasUpdate: false, checkedAt };
  }

  if (!options.force && cachedCheck && cachedCheck.expiresAt > now) {
    return cachedCheck.payload;
  }

  const repo = options.repo ?? DEFAULT_REPO;
  const fetchImpl = options.fetcher ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timer.unref?.();

  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: controller.signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `ThoughtTour/${currentVersion}`
      }
    });
    if (!res.ok) {
      const fallback: ReleaseCheckResponse = {
        currentVersion,
        hasUpdate: false,
        checkedAt,
        error: `HTTP ${res.status}`
      };
      cachedCheck = { expiresAt: now + 30 * 60 * 1000, payload: fallback };
      return fallback;
    }
    const data = (await res.json()) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      draft?: boolean;
      prerelease?: boolean;
    };
    const latestTag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
    const latestVersion = latestTag.replace(/^v/i, "");
    const hasUpdate = Boolean(
      latestVersion && !data.draft && !data.prerelease && isNewerSemver(latestVersion, currentVersion)
    );
    const payload: ReleaseCheckResponse = {
      currentVersion,
      ...(latestVersion ? { latestVersion } : {}),
      hasUpdate,
      ...(typeof data.html_url === "string" && /^https:\/\/github\.com\//.test(data.html_url)
        ? { releaseUrl: data.html_url }
        : {}),
      ...(typeof data.published_at === "string" ? { publishedAt: data.published_at } : {}),
      checkedAt
    };
    cachedCheck = { expiresAt: now + CACHE_TTL_MS, payload };
    return payload;
  } catch {
    const fallback: ReleaseCheckResponse = {
      currentVersion,
      hasUpdate: false,
      checkedAt
    };
    cachedCheck = { expiresAt: now + 30 * 60 * 1000, payload: fallback };
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export function resetReleaseCheckCache(): void {
  cachedCheck = null;
}
