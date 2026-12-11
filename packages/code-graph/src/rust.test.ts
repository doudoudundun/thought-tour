import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCallHierarchy, scanCodeGraph } from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Rust AST extraction, crate module resolution, and Call Hierarchy", () => {
  it("extracts Rust symbols, mod/use edges, symbolEdges, and multi-hop call hierarchy", async () => {
    const root = await mkdtemp(join(tmpdir(), "tt-rust-graph-"));
    tempDirs.push(root);

    await mkdir(join(root, "src", "net"), { recursive: true });
    await writeFile(
      join(root, "Cargo.toml"),
      `[package]\nname = "demo-engine"\nversion = "0.1.0"\nedition = "2021"\n`,
      "utf8"
    );
    await writeFile(
      join(root, "src", "config.rs"),
      `pub struct AppConfig {
    pub port: u16,
}

impl AppConfig {
    pub fn default_port() -> u16 {
        4318
    }
}

pub fn pick_port(raw: Option<u16>) -> u16 {
    raw.unwrap_or_else(AppConfig::default_port)
}
`,
      "utf8"
    );
    await writeFile(
      join(root, "src", "net", "mod.rs"),
      `use crate::config::{pick_port, AppConfig};

pub fn bind_addr(cfg: &AppConfig) -> String {
    let p = pick_port(Some(cfg.port));
    format!("127.0.0.1:{p}")
}
`,
      "utf8"
    );
    await writeFile(
      join(root, "src", "lib.rs"),
      `mod config;
mod net;

use crate::config::AppConfig;
use crate::net::bind_addr;

pub fn start_server() -> String {
    let cfg = AppConfig { port: 4320 };
    bind_addr(&cfg)
}
`,
      "utf8"
    );

    const graph = await scanCodeGraph(root, { cache: false });
    const configNode = graph.nodes.find((n) => n.id === "src/config.rs");
    const netNode = graph.nodes.find((n) => n.id === "src/net/mod.rs");
    const libNode = graph.nodes.find((n) => n.id === "src/lib.rs");

    expect(configNode?.language).toBe("rust");
    expect(netNode?.language).toBe("rust");
    expect(libNode?.isEntryPoint).toBe(true);

    const configSymNames = configNode?.symbols.map((s) => s.name) ?? [];
    expect(configSymNames).toContain("AppConfig");
    expect(configSymNames).toContain("AppConfig.default_port");
    expect(configSymNames).toContain("pick_port");

    expect(graph.edges.some((e) => e.source === "src/lib.rs" && e.target === "src/config.rs")).toBe(true);
    expect(graph.edges.some((e) => e.source === "src/lib.rs" && e.target === "src/net/mod.rs")).toBe(true);
    expect(graph.edges.some((e) => e.source === "src/net/mod.rs" && e.target === "src/config.rs")).toBe(true);

    // Verify cross-file symbol edges and 2-hop incoming call hierarchy: pick_port <- bind_addr <- start_server
    const hierarchy = computeCallHierarchy(graph, "src/config.rs", "pick_port", { maxDepth: 3 });
    expect(hierarchy.target.symbol).toBe("pick_port");
    expect(hierarchy.incoming.length).toBeGreaterThanOrEqual(1);
    const bindCaller = hierarchy.incoming.find((c) => c.file === "src/net/mod.rs" && c.symbol === "bind_addr");
    expect(bindCaller).toBeDefined();
    expect(bindCaller?.children?.some((c) => c.file === "src/lib.rs" && c.symbol === "start_server")).toBe(true);

    // Verify 2-hop outgoing call hierarchy: start_server -> bind_addr -> pick_port
    const outgoing = computeCallHierarchy(graph, "src/lib.rs", "start_server", { maxDepth: 3 });
    const bindCallee = outgoing.outgoing.find((c) => c.file === "src/net/mod.rs" && c.symbol === "bind_addr");
    expect(bindCallee).toBeDefined();
    expect(bindCallee?.children?.some((c) => c.file === "src/config.rs" && c.symbol === "pick_port")).toBe(true);
  });
});
