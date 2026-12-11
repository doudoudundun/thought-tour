# ThoughtTour Agent Engineering Evaluation Report

- Generated At: `2026-12-11T06:34:27.732Z`
- Evaluated Repository: `thought-tour` (245 files, 656 import edges, 2000 AST symbol edges, 11 modules)

## 1. Context Compaction Ablation (Legacy Truncation vs. Prefix-Stable Working Memory)

| Metric | Legacy `compactActorHistory` | New `PrefixStableContextManager` |
| --- | ---: | ---: |
| Prompt Prefix Stability Ratio (28 turns) | 40.7% | 92.6% |
| Critical Entity Retention | 100.0% | 100.0% |
| Discrete Epoch Rollovers | continuous mutation | 2 |
| Avg Prompt Char Reduction vs Uncompressed | baseline | 48.3% |

## 2. Graph Context Packing 3-Way Ablation (Literal vs. Naive PPR vs. Hub-Damped PPR)

| Metric (8 architecture queries) | Literal Substring Search | Naive PPR (`hubDamping: false`) | Hub-Damped PPR (`packGraphContext`) |
| --- | ---: | ---: | ---: |
| Recall@5 | 29.2% | 32.3% | 68.8% |
| Recall@8 | 29.2% | 44.8% | 81.3% |
| Mean Reciprocal Rank (MRR) | 1.000 | 0.549 | 0.938 |
| Token Budget Utilization | n/a | n/a | 96.1% (<= 2000 tok) |

## 3. Incremental CodeGraph Persistent Cache (`mtime + size + sha256`)

| Metric | Value |
| --- | ---: |
| Full Repo Cold vs. Warm Hit Scan (245 files) | 998ms -> 147ms (6.79x) |
| Warm Hit File Reuse / Re-parse | 245 / 0 reparsed |
| Cold vs. Warm Graph Output Equivalence | 100% identical (nodes/edges/symbolEdges/blueprint) |
| Partial Edit Benchmark (1 of 60 files edited) | 59 reused / 1 reparsed (25ms) |

## 4. AST & Trace Grounding Verifier Benchmark

| Metric | Value |
| --- | ---: |
| Labeled Cases (Clean / Hallucinated) | 20 (10 / 10) |
| Detection Precision / Recall / F1 | 100.0% / 100.0% / 1.000 |
| False Positive Rate on Clean Notes | 0.0% |
| Avg Grounding Score (Clean vs. Hallucinated) | 1.000 vs. 0.675 |

## 5. Trajectory Diagnostics & Parallel / Loop-Guard Runtime

| Metric | Value |
| --- | ---: |
| Anti-Pattern Detection (Precision / Recall / F1) | 100.0% / 100.0% / 1.000 |
| Parallel vs. Serial Tool Batch Wall Time | 124ms vs. 352ms (2.84x) |
| Duplicate Calls Saved / Loop Guards Triggered | 1 / 1 |

## 6. Self-Repair & Agentic Tool-Using Narrator Chat E2E

| Metric | Value |
| --- | ---: |
| First-Pass vs. Post-Repair Grounding Score | 0.389 -> 1.000 |
| 1-Shot Self-Repair Recovery Rate (3 cases) | 100.0% |
| Agentic Multi-Hop Chat Pass Rate / Avg Tool Calls | 100.0% / 2 |
| Streaming First-Token Latency (Mock SSE TTFT) | 7ms |

## 7. Step-Level Time-Travel Fork & Counterfactual Trajectory Diff

| Metric | Value |
| --- | ---: |
| Fork Divergence Step Index (Frozen Prefix) | Step #4 (3 frozen prefix steps) |
| Parent vs. Forked Trajectory Health Score | 80 -> 90 (+10) |
| Parent vs. Forked Steps / Verdict | 8 -> 6 steps (improved) |
| Resolved Anti-Patterns | blind_paging |
| Frozen Prefix Tool Calls Served from Seeded Cache | 1 |

## 8. Golden 4-Agent Trace Benchmark (DSH / Claude Code / Codex / Gemini CLI)

| Metric | Value |
| --- | ---: |
| Coding Agent Sources / Golden Traces Evaluated | 4 agents / 4 cases |
| Step Parse Fidelity / File Attribution Recall | 100.0% / 100.0% |
| End-to-End Anti-Pattern Precision / Recall / F1 | 100.0% / 100.0% / 1.000 |

## 9. Cross-Session Hash-Invalidated Repo Memory & OpenTelemetry `gen_ai.*` Export

| Metric | Value |
| --- | ---: |
| Distilled Grounded Entries / Fresh Recall Hit Rate | 5 / 100.0% |
| Stale Invalidations on Edit+Delete / Stale Leak Rate | 2 / 0.0% |
| Untouched Anchor Retention Rate | 100.0% |
| OTLP `gen_ai.*` Conformance / Validated Spans | PASS (6 spans) |
| Priced Session Cost / KV-Cache Savings | $0.0064 / $0.0040 |

## 10. 3D AST-Capped Evaluation Judge & Multi-Model Pareto Frontier (`offline-reference`)

| Metric | Value |
| --- | ---: |
| 3D Judge Monotonic Separation (Grounded > Boilerplate > Hallucinated) | 4.820 > 3.232 > 1.732 (PASS) |
| Mock Lenient 5.0 Judge Capped by AST Grounding | YES (capped factuality = 2.5) |
| Offline Reference Pareto-Optimal Models | deepseek-chat, gpt-4.1-mini, claude-sonnet-4 |
| Offline Reference Combined Cache Savings | $0.020 |

_Note: token estimates use `estimateTokens`: 3 baseline units._
