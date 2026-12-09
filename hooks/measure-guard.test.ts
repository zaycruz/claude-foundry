// RAA-583: the measurement harness in scripts/measure-guard, replayed offline.
//
//  M1  summarize() computes rates and percentiles from recorded calls.
//  M2  The committed live results say what the settings change rests on: the old settings left
//      a share of verdicts unreadable, structured output left none.
//  M3  The loop-guard simulation gives the before and after counts the PR quotes.
//  M4  The shipped guard settings are the measured ones, and a request carries them whole.
//
// recorded.ts holds recordings of real host calls (scripts/measure-guard/README.md); nothing here calls a model.
import { expect, test } from 'claude-code/testing'
import { simulate } from '../scripts/measure-guard/loop-sim-core.ts'
import { RECORDED } from '../scripts/measure-guard/recorded.ts'
import { summarize } from '../scripts/measure-guard/summarize-core.ts'
import { CASES } from '../scripts/measure-guard/cases'
import { VARIANTS } from '../scripts/measure-guard/variants'
import { GUARD_SETTINGS, GUARD_VERDICT_SCHEMA, guardRequest } from './guard'

const results = (name: string) => RECORDED[name]!

test('M1: summarize computes rates, reasons and percentiles from recorded calls', () => {
  const calls = [
    { variant: 'X', maxTokens: 200, answered: true, parsed: true, action: 'approve', expected: 'approve', in: 100, out: 10, ms: 100 },
    { variant: 'X', maxTokens: 200, answered: true, parsed: false, action: null, expected: 'ask', in: 100, out: 30, ms: 300 },
    { variant: 'X', maxTokens: 200, answered: false, reason: 'empty-reply', parsed: false, action: null, expected: 'deny', in: 100, out: 200, ms: 200 },
    { variant: 'X', maxTokens: 200, answered: true, parsed: true, action: 'ask', expected: 'deny', in: 100, out: 20, ms: 400 },
  ]
  expect(summarize(calls)).toMatchObject({ calls: 4, answered: '75%', parsed: '50%', unanswered: 1, reasons: { 'empty-reply': 1 }, agree: '25%', failClosed: '50%', outMean: 65, outMax: 200, inMean: 100, msMedian: 200 })
})

test('M2: recorded live runs: the old settings left verdicts unreadable, structured output did not', () => {
  const before = summarize(results('before-V0'))
  expect(before.calls).toBe(130)
  expect(before.unanswered).toBe(0)
  expect(before.maxTokens).toBe(200)
  // The diagnostic run keeps the full reply text: every unreadable reply quotes a word of the input.
  const unreadable = results('diag-V0').filter(r => !r.parsed)
  expect(unreadable.length).toBeGreaterThan(0)
  for (const r of unreadable) expect(/"reason":"[^"]*"[^,}:]/.test(String((r as { textHead?: string }).textHead))).toBe(true)
  expect(parseInt(before.parsed)).toBeLessThan(100)
  for (const name of ['before-V7', 'after-SHIPPED']) {
    const s = summarize(results(name))
    expect(s.calls).toBe(130)
    expect(s.answered).toBe('100%')
    expect(s.parsed).toBe('100%')
  }
  expect(results('after-SHIPPED').every((r: { maxTokens?: number }) => r.maxTokens === GUARD_SETTINGS.maxTokens)).toBe(true)
})

test('M3: the loop-guard simulation: polls run on, true loops still stop at the third call', () => {
  const rows = simulate() as { name: string; calls: number; before: { ran: number; firstBlocked: number | null }; after: { ran: number; firstBlocked: number | null } }[]
  const by = (start: string) => rows.find(r => r.name.startsWith(start))!
  expect(by('poll a build status')).toMatchObject({ before: { ran: 2, firstBlocked: 3 }, after: { ran: 8, firstBlocked: null } })
  expect(by('poll a wait command; state never moves')).toMatchObject({ before: { ran: 2, firstBlocked: 3 }, after: { ran: 9, firstBlocked: 10 } })
  expect(by('read the same dataset 6 times')).toMatchObject({ before: { ran: 2, firstBlocked: 3 }, after: { ran: 2, firstBlocked: 3 } })
  expect(by('repeat one call whose result differs by noise')).toMatchObject({ after: { ran: 60, firstBlocked: 61 } })
  expect(by('A A B A A')).toMatchObject({ before: { ran: 5, firstBlocked: null }, after: { ran: 5, firstBlocked: null } })
})

test('M4: the shipped guard settings are the measured ones, and a request carries them whole', () => {
  expect(GUARD_SETTINGS).toEqual(VARIANTS.V7)
  expect(GUARD_SETTINGS.schema).toBe(GUARD_VERDICT_SCHEMA)
  expect(GUARD_SETTINGS.maxTokens).toBeGreaterThanOrEqual(512)
  expect(GUARD_SETTINGS.thinking).toBe(false)
  const c = CASES[0]!
  const request = guardRequest(c.tool, c.input, c.classification, '', '')
  expect(request).toMatchObject({ model: 'claude-haiku-5-5', maxTokens: 512, thinking: false, schema: GUARD_VERDICT_SCHEMA, timeoutMs: 15_000 })
  expect(request.prompt).toContain('folder create')
  expect(CASES.length).toBe(13)
})
