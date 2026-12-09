// Loop guard, before and after: replays scripted call sequences through the old rule (a copy of the
// function as it stood before RAA-583) and through the current hooks/policy.ts, the way guardedCall
// drives it (loopStep, then loopRecord with the result's digest once the call has run).
// SIMULATED: the results are scripted strings, not output of a real Foundry job.
import { isPollCommand, loopIdentity, loopRecord, loopStep, type LoopState, resultDigest } from '../../hooks/policy.ts'

type Entry = { path: string; kind: string }
type Call = { tool: string; input: Record<string, unknown>; entry?: Entry; result?: string }
type Scenario = { name: string; calls: Call[] }
type Legacy = { identity: string; streak: number }

// The rule before RAA-583, verbatim apart from the types: the third identical call is blocked.
function legacyStep(previous: Legacy | null, tool: string, input: Record<string, unknown>) {
  const identity = JSON.stringify({ input: Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))), tool })
  const streak = previous?.identity === identity ? previous.streak + 1 : 1
  return { next: { identity, streak }, blocked: streak > 2 }
}

const wait = { path: 'sql wait', kind: 'read-only' }
const get = { path: 'dataset get', kind: 'read-only' }
const sql = { tool: 'orthanc_cli', input: { command: 'sql wait', args: ['q1'] } }
const cat = { tool: 'orthanc_cli', input: { command: 'dataset get', args: ['d1'] } }
const other = { tool: 'orthanc_cli', input: { command: 'dataset get', args: ['d2'] } }
const stamp = (i: number) => `{"at":"2026-12-09T10:${String(i).padStart(2, '0')}:00Z","elapsed_ms":${i * 1000}}`
const repeat = (n: number, call: Omit<Call, 'entry' | 'result'>, entry: Entry, result: (i: number) => string): Call[] => Array.from({ length: n }, (_, i) => ({ ...call, entry, result: result(i) }))

export const SCENARIOS: Scenario[] = [
  { name: 'poll a build status; the status moves every call (queued, running, ..., done)', calls: repeat(8, sql, wait, i => `{"state":"step-${i}"}`) },
  { name: 'poll a wait command; only a timestamp and elapsed time change (read as unchanged), 14 calls', calls: repeat(14, sql, wait, i => `{"state":"RUNNING",${stamp(i)}}`) },
  { name: 'poll a wait command; state never moves, 14 calls', calls: repeat(14, sql, wait, () => '{"state":"RUNNING"}') },
  { name: 'read the same dataset 6 times, identical result (a real loop)', calls: repeat(6, cat, get, () => '{"rows":10}') },
  { name: 'read the same non-poll command; the result grows each time, 14 calls', calls: repeat(14, cat, get, i => `{"rows":${10 + i}}`) },
  { name: 'repeat one call whose result differs by noise on every call, 70 calls (a poll of a wait command)', calls: repeat(70, sql, wait, i => `{"id":"${i * 7919}"}`) },
  { name: 'A A B A A (not consecutive, so not a loop)', calls: [cat, cat, other, cat, cat].map((c, i) => ({ ...c, entry: get, result: `{"i":${i}}` })) },
]

type Out = { next: LoopState | Legacy; blocked: boolean; after?: (c: Call, s: LoopState) => LoopState | null }
type Step = (state: never, call: Call) => Out

function run(scenario: Scenario, step: Step) {
  let state: LoopState | Legacy | null = null
  let ran = 0
  let firstBlocked: number | null = null
  for (const [index, call] of scenario.calls.entries()) {
    const out = step(state as never, call)
    state = out.next
    if (out.blocked) {
      firstBlocked ??= index + 1
      continue
    }
    ran += 1
    if (out.after) state = out.after(call, state as LoopState)
  }
  return { ran, firstBlocked }
}

const legacy: Step = (state: Legacy | null, call: Call) => {
  const r = legacyStep(state, call.tool, call.input)
  return { next: r.next, blocked: r.blocked }
}
const current: Step = (state: LoopState | null, call: Call) => {
  const r = loopStep(state, call.tool, call.input, isPollCommand(call.entry as never))
  return {
    next: r.next,
    blocked: r.reason !== null,
    after: (c: Call, s: LoopState) => loopRecord(s, loopIdentity(c.tool, c.input), resultDigest(c.result)),
  }
}

export function simulate() {
  return SCENARIOS.map(s => ({ name: s.name, calls: s.calls.length, before: run(s, legacy), after: run(s, current) }))
}

export type SimRow = ReturnType<typeof simulate>[number]

export function table(rows: SimRow[]) {
  const first = (b: number | null) => (b === null ? 'never' : `call ${b}`)
  return [
    '| scenario | calls | before: ran / first blocked | after: ran / first blocked |',
    '|---|---|---|---|',
    ...rows.map(r => `| ${r.name} | ${r.calls} | ${r.before.ran} / ${first(r.before.firstBlocked)} | ${r.after.ran} / ${first(r.after.firstBlocked)} |`),
  ].join('\n')
}

