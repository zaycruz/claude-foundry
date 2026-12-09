// RAA-583: the loop guard stops an agent that repeats one call and learns nothing, and no longer
// stops one that is waiting on a job.
//
//  L1  A third identical call is blocked when the calls before it returned the same result.
//  L2  A repeat whose result changed is not a loop: the count resets (a poll of a moving status).
//  L3  A known wait or status command gets a longer rope when its result is unchanged, and the
//      reply names the count it was stopped at.
//  L4  Whatever the results, one call repeated past the cap is stopped, so noise is not progress.
//  L5  Timestamps and elapsed-time fields do not count as a changed result.
//  L6  isPollCommand takes read-only commands whose last word is a status word, nothing else.
//  L7  In the running hook: polling a moving result runs every time and /trace counts it; an
//      identical read is blocked at the third call and /trace counts that too.
//
// Synthetic stack only.
import { expect, test } from 'claude-code/testing'
import {
  isPollCommand,
  LOOP_CAP,
  LOOP_LIMIT,
  LOOP_POLL_CAP,
  LOOP_POLL_LIMIT,
  loopIdentity,
  loopRecord,
  loopStep,
  type LoopState,
  resultDigest,
} from './policy'
import { CLI, rig } from './guard-rig'

/** Drive the pure loop guard the way guardedCall does: step, then record the result's digest if the call ran. */
function drive(results: string[], poll: boolean, input: unknown = { command: 'x' }) {
  let state: LoopState | null = null
  const outcomes: ('ran' | 'stuck' | 'cap')[] = []
  for (const result of results) {
    const step = loopStep(state, 'tool', input, poll)
    state = step.next
    if (step.kind !== null) {
      outcomes.push(step.kind)
      continue
    }
    outcomes.push('ran')
    state = loopRecord(state, loopIdentity('tool', input), resultDigest(result))
  }
  return outcomes
}
const ran = (outcomes: string[]) => outcomes.filter(o => o === 'ran').length

test('L1: a third identical call is blocked when the results before it did not change', () => {
  expect(drive(['a', 'a', 'a', 'a'], false)).toEqual(['ran', 'ran', 'stuck', 'stuck'])
  expect(LOOP_LIMIT).toBe(3)
})

test('L2: a repeat whose result changed is not a loop', () => {
  expect(drive(['1', '2', '3', '4', '5'], false)).toEqual(['ran', 'ran', 'ran', 'ran', 'ran'])
  // One that stalls after moving is stopped two calls after the last change: ran, ran (moved), ran (same), then stuck.
  expect(drive(['1', '2', '2', '2'], false)).toEqual(['ran', 'ran', 'ran', 'stuck'])
})

test('L3: a poll command with an unchanged result is stopped at the poll limit, and the reply says where', () => {
  const outcomes = drive(Array(14).fill('RUNNING'), true)
  expect(ran(outcomes)).toBe(LOOP_POLL_LIMIT - 1)
  expect(outcomes[LOOP_POLL_LIMIT - 1]).toBe('stuck')
  let state: LoopState | null = null
  let reason: string | null = null
  for (let call = 0; call < LOOP_POLL_LIMIT; call += 1) {
    const step = loopStep(state, 'tool', { command: 'sql wait' }, true)
    state = loopRecord(step.next, loopIdentity('tool', { command: 'sql wait' }), 'same')
    reason = step.reason
  }
  expect(reason).toContain(`number ${LOOP_POLL_LIMIT}`)
  expect(reason).toContain('returned the same result')
})

test('L4: one call repeated past the cap is stopped even when every result differs', () => {
  const plain = drive(Array.from({ length: LOOP_CAP + 3 }, (_, i) => `r${i}`), false)
  expect(ran(plain)).toBe(LOOP_CAP)
  expect(plain[LOOP_CAP]).toBe('cap')
  const poll = drive(Array.from({ length: LOOP_POLL_CAP + 3 }, (_, i) => `r${i}`), true)
  expect(ran(poll)).toBe(LOOP_POLL_CAP)
  expect(poll[LOOP_POLL_CAP]).toBe('cap')
})

test('L5: timestamps and elapsed-time fields are not a changed result', () => {
  const a = '{"state":"RUNNING","at":"2026-12-09T10:00:00Z","elapsed_ms":1000}'
  const b = '{"state":"RUNNING","at":"2026-12-09T10:00:05.123+00:00","elapsed_ms":6120}'
  expect(resultDigest(a)).toBe(resultDigest(b))
  expect(resultDigest('{"state":"DONE"}')).not.toBe(resultDigest('{"state":"RUNNING"}'))
  expect(resultDigest({ content: [{ type: 'text', text: 'x' }] })).toBe(resultDigest({ content: [{ type: 'text', text: 'x' }] }))
})

test('L6: isPollCommand takes read-only status words and nothing else', () => {
  const entry = (path: string, kind: string) => ({ path, kind }) as never
  expect(isPollCommand(entry('sql wait', 'read-only'))).toBe(true)
  expect(isPollCommand(entry('sql status', 'read-only'))).toBe(true)
  expect(isPollCommand(entry('build logs', 'read-only'))).toBe(true)
  expect(isPollCommand(entry('orchestration builds status', 'read-only'))).toBe(true)
  expect(isPollCommand(entry('dataset get', 'read-only'))).toBe(false)
  expect(isPollCommand(entry('sql wait', 'mutation'))).toBe(false)
  expect(isPollCommand(entry('statuses', 'read-only'))).toBe(false)
  expect(isPollCommand(null)).toBe(false)
  expect(isPollCommand(undefined)).toBe(false)
})

type Engine = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]
const call = ($: Engine, command: string, args: string[]) => $.tool.call({ tool: CLI, command, args } as never) as Promise<{ deny?: string }>
const trace = async ($: Engine) => ((await $.command.run({ command: 'trace', args: '' } as never)).text ?? '') as string

test('L7: in the hook, a poll of a moving status runs every time; an identical read is blocked at the third call; /trace counts both', async ($, on) => {
  let n = 0
  rig(on, line => (line.startsWith('sql wait') ? { state: `step-${(n += 1)}` } : line.startsWith('dataset get') ? { rows: 10 } : { ok: true }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  for (let i = 0; i < 6; i += 1) expect((await call($, 'sql wait', ['q1'])).deny).toBe(undefined)

  expect((await call($, 'dataset get', ['d1'])).deny).toBe(undefined)
  expect((await call($, 'dataset get', ['d1'])).deny).toBe(undefined)
  const blocked = await call($, 'dataset get', ['d1'])
  expect(blocked.deny).toContain('Loop guard blocks a third identical tool call')

  const text = await trace($)
  expect(text).toContain('Loop guard: 1 blocked (same result), 0 blocked (repeat cap)')
  expect(text).toContain('4 repeats allowed past the old limit of two (4 of them polls)')
})

test('L7b: the same read with a result that moves is allowed up to the cap, then stopped', async ($, on) => {
  let n = 0
  rig(on, () => ({ rows: (n += 1) }))
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < LOOP_CAP; i += 1) expect((await call($, 'dataset get', ['d1'])).deny).toBe(undefined)
  expect((await call($, 'dataset get', ['d1'])).deny).toContain(`call number ${LOOP_CAP + 1}`)
  expect(await trace($)).toContain('0 blocked (same result), 1 blocked (repeat cap)')
})
