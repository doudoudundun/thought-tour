---
name: thought-tour-trace
description: Guide external coding agents and dissection workflows to produce clear, phase-structured reasoning traces and analyze prior model sessions in ThoughtTour.
---

# ThoughtTour Trace & Dissection Skill

Use this skill when exploring a codebase alongside ThoughtTour or analyzing a historical reasoning trace (`.jsonl` / `.jsonl.zstd`) so that both human readers and the Narrator dissection workflow can immediately reconstruct **what the model wanted to achieve** and **why each step happened**.

## Trace Production Conventions (For Working Agents)

1. **State explicit micro-hypotheses**: Before calling search/read tools, briefly state what hypothesis is being tested (`先确认…`, `怀疑…`, `为了验证…`).
2. **Avoid blind broad dumps**: Scope directory listings or searches tightly to candidate directories/symbols before opening full files.
3. **Record pivots explicitly**: When abandoning a hypothesis (`不是这里 / 排除… / 换到…`), state why in one sentence so the Dissection Workflow extracts accurate pivots.
4. **Summarize transitions cleanly**: Link consecutive file reads through their architectural contract (caller -> callee, route -> state -> storage).

## Post-Hoc Session Dissection Workflow (3 Stages)

When parsing an earlier session or DSH replay log:
1. **Normalize**: Reconstruct timeline steps (`search` -> `read` -> `deps` -> `edit` / `summary`), keeping original reasoning and tool hit evidence attached.
2. **Synthesize Dossier (`SessionDossier`)**:
   - Extract the true underlying `goal`.
   - Group contiguous steps into semantic `phases` (`title`, `startStep`, `endStep`, `summary`).
   - Surface key `pivots` (discarded hypotheses & strategy shifts) and ranked `keyFiles`.
3. **Grounded Q&A**: Answer developer follow-up questions anchored to `(activeSkillId, session.dossier, activeStep, currentCodeSnippet)` so every answer connects the micro line-level detail to the macro session intent.
