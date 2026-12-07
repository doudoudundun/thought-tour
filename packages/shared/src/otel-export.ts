import { estimateCallCostUsd, lookupModelPricing } from "./pricing.js";
import type {
  OtelAttributeValue,
  OtelExportTraceServiceRequest,
  OtelKeyValue,
  OtelSpan,
  TourSession
} from "./types.js";

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // Xorshift mix to improve bit dispersion across consecutive seeds.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function toHex32(n: number): string {
  return (n >>> 0).toString(16).padStart(8, "0");
}

/** Derives a deterministic non-zero 32-hex W3C Trace ID. */
export function deriveTraceId(seed: string): string {
  const s = seed || "thought-tour-trace";
  const parts = [
    fnv1a32(`t0:${s}`, 0x811c9dc5),
    fnv1a32(`t1:${s}`, 0x9e3779b9),
    fnv1a32(`t2:${s}`, 0x85ebca6b),
    fnv1a32(`t3:${s}`, 0xc2b2ae35)
  ];
  const hex = parts.map(toHex32).join("");
  return /^0+$/.test(hex) ? `00000001${hex.slice(8)}` : hex;
}

/** Derives a deterministic non-zero 16-hex W3C Span ID. */
export function deriveSpanId(seed: string): string {
  const s = seed || "thought-tour-span";
  let hi = fnv1a32(`s0:${s}`, 0x811c9dc5);
  const lo = fnv1a32(`s1:${s}`, 0x9e3779b9);
  if (hi === 0 && lo === 0) hi = 1;
  return toHex32(hi) + toHex32(lo);
}

/** Infers the OTel `gen_ai.system` identifier from a model ID. */
export function inferGenAiSystem(model?: string): string {
  const m = (model ?? "").trim().toLowerCase();
  if (!m) return "openai_compatible";
  const { entry, matched } = lookupModelPricing(m);
  if (matched) return entry.provider;
  if (m.includes("gpt") || /^o[134](?:-|$)/.test(m)) return "openai";
  if (m.includes("claude")) return "anthropic";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("gemini")) return "google";
  if (m.includes("qwen")) return "qwen";
  return "openai_compatible";
}

function kvStr(key: string, value: string): OtelKeyValue {
  return { key, value: { stringValue: value } };
}

