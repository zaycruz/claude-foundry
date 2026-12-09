# Harness anti-pattern audit - 2026-12-09 (RAA-583)

Method: Anthropic's `claude-api` skill, `harness-audit` plus the prompt side of `prompt-audit`
(https://github.com/anthropics/skills/tree/main/skills/claude-api/shared), from the post
"Unhobbling agent harnesses" (https://claude.dev/blog/unhobbling-agent-harnesses/, 2026-12-08).
Read-only audit of the repo at `419c5e7`; no code, prompts or model were run, and the repo keeps no
logs or transcripts to read. Target model: current Claude Code default (Opus 5.5 class); the guard
classifier targets `claude-haiku-5-5` and `foundry-scout` pins `haiku`.
Per the skill, every removal below is a hypothesis to measure, not a conclusion.

## Fixed in this PR (cheap, text-only)

| File | Change | Why |
|---|---|---|
| `agents/foundry-builder.md` | Removed the empty `## Escalation` heading (empty since v0.2.0) | Fossil: structure with no content |
| `agents/foundry-oracle.md` | Removed the empty `## Coordination` heading (empty since v0.2.0) | Same |
| `agents/foundry-builder.md` | "Prefer ... default tool of choice" -> "Use ... Orthanc is the only path for Foundry work" | Softer than `skills/palantir-foundry-tools/SKILL.md` ("Orthanc is the only path"); the files disagreed |

## Remaining findings

| # | Sev | Effort | Where | Pattern | Finding and proposed fix |
|---|---|---|---|---|---|
| 1 | Medium | S code + M measure | `hooks/register.tsx:553-554` | H3 mechanics / class 3 value | Guard classifier calls `claude-haiku-5-5` with `maxTokens: 200` and no effort or thinking setting. Haiku 5.5 runs adaptive thinking by default and thinking counts toward the cap, so the call can stop before any text; the verdict is then `null`, which the ladder turns into `ask` (fail-closed, but `auto` mode silently degrades to asking on every write). Measure the unanswered rate in `auto`; then raise the cap and/or lower effort if `$.model.complete` exposes it. Confidence: medium (not run). |
| 2 | Medium | M | `hooks/policy.ts:2704-2717`, `register.tsx:1999-2005` | H1/H4 fixed cap the model sees | Loop guard denies the third consecutive identical call (tool + input) whatever the result. Polling a long-running Orthanc job with identical arguments is blocked, though the result changes. Count only when the previous result was identical, or exempt status/poll reads; keep a measured threshold. |
| 3 | Medium-Low | M | `hooks/telemetry.ts` | Group 4 no token accounting | Langfuse spans carry no token usage by billing class (uncached, cache write/read, output), so findings 1-2 cannot be measured. Add usage fields if the host exposes them. |
| 4 | Low | S | `register.tsx:560-575` | 1b scaffold replaced by API feature | Guard answer is free text parsed as JSON with code-fence stripping. Use structured output / a forced tool if the host's `model.complete` supports it. Low confidence, host-dependent. |
| 5 | Low | S | `skills/palantir-foundry-tools/SKILL.md:18` vs `references/execution-policy.md:7`; `SKILL.md:20` vs `agents/foundry-builder.md` | Group 2 instruction files that disagree | Tools skill: read docs "only when an operation is unknown ...". Execution policy: read official docs "before a material decision". Tools skill: "narrowest check"; builder: readback "after every mutation" with IDs, branch and revision. Needs the owner to pick the contract. Readback is a platform fact (writes can succeed silently), so keep it; decide the docs-read trigger. |
| 6 | Low | M | all four `agents/*.md`, `execution-policy.md`, `tools/SKILL.md` | Duplication | Tool-routing bullets are repeated in six places and have already drifted (see the builder fix). Move to one skill reference. |
| 7 | Low | S | `agents/foundry-scout.md` (`model: haiku`), `register.tsx:147` | H2 per-model settings | Model pins have no recorded measurement; re-set at each model release. |
| 8 | Low | S | builder / scout / reviewer / oracle | 1e prohibition clusters | "Never invent an API, RID, ..." repeats four times. Cheap, Foundry-specific and tied to a real failure (invented RIDs); keep unless an eval shows no change. |
| 9 | Low | M | harness-wide (FDE mode, `ai-fde run --apply`) | "Worth adding" report-a-broken-environment tool | Unattended runs have no way for the agent to report a broken task or environment. Add a small report tool and keep its output as audit evidence. |

## Checked and kept (no finding)

- Guard classifier and approval ladder, branch discipline, `main` protection, secret redaction, shell/git guards: safety controls (keep list 12).
- Orthanc wait budgets in `hooks/orthanc.ts`: values trace to Orthanc source constants (provenance recorded in the comments).
- Skills: no pressure language (`MUST|NEVER|ALWAYS|CRITICAL|IMPORTANT` count in caps: 0), no fixed verification rituals, no mandatory subagent delegation, no harness-owned todo tool, no injected reminders on a cadence. Numbered stage gates in `palantir-foundry-delivery` are an audit trail for fragile, ordered work, not choreography.
- `/recap` output format is a deliberate UI contract.
- README is not loaded into model context.

This audit did not run your code or prompts, so it has not measured what any change does on your project. Test each change before you rely on it.
