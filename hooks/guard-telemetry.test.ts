// RAA-583: what the auto tier's Haiku guard costs and how often it fails to answer,
// made visible before anything about it changes.
//
//  G1  A guard call's request carries the settings in GUARD_SETTINGS, and its usage by
//      billing class reaches /trace and, when tracing is on, a `foundry guard` generation
//      span in the turn.
//  G2  A call the host could not answer (an empty reply is what a spent token cap
//      looks like) is counted by reason, shown in /trace, and asks the operator.
//  G3  A reply that is not a verdict is counted as unreadable and asks the operator.
//  G4  parseGuardAnswer reads fenced and bare JSON and nothing else; readUsage tolerates a
//      host that leaves fields out.
//
// Synthetic stack only.
import { expect, test } from 'claude-code/testing'
import { GUARD_MODEL, GUARD_SETTINGS, parseGuardAnswer, readUsage } from './guard'
import { CLI, rig } from './guard-rig'

type Engine = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]
const write = ($: Engine) => $.tool.call({ tool: CLI, command: 'dataset create', args: ['/Tester/scratch/x', '--branch', 'agent-orders', '--apply'] } as never) as Promise<{ deny?: string }>
const trace = async ($: Engine) => ((await $.command.run({ command: 'trace', args: '' } as never)).text ?? '') as string
const attrs = (span: { attributes: { key: string; value: Record<string, unknown> }[] }) =>
  Object.fromEntries(span.attributes.map(a => [a.key, a.value.stringValue ?? a.value.intValue ?? a.value.boolValue]))

test('G1: a guard call carries GUARD_SETTINGS, and its tokens by billing class reach /trace and the turn trace', async ($, on) => {
  const h = rig(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'create a dataset', turnId: 'turn-g1' })
  expect((await write($)).deny).toBe(undefined)
  expect(h.asked).toEqual([])
  expect(h.requests.length).toBe(1)
  expect(h.requests[0]).toMatchObject({ model: GUARD_MODEL, ...GUARD_SETTINGS })
  await $.turn.complete({ reason: 'answer', answer: 'done' } as never)
  await h.clock.settle()

  const text = await trace($)
  expect(text).toContain(`Guard model ${GUARD_MODEL}: 1 calls, 1 answered`)
  expect(text).toContain('verdicts 1 approve / 0 ask / 0 deny')
  expect(text).toContain('tokens 120 in, 30 out, 5 cache read, 7 cache write')

  const posts = h.fetches.filter(f => f.url.endsWith('/api/public/otel/v1/traces'))
  expect(posts.length).toBe(1)
  const spans = JSON.parse(posts[0]!.body!).resourceSpans[0].scopeSpans[0].spans as { name: string; attributes: { key: string; value: Record<string, unknown> }[] }[]
  const span = spans.find(s => s.name === 'foundry guard')!
  const a = attrs(span)
  expect(a['foundry.guard.answered']).toBe(true)
  expect(a['foundry.guard.action']).toBe('approve')
  expect(a['foundry.guard.max_tokens']).toBe(GUARD_SETTINGS.maxTokens)
  expect(JSON.parse(a['langfuse.observation.usage_details'] as string)).toEqual({ input: 120, output: 30, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 })
})

test('G2: a call the host did not answer is counted by reason, shown in /trace, and asks the operator', async ($, on) => {
  const h = rig(on)
  h.reply = { isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 120, output_tokens: GUARD_SETTINGS.maxTokens }, model: GUARD_MODEL }
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  expect((await write($)).deny).toBe(undefined)
  expect(h.asked.length).toBe(1)
  const text = await trace($)
  expect(text).toContain('1 calls, 0 answered, 1 unanswered (1 empty-reply; each one asks the operator)')
  expect(text).toContain('verdicts 0 approve / 0 ask / 0 deny')
  expect(text).toContain(`${GUARD_SETTINGS.maxTokens} out`)
})

test('G3: a reply that is not a verdict is counted as unreadable and asks the operator', async ($, on) => {
  const h = rig(on)
  h.reply = { isAnswered: true, text: 'Looks fine to me.', usage: { input_tokens: 90, output_tokens: 8 }, model: GUARD_MODEL }
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  expect((await write($)).deny).toBe(undefined)
  expect(h.asked.length).toBe(1)
  expect(await trace($)).toContain('1 calls, 1 answered, 1 unreadable')
})

test('G4: parseGuardAnswer reads fenced and bare JSON and nothing else; readUsage tolerates missing fields', async () => {
  expect(parseGuardAnswer('{"action":"deny","reason":"main"}')).toEqual({ action: 'deny', reason: 'guard: main' })
  expect(parseGuardAnswer('```json\n{"action":"ask"}\n```')).toEqual({ action: 'ask', reason: 'guard: ask' })
  expect(parseGuardAnswer('{"action":"allow"}')).toBe(null)
  expect(parseGuardAnswer('approve')).toBe(null)
  expect(parseGuardAnswer('')).toBe(null)
  expect(readUsage(undefined)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })
  expect(readUsage({ input_tokens: 3, output_tokens: 'x' })).toEqual({ input: 3, output: 0, cacheRead: 0, cacheCreation: 0 })
})