function kvInt(key: string, value: number): OtelKeyValue {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function kvDouble(key: string, value: number): OtelKeyValue {
  return { key, value: { doubleValue: value } };
}

function kvBool(key: string, value: boolean): OtelKeyValue {
  return { key, value: { boolValue: value } };
}

function parseMsOr(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

function msToNs(ms: number): string {
  const clamped = Math.max(1, Math.round(ms));
  return (BigInt(clamped) * 1_000_000n).toString();
}

export interface BuildOtelTraceOptions {
  serviceName?: string;
  serviceVersion?: string;
}

/**
 * Converts a ThoughtTour session into an OpenTelemetry OTLP/JSON trace carrying `gen_ai.*`
 * semantic conventions for agent invocation, tool executions, LLM calls, and USD cost telemetry.
 */
export function buildSessionOtelTrace(
  session: TourSession,
  options: BuildOtelTraceOptions = {}
): OtelExportTraceServiceRequest {
  const defaultBaseMs = 1_765_000_000_000;
  const sessionStartMs = parseMsOr(session.createdAt, defaultBaseMs);
  const traceId = deriveTraceId(`${session.id}:${session.createdAt}`);
  const rootSpanId = deriveSpanId(`${session.id}:root`);
  const defaultModel =
    session.actorModel ||
    session.telemetry?.recentCalls[0]?.model ||
    session.narratorModel ||
    "local-guided";

  const stepSpans: OtelSpan[] = [];
  let cursorMs = sessionStartMs;
  for (let i = 0; i < session.steps.length; i++) {
    const step = session.steps[i];
    const parsedStepMs = parseMsOr(step.timestamp, cursorMs);
    const startMs = Math.max(cursorMs, parsedStepMs);
    const nextRawMs =
      i + 1 < session.steps.length
        ? parseMsOr(session.steps[i + 1].timestamp, startMs + 25)
        : startMs + 25;
    const endMs = Math.max(startMs + 1, nextRawMs > startMs ? Math.min(nextRawMs, startMs + 60_000) : startMs + 10);
    cursorMs = endMs;

    const attrs: OtelKeyValue[] = [
      kvStr("gen_ai.operation.name", "execute_tool"),
      kvStr("gen_ai.tool.name", step.toolName || step.actionKind),
      kvStr("gen_ai.tool.call.id", step.id || `step-${step.index}`),
      kvInt("thought_tour.step_index", step.index),
      kvStr("thought_tour.phase", step.phase),
      kvStr("thought_tour.action_kind", step.actionKind)
    ];
    if (step.primaryFile) attrs.push(kvStr("thought_tour.primary_file", step.primaryFile));
    if (step.narrator.grounding) {
      attrs.push(kvDouble("thought_tour.grounding_score", step.narrator.grounding.score));
      attrs.push(kvStr("thought_tour.grounding_status", step.narrator.grounding.status));
    }

    const stepFailed =
      step.narrator.grounding?.status === "flagged" || step.narrator.status === "error";
    stepSpans.push({
      traceId,
      spanId: deriveSpanId(`${session.id}:step:${step.index}:${step.id}`),
      parentSpanId: rootSpanId,
      name: `execute_tool ${step.toolName || step.actionKind}`,
      kind: 1,
      startTimeUnixNano: msToNs(startMs),
      endTimeUnixNano: msToNs(endMs),
      attributes: attrs,
      status: { code: stepFailed ? 2 : 1 }
    });
  }

  const callSpans: OtelSpan[] = [];
  const calls = session.telemetry?.recentCalls ?? [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const endMs = parseMsOr(call.timestamp, sessionStartMs + (i + 1) * 100);
    const durationMs = Math.max(1, Math.round(call.latencyMs || 1));
    const startMs = Math.max(1, endMs - durationMs);
    const computedCost =
      call.estimatedCostUsd !== undefined && call.cacheSavingsUsd !== undefined
        ? { totalCostUsd: call.estimatedCostUsd, cacheSavingsUsd: call.cacheSavingsUsd }
        : estimateCallCostUsd({
            model: call.model,
            promptTokens: call.promptTokens,
            cachedTokens: call.cachedTokens,
            completionTokens: call.completionTokens
          });

    const attrs: OtelKeyValue[] = [
      kvStr("gen_ai.operation.name", "chat"),
      kvStr("gen_ai.system", inferGenAiSystem(call.model)),
      kvStr("gen_ai.request.model", call.model),
      kvInt("gen_ai.usage.input_tokens", call.promptTokens),
      kvInt("gen_ai.usage.output_tokens", call.completionTokens),
      kvInt("gen_ai.usage.cache_read.input_tokens", call.cachedTokens),
      kvStr("thought_tour.call_role", call.role),
      kvInt("thought_tour.repair_attempts", call.repairAttempts),
      kvInt("thought_tour.tool_cache_hits", call.cacheHits ?? 0),
      kvInt("thought_tour.loop_guards_triggered", call.loopGuardsTriggered ?? 0),
      kvDouble("thought_tour.cost_usd", computedCost.totalCostUsd),
      kvDouble("thought_tour.cache_savings_usd", computedCost.cacheSavingsUsd)
    ];
    if (call.reasoningTokens > 0) {
      attrs.push(kvInt("gen_ai.usage.reasoning_tokens", call.reasoningTokens));
    }
    if (typeof call.ttftMs === "number" && Number.isFinite(call.ttftMs)) {
      attrs.push(kvInt("thought_tour.ttft_ms", call.ttftMs));
    }
    if (typeof call.groundingScore === "number" && Number.isFinite(call.groundingScore)) {
      attrs.push(kvDouble("thought_tour.grounding_score", call.groundingScore));
    }
    if (call.apiStyle) {
      attrs.push(kvStr("thought_tour.api_style", call.apiStyle));
    }

    callSpans.push({
      traceId,
      spanId: deriveSpanId(`${session.id}:call:${i}:${call.id}`),
      parentSpanId: rootSpanId,
      name: `chat ${call.model}`,
      kind: 3,
      startTimeUnixNano: msToNs(startMs),
      endTimeUnixNano: msToNs(Math.max(startMs + 1, endMs)),
      attributes: attrs,
      status: { code: call.status === "error" ? 2 : 1 }
    });
  }

  let minChildStartNs = BigInt(msToNs(sessionStartMs));
  let maxChildEndNs = BigInt(msToNs(Math.max(sessionStartMs + 1, parseMsOr(session.updatedAt, sessionStartMs + 1))));
  for (const child of [...stepSpans, ...callSpans]) {
    const s = BigInt(child.startTimeUnixNano);
    const e = BigInt(child.endTimeUnixNano);
    if (s < minChildStartNs) minChildStartNs = s;
    if (e > maxChildEndNs) maxChildEndNs = e;
  }
  if (maxChildEndNs < minChildStartNs + 1_000_000n) {
    maxChildEndNs = minChildStartNs + 1_000_000n;
  }

  const totalCostUsd =
    session.telemetry?.estimatedCostUsd ??
    callSpans.reduce((sum, s) => {
      const attr = s.attributes.find((a) => a.key === "thought_tour.cost_usd");
      return sum + (attr && "doubleValue" in attr.value ? attr.value.doubleValue : 0);
    }, 0);
  const totalSavingsUsd =
    session.telemetry?.cacheSavingsUsd ??
    callSpans.reduce((sum, s) => {
      const attr = s.attributes.find((a) => a.key === "thought_tour.cache_savings_usd");
      return sum + (attr && "doubleValue" in attr.value ? attr.value.doubleValue : 0);
    }, 0);

  const rootAttrs: OtelKeyValue[] = [
    kvStr("gen_ai.operation.name", "invoke_agent"),
    kvStr("gen_ai.agent.name", "thought-tour"),
    kvStr("gen_ai.conversation.id", session.id),
    kvStr("gen_ai.request.model", defaultModel),
    kvInt("thought_tour.step_count", session.steps.length),
    kvStr("thought_tour.status", session.status)
  ];
  if (session.telemetry) {
    rootAttrs.push(
      kvInt("gen_ai.usage.input_tokens", session.telemetry.promptTokens),
      kvInt("gen_ai.usage.output_tokens", session.telemetry.completionTokens),
      kvInt("gen_ai.usage.cache_read.input_tokens", session.telemetry.cachedTokens),
      kvDouble("thought_tour.cost_usd", Number(totalCostUsd.toFixed(6))),
      kvDouble("thought_tour.cache_savings_usd", Number(totalSavingsUsd.toFixed(6))),
      kvDouble("thought_tour.prompt_cache_hit_ratio", session.telemetry.promptCacheHitRatio)
    );
  }
  if (session.dossier?.diagnostics) {
    rootAttrs.push(
      kvInt("thought_tour.health_score", session.dossier.diagnostics.score),
      kvInt("thought_tour.anti_pattern_count", session.dossier.diagnostics.antiPatterns.length)
    );
  }
  if (session.forkOrigin) {
    rootAttrs.push(
      kvBool("thought_tour.is_fork", true),
      kvStr("thought_tour.fork.parent_session_id", session.forkOrigin.parentSessionId),
      kvInt("thought_tour.fork.from_step_index", session.forkOrigin.forkedFromStepIndex)
    );
    if (session.forkOrigin.guidance) {
      rootAttrs.push(kvStr("thought_tour.fork.guidance", session.forkOrigin.guidance.slice(0, 500)));
    }
  }

  const rootSpan: OtelSpan = {
    traceId,
    spanId: rootSpanId,
    name: "invoke_agent thought-tour.session",
    kind: 1,
    startTimeUnixNano: minChildStartNs.toString(),
    endTimeUnixNano: maxChildEndNs.toString(),
    attributes: rootAttrs,
    status: {
      code: session.status === "error" ? 2 : 1,
      ...(session.error ? { message: session.error } : {})
    }
  };

  const resourceAttrs: OtelKeyValue[] = [
    kvStr("service.name", options.serviceName ?? "thought-tour"),
    kvStr("service.version", options.serviceVersion ?? "0.1.0"),
    kvStr("thought_tour.repo_root", session.repoRoot),
    kvStr("thought_tour.source_kind", session.sourceKind)
  ];
  if (session.agentSource) {
    resourceAttrs.push(kvStr("thought_tour.agent_source", session.agentSource));
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [
          {
            scope: {
              name: "@thought-tour/otel-genai",
              version: "1.0.0"
            },
            spans: [rootSpan, ...stepSpans, ...callSpans]
          }
        ]
      }
    ]
  };
}

