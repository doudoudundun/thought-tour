import type {
  AcpPermissionMode,
  ChatMessage,
  CodeGraph,
  DissectionSkillSummary,
  ModelApiStyle,
  ReasoningEffort,
  TourSession,
  TourStep,
  WorkspaceFileEntry
} from "@thought-tour/shared";

export type ActorRunMode = "auto" | "acp-agent" | "open-cot-api" | "local-guided";

export interface PickRepoResult {
  path: string | null;
  fallbackRequired?: boolean;
  reason?: string;
}

export interface ConfigUpdatePayload {
  actor?: {
    source: "dsh" | "manual" | "acp";
    dshProviderId?: string;
    acpAgentId?: string;
    acpCommand?: string;
    acpArgs?: string[];
    acpPermissionMode?: AcpPermissionMode;
    apiStyle?: ModelApiStyle;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  narrator?: {
    enabled?: boolean;
    language?: "zh" | "en";
    source?: "dsh" | "manual" | "acp";
    dshProviderId?: string;
    acpAgentId?: string;
    acpCommand?: string;
    acpArgs?: string[];
    acpPermissionMode?: AcpPermissionMode;
    apiStyle?: ModelApiStyle;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    stepReasoningEffort?: ReasoningEffort | "";
    stepModel?: string;
    autoEffortByStep?: boolean;
  };
}

export interface FetchProviderModelsPayload {
  source: "dsh" | "manual" | "acp";
  dshProviderId?: string;
  acpAgentId?: string;
  acpCommand?: string;
  acpArgs?: string[];
  baseUrl?: string;
  apiKey?: string;
  apiStyle?: ModelApiStyle;
  role?: "actor" | "narrator";
}

export const DEFAULT_SKILLS: DissectionSkillSummary[] = [
  {
    id: "intent-dissector",
    name: "意图拆解",
    description: "解析先前模型想干什么、阶段脉络与思维转折",
    source: "builtin",
    suggestedQuestions: [
      "之前的模型整体想解决什么问题？",
      "为什么当前这一步要看这个文件？",
      "模型在探索过程中走过哪些弯路或换过几次思路？"
    ]
  }
];

export function upsertChatMessage(
  existing: ChatMessage[] | undefined,
  incoming: ChatMessage
): ChatMessage[] {
  const base = (existing ?? []).filter((m) => !m.id.startsWith("optimistic:"));
  const idx = base.findIndex((m) => m.id === incoming.id);
  if (idx >= 0) {
    return base.map((m, i) => (i === idx ? incoming : m));
  }
  return [...base, incoming];
}

export function mergeMessageLists(
  prevList?: ChatMessage[],
  incList?: ChatMessage[]
): ChatMessage[] | undefined {
  if (!incList) return prevList;
  if (!prevList) return incList;
  if (prevList.length > incList.length) return prevList;
  const prevById = new Map(prevList.map((m) => [m.id, m]));
  return incList.map((inc) => {
    const old = prevById.get(inc.id);
    if (!old) return inc;
    if (inc.status === "pending" && old.status === "pending") {
      return {
        ...inc,
        content: old.content.length > inc.content.length ? old.content : inc.content,
        reasoning:
          (old.reasoning?.length ?? 0) > (inc.reasoning?.length ?? 0)
            ? old.reasoning
            : inc.reasoning,
        toolTraces:
          (old.toolTraces?.length ?? 0) >= (inc.toolTraces?.length ?? 0)
            ? old.toolTraces
            : inc.toolTraces
      };
    }
    return old.status !== "pending" && inc.status === "pending" ? old : inc;
  });
}

export function mergeIncomingSteps(prevSteps: TourStep[], incoming: readonly TourStep[]): TourStep[] {
  if (!incoming.length) return prevSteps;
  const nextSteps = [...prevSteps];
  const indexById = new Map(nextSteps.map((s, idx) => [s.id, idx]));
  for (const step of incoming) {
    const existingIdx = indexById.get(step.id);
    if (existingIdx !== undefined) {
      nextSteps[existingIdx] = step;
    } else {
      indexById.set(step.id, nextSteps.length);
      nextSteps.push(step);
    }
  }
  return nextSteps;
}

export function mergeSessionFromHttp(
  prev: TourSession | null,
  incoming: TourSession
): TourSession {
  if (!prev || prev.id !== incoming.id) return incoming;
  return {
    ...incoming,
    steps: incoming.steps.length >= prev.steps.length ? incoming.steps : prev.steps,
    actorMessages: mergeMessageLists(prev.actorMessages, incoming.actorMessages),
    narratorMessages: mergeMessageLists(prev.narratorMessages, incoming.narratorMessages),
    dossier: incoming.dossier ?? prev.dossier,
    telemetry: incoming.telemetry ?? prev.telemetry,
    forkOrigin: incoming.forkOrigin ?? prev.forkOrigin
  };
}

export function synthesizeWorkspaceFiles(graph: CodeGraph | null): WorkspaceFileEntry[] {
  if (!graph) return [];
  return [...graph.nodes]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((node) => {
      const slash = node.id.lastIndexOf("/");
      return {
        relPath: node.id,
        name: slash >= 0 ? node.id.slice(slash + 1) : node.id,
        dir: slash >= 0 ? node.id.slice(0, slash) : ".",
        language: node.language,
        size: node.lineCount * 32,
        inGraph: true,
        lineCount: node.lineCount,
        isEntryPoint: node.isEntryPoint
      };
    });
}
