import { describe, expect, it } from "vitest";
import {
  formatArgsText,
  formatBytes,
  formatContextWindow,
  formatHost,
  formatRelativeTime,
  normalizePath,
  splitArgsText,
  splitCompactPath
} from "./drawerFormat.js";

describe("drawerFormat", () => {
  it("formats byte counts across B / KB / MB bounds", () => {
    expect(formatBytes(-5)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(2.5 * 1024 * 1024)).toBe("2.50 MB");
  });

  it("formats relative timestamps accurately and handles invalid inputs", () => {
    const now = new Date(2026, 11, 5, 18, 30, 0).getTime();

    expect(formatRelativeTime("", now)).toBe("");
    expect(formatRelativeTime("not-a-date", now)).toBe("not-a-date");
    expect(formatRelativeTime(new Date(now - 20_000).toISOString(), now)).toBe("刚刚");
    expect(formatRelativeTime(new Date(now - 7 * 60_000).toISOString(), now)).toBe("7 分钟前");
    expect(formatRelativeTime(new Date(now - 3 * 3_600_000).toISOString(), now)).toBe("3 小时前");

    const sameDayMorning = new Date(2026, 11, 5, 9, 15, 0).toISOString();
    expect(formatRelativeTime(sameDayMorning, now)).toBe("9 小时前");

    const yesterday = new Date(2026, 11, 4, 21, 5, 0).toISOString();
    expect(formatRelativeTime(yesterday, now)).toBe("昨天 21:05");

    const earlierThisYear = new Date(2026, 9, 8, 7, 4, 0).toISOString();
    expect(formatRelativeTime(earlierThisYear, now)).toBe("10/08 07:04");

    const lastYear = new Date(2025, 4, 19, 12, 0, 0).toISOString();
    expect(formatRelativeTime(lastYear, now)).toBe("2025/05/19");
  });

  it("splits and compacts POSIX, Windows, home-dir, and deep paths", () => {
    expect(normalizePath("/Users/dev/repo/")).toBe("/Users/dev/repo");
    expect(normalizePath("C:\\Users\\dev\\repo\\")).toBe("C:/Users/dev/repo");

    expect(splitCompactPath("/Users/dev/Code/GitHub/thought-tour/")).toEqual({
      name: "thought-tour",
      parent: "~/Code/GitHub"
    });
    expect(splitCompactPath("/Users/dev/Work/Org/Team/Sub/thought-tour")).toEqual({
      name: "thought-tour",
      parent: "~/…/Team/Sub"
    });
    expect(splitCompactPath("/home/alice/project")).toEqual({
      name: "project",
      parent: "~"
    });
    expect(splitCompactPath("/var/opt/apps/services/worker")).toEqual({
      name: "worker",
      parent: "…/apps/services"
    });
    expect(splitCompactPath("/repo")).toEqual({
      name: "repo",
      parent: "/"
    });
    expect(splitCompactPath("/")).toEqual({ name: "/", parent: "" });
    expect(splitCompactPath("C:\\Users\\bob\\Dev\\One\\Two\\app")).toEqual({
      name: "app",
      parent: "~/…/One/Two"
    });
  });

  it("formats token context windows and strips URL schemes", () => {
    expect(formatContextWindow(undefined)).toBeNull();
    expect(formatContextWindow(0)).toBeNull();
    expect(formatContextWindow(128_000)).toBe("128K");
    expect(formatContextWindow(200_000)).toBe("200K");
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(1_500_000)).toBe("1.5M");

    expect(formatHost("https://api.deepseek.com/v1/")).toBe("api.deepseek.com/v1");
    expect(formatHost("https://api.openai.com/")).toBe("api.openai.com");
    expect(formatHost("http://localhost:4318/custom/")).toBe("localhost:4318/custom");
    expect(formatHost("not a valid url/")).toBe("not a valid url");
  });

  it("round-trips CLI args including spaces, quotes, and Windows backslash paths", () => {
    const plain = ["--profile", "acp", "--verbose"];
    expect(formatArgsText(plain)).toBe("--profile acp --verbose");
    expect(splitArgsText(formatArgsText(plain))).toEqual(plain);

    const macSpacePath = [
      "acp",
      "--gemini-dir",
      "/Users/Alice Smith/Library/Application Support/T3/antigravity",
      "--app-data-dir",
      "antigravity-acp"
    ];
    const macFormatted = formatArgsText(macSpacePath);
    expect(macFormatted).toBe(
      'acp --gemini-dir "/Users/Alice Smith/Library/Application Support/T3/antigravity" --app-data-dir antigravity-acp'
    );
    expect(splitArgsText(macFormatted)).toEqual(macSpacePath);

    const winPaths = [
      "--dir",
      "C:\\Program Files\\T3 Code\\antigravity\\",
      "\\\\server\\share name\\cfg",
      'say "hi"'
    ];
    expect(splitArgsText(formatArgsText(winPaths))).toEqual(winPaths);
    expect(splitArgsText("  '--config=my file.json'  \"C:\\Users\\Bob\\dir\"  ")).toEqual([
      "--config=my file.json",
      "C:\\Users\\Bob\\dir"
    ]);
  });
});