export interface OtelValidationReport {
  valid: boolean;
  spanCount: number;
  errors: string[];
}

function getAttr(attrs: readonly OtelKeyValue[], key: string): OtelAttributeValue | undefined {
  return attrs.find((a) => a.key === key)?.value;
}

/** Validates an OTLP/JSON trace payload for structural conformance, W3C IDs, and `gen_ai.*` attributes. */
export function validateOtelTracePayload(payload: OtelExportTraceServiceRequest): OtelValidationReport {
  const errors: string[] = [];
  if (!payload || !Array.isArray(payload.resourceSpans) || payload.resourceSpans.length === 0) {
    return { valid: false, spanCount: 0, errors: ["Missing resourceSpans"] };
  }

  let spanCount = 0;
  for (const rs of payload.resourceSpans) {
    if (!rs.resource?.attributes?.length) errors.push("Missing resource.attributes");
    if (!Array.isArray(rs.scopeSpans) || rs.scopeSpans.length === 0) {
      errors.push("Missing scopeSpans");
      continue;
    }
    for (const ss of rs.scopeSpans) {
      const spans = ss.spans ?? [];
      if (spans.length === 0) {
        errors.push("Empty spans array");
        continue;
      }
      spanCount += spans.length;
      const spanIds = new Set(spans.map((s) => s.spanId));
      const traceIds = new Set(spans.map((s) => s.traceId));
      if (traceIds.size !== 1) errors.push(`Expected single traceId in scopeSpans, got ${traceIds.size}`);

      let roots = 0;
      for (const span of spans) {
        if (!/^[0-9a-f]{32}$/.test(span.traceId) || /^0+$/.test(span.traceId)) {
          errors.push(`Invalid W3C traceId on span ${span.name}`);
        }
        if (!/^[0-9a-f]{16}$/.test(span.spanId) || /^0+$/.test(span.spanId)) {
          errors.push(`Invalid W3C spanId on span ${span.name}`);
        }
        if (!span.parentSpanId) {
          roots += 1;
        } else if (!spanIds.has(span.parentSpanId)) {
          errors.push(`Orphan parentSpanId ${span.parentSpanId} on span ${span.name}`);
        }
        try {
          const start = BigInt(span.startTimeUnixNano);
          const end = BigInt(span.endTimeUnixNano);
          if (start <= 0n || end < start) errors.push(`Non-monotonic timestamps on span ${span.name}`);
        } catch {
          errors.push(`Invalid nanosecond timestamps on span ${span.name}`);
        }
        const op = getAttr(span.attributes, "gen_ai.operation.name");
        if (!op || !("stringValue" in op) || !op.stringValue) {
          errors.push(`Missing gen_ai.operation.name on span ${span.name}`);
        } else if (op.stringValue === "chat") {
          for (const requiredKey of [
            "gen_ai.system",
            "gen_ai.request.model",
            "gen_ai.usage.input_tokens",
            "gen_ai.usage.output_tokens"
          ]) {
            if (!getAttr(span.attributes, requiredKey)) {
              errors.push(`Missing ${requiredKey} on chat span ${span.name}`);
            }
          }
        }
      }
      if (roots !== 1) errors.push(`Expected exactly 1 root span, found ${roots}`);
    }
  }

  return { valid: errors.length === 0, spanCount, errors };
}
