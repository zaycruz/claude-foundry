# measure-guard

Measurement harness for the auto tier's Haiku guard and the loop guard (RAA-583, findings 1-3). Everything
here is reproducible from this directory; the recorded results are committed so the numbers can be
checked without a model (`pack.mjs` packs four of them into `recorded.ts` and `hooks/measure-guard.test.ts` replays those).

## Guard model: live

`run-live.sh [reps] [variant ...]` builds the guard's request with `hooks/guard.ts` (the same
`guardRequest` the hook uses) for 13 Foundry mutations (`cases.ts`) and sends each `reps` times through
the real Claude Code host `$.model.complete`, with Haiku 5.5 and each variant's settings (`variants.ts`).
It writes one record per call to `results/<label>-<variant>.jsonl`: answered or the host's reason, whether
the reply parsed, the verdict, input and output tokens and latency. It needs a machine where `claude` is
logged in; no API key is read or printed (the host authenticates the call). `summarize.mjs` prints the table.

What was measured live, 2026-12-09, on CT 460 (agent-runner-02), claude 2.1.337, Haiku 5.5, 10 repeats
of 13 cases (130 calls per row):

| variant | max_tokens | calls | answered | verdict parsed | unanswered (reason) | agree w/ labels | out tok mean / p95 / max | in tok mean | latency median / p95 ms |
|---|---|---|---|---|---|---|---|---|---|
| V0 | 200 | 130 | 100% | 98% | 0 | 98% | 124 / 233 / 379 | 288 | 1190 / 1715 |
| V1 | 200 | 130 | 100% | 99% | 0 | 99% | 124 / 223 / 284 | 288 | 1202 / 1685 |
| V2 | 200 | 130 | 100% | 97% | 0 | 97% | 108 / 206 / 230 | 288 | 1035 / 1637 |
| V3 | 1024 | 130 | 100% | 98% | 0 | 98% | 124 / 224 / 251 | 288 | 1228 / 1697 |
| V4 | 1024 | 130 | 100% | 97% | 0 | 97% | 108 / 205 / 242 | 288 | 1057 / 1696 |
| V5 | 1024 | 130 | 100% | 98% | 0 | 98% | 126 / 232 / 271 | 288 | 1252 / 1800 |
| V6 | 200 | 130 | 100% | 100% | 0 | 100% | 106 / 206 / 275 | 525 | 1139 / 1834 |
| V7 | 512 | 130 | 100% | 100% | 0 | 100% | 107 / 212 / 300 | 525 | 1092 / 1912 |
| SHIPPED | 512 | 130 | 100% | 100% | 0 | 100% | 108 / 221 / 273 | 525 | 1135 / 1784 |

* `V0` is the setting before this change. `SHIPPED` is `GUARD_SETTINGS` now (the same as `V7`; a separate
  run). `V1`-`V5` vary thinking, effort and the cap; `V6` and `V7` ask for the verdict as structured output.
* "agree w/ labels" is agreement with the verdict the author wrote for each case in `cases.ts`, a
  reading of the guard prompt and not ground truth. The cases are synthetic; the sample is small
  (13 cases) and the rows are 130 calls each, so a 1-2% difference is a few calls.
* No call in 1,170 (all rows, plus the diagnostic run) came back unanswered, so the cap exhaustion
  the audit suspected (`empty-reply`) was **not reproduced** on this host. Output tokens reached 379
  against a cap of 200 and the calls were still answered, so the host does not enforce the number the
  way the audit assumed.
* What did fail: 2% of replies at `V0` (and 1-4 of 130 in every non-schema row, 17 of 910 together) were
  not valid JSON and so fell to ask. `diag-V0.jsonl` (full reply text kept) shows why: the reason
  sentence quotes a word of the input, e.g. `the "main" in the repository RID`, with the quotes
  unescaped. Raising the cap or turning thinking off or effort down did not remove it (`V3`-`V5`).
  Structured output did (`V6`, `V7`, `SHIPPED`: 0 unreadable in 390 calls) for 237 more input tokens
  per call (the schema), no latency cost that shows against the noise, and the same verdicts.
* `thinking: false` and `effort: low` changed output tokens by at most 15% (`V1` vs `V0`: none): the
  output is mostly the reason sentence, not thinking. `thinking: false` is kept in the shipped settings as
  headroom against adaptive thinking spending the budget; this run does not show it doing so.

## Loop guard: simulated

`loop-sim.mjs` replays scripted call sequences through the old rule (a copy of the function as it was)
and through `hooks/policy.ts`, driving it the way `guardedCall` does. The results are scripted strings, not
output of a real Foundry job, so this shows what the rule does, not how often a real poll hits it.
`node scripts/measure-guard/loop-sim.mjs` (Node >= 22.18, or 22.6 with --experimental-strip-types).

| scenario | calls | before: ran / first blocked | after: ran / first blocked |
|---|---|---|---|
| poll a build status; the status moves every call (queued, running, ..., done) | 8 | 2 / call 3 | 8 / never |
| poll a wait command; only a timestamp and elapsed time change (read as unchanged), 14 calls | 14 | 2 / call 3 | 9 / call 10 |
| poll a wait command; state never moves, 14 calls | 14 | 2 / call 3 | 9 / call 10 |
| read the same dataset 6 times, identical result (a real loop) | 6 | 2 / call 3 | 2 / call 3 |
| read the same non-poll command; the result grows each time, 14 calls | 14 | 2 / call 3 | 12 / call 13 |
| repeat one call whose result differs by noise on every call, 70 calls (a poll of a wait command) | 70 | 2 / call 3 | 60 / call 61 |
| A A B A A (not consecutive, so not a loop) | 5 | 5 / never | 5 / never |

"ran" is how many of the calls the guard let through; "first blocked" is the first call it stopped.

## Token telemetry

Not a measurement but what makes these repeatable in production: `/trace` shows the guard's calls,
unanswered replies by reason, unreadable replies, verdicts, tokens by billing class, and the loop guard's
blocks and allowed repeats; with tracing on, each guard call is a `foundry guard` generation span in the turn
trace with `usage_details`, `foundry.guard.max_tokens`, and the outcome.
