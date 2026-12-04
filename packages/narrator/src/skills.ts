import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { DissectionSkillSummary } from "@thought-tour/shared";

export interface DissectionSkill extends DissectionSkillSummary {
  instructions: string;
}

export const DEFAULT_DISSECTION_SKILL_ID = "intent-dissector";
const MAX_SKILL_BYTES = 64 * 1024;

const BUILTINS: readonly DissectionSkill[] = [
  {
    id: DEFAULT_DISSECTION_SKILL_ID,
    name: "意图拆解",
    description: "梳理模型的总目标、阶段动机、推理转折与排除的假设。",
    suggestedQuestions: ["之前的模型整体想解决什么问题？", "为什么当前这一步要看这个文件？", "模型在哪些地方换过思路？"],
    instructions: "Reconstruct the session goal and how it changed. Explain what each phase was trying to verify, what evidence was found, and which hypotheses were discarded. Cite observed files and steps.",
    source: "builtin"
  },
  {
    id: "architecture-tour",
    name: "架构导览",
    description: "梳理入口、模块职责和依赖关系。",
    suggestedQuestions: ["入口在哪里？", "这些模块如何协作？"],
    instructions: "Trace entry points, module boundaries, interfaces, and dependencies. Distinguish observed architecture from inferred relationships and cite files.",
    source: "builtin"
  },
  {
    id: "bug-forensics",
    name: "故障取证",
    description: "按证据梳理故障假设、验证过程和可能的根因。",
    suggestedQuestions: ["哪些线索支持这个判断？", "哪些故障假设已经被排除？"],
    instructions: "Build an evidence timeline. Distinguish symptoms, hypotheses, confirmed findings, and remaining uncertainty. Cite observations and discarded hypotheses.",
    source: "builtin"
  },
  {
    id: "change-impact",
    name: "变更影响分析",
    description: "分析变更涉及的调用者、依赖和验证范围。",
    suggestedQuestions: ["哪些文件受这次变更影响？", "应重点验证哪些调用路径？"],
    instructions: "Identify direct changes, affected callers and contracts, and relevant checks. Separate observed edits from proposals and inferred downstream impact.",
    source: "builtin"
  }
];

function scalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const quoted = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(value);
    const parsed: unknown = JSON.parse(quoted?.[1] ?? "");
    if (typeof parsed !== "string") throw new Error("Expected a quoted string");
    return parsed;
  }
  if (value.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
    if (!quoted) throw new Error("Invalid quoted string");
    return quoted[1].replace(/''/g, "'");
  }
  if (/^[&*!>\[{|]/.test(value)) throw new Error("Unsupported frontmatter value");
  return value.replace(/\s+#.*$/, "").trim();
}

function flowQuestions(raw: string): string[] | undefined {
  const match = /^\[([\s\S]*)\](?:\s+#.*)?$/.exec(raw);
  if (!match) return;
  const items: string[] = [];
  let rest = match[1].trim();
  while (rest) {
    const item = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,'"[\]]+)\s*(,|$)/.exec(rest);
    if (!item) return;
    const question = scalar(item[1]);
    if (!question) return;
    items.push(question);
    rest = rest.slice(item[0].length).trimStart();
  }
  return items;
}

function parseSkill(markdown: string, filePath: string): DissectionSkill | undefined {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(markdown);
  if (!match) return;
  const fields = new Map<string, string>();
  const suggestedQuestions: string[] = [];
  let inQuestions = false;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const item = /^[ \t]*-\s+(.+)$/.exec(line);
    if (inQuestions && item) {
      const question = scalar(item[1]);
      if (!question) return;
      suggestedQuestions.push(question);
      continue;
    }
    const entry = /^(id|name|description|suggestedQuestions):[ \t]*(.*)$/.exec(line);
    if (!entry || fields.has(entry[1])) return;
    const [, key, raw] = entry;
    inQuestions = key === "suggestedQuestions";
    if (inQuestions) {
      if (raw.startsWith("[")) {
        const items = flowQuestions(raw);
        if (!items) return;
        suggestedQuestions.push(...items);
        inQuestions = false;
      } else if (scalar(raw)) return;
      fields.set(key, "");
    } else fields.set(key, scalar(raw));
  }
  const id = fields.get("id");
  const name = fields.get("name");
  const description = fields.get("description");
  const instructions = match[2].trim();
  if (!id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !name || !description || !instructions) return;
  return { id, name, description, suggestedQuestions, instructions, source: "file", filePath };
}

async function readSkill(filePath: string): Promise<DissectionSkill | undefined> {
  try {
    const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_SKILL_BYTES) return;
      const bytes = Buffer.alloc(MAX_SKILL_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length <= MAX_SKILL_BYTES) return parseSkill(bytes.toString("utf8", 0, length), filePath);
    } finally {
      await file.close();
    }
  } catch {
    // A malformed or unreadable skill does not disable the others.
  }
}

export async function loadDissectionSkills(skillsDir?: string, extraDirs: readonly string[] = []): Promise<DissectionSkill[]> {
  const skills = new Map(BUILTINS.map((skill) => [skill.id, structuredClone(skill)]));
  for (const path of [...(skillsDir ? [skillsDir] : []), ...extraDirs]) {
    const directory = resolve(path);
    const info = await lstat(directory).catch(() => undefined);
    const entries = info?.isDirectory() ? await readdir(directory, { withFileTypes: true }).catch(() => []) : [];
    const loaded = new Set<string>();
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const skill = await readSkill(resolve(directory, entry.name));
      if (!skill || loaded.has(skill.id)) continue;
      loaded.add(skill.id);
      skills.set(skill.id, skill);
    }
  }
  return [...skills.values()];
}

export function resolveDissectionSkill(skills: readonly DissectionSkill[], skillId?: string): DissectionSkill {
  return skills.find((skill) => skill.id === skillId)
    ?? skills.find((skill) => skill.id === DEFAULT_DISSECTION_SKILL_ID)
    ?? structuredClone(BUILTINS[0]);
}
