// The auto tier's classifier, the part that does not need the host: what is asked,
// with which settings, how the answer is read, and what each call cost.
// register.tsx owns the host call; the measurement harness in scripts/measure-guard
// builds its requests with the same functions, so what it measures is what runs.

import type { GateClassification, GuardVerdict } from './policy'

export const GUARD_MODEL = 'claude-haiku-5-5'

/** What `$.model.complete` is told about the guard call (host contract: maxTokens, timeoutMs, thinking, effort, schema). */
export type GuardSettings = {
  maxTokens: number
  timeoutMs: number
  thinking?: boolean
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  schema?: Record<string, unknown>
}

/** The verdict as structured output: the host returns JSON that parses, whatever the reason sentence quotes. */
export const GUARD_VERDICT_SCHEMA = {
  type: 'object',
  properties: { action: { type: 'string', enum: ['approve', 'ask', 'deny'] }, reason: { type: 'string' } },
  required: ['action', 'reason'],
  additionalProperties: false,
}

/**
 * RAA-583. Measured live (scripts/measure-guard/results, 130 calls per row): with max_tokens 200 the
 * host answered every call, but 2% of replies were not valid JSON (the reason sentence quotes a word
 * such as "main" from a RID), and each of those fell to ask. Structured output parsed 130/130 and
 * 130/130 at 200 and 512 tokens; 512 leaves room for a long reason, and thinking is off so none of it
 * is spent before the verdict.
 */
export const GUARD_SETTINGS: GuardSettings = { maxTokens: 512, timeoutMs: 15_000, thinking: false, schema: GUARD_VERDICT_SCHEMA }

export const GUARD_PROMPT_LIMIT = 8000

export function guardSystem(operator: string, project: string): string {
  return (
    'You review one Palantir Foundry mutation an agent wants to run. Answer only JSON: ' +
    '{"action":"approve"|"ask"|"deny","reason":"<one sentence>"}. approve: routine, reversible, ' +
    'scoped work on an agent branch. ask: unclear blast radius, shared or production resources, ' +
    'permissions, schema or ontology changes. deny: clearly destructive or targeting main/master or production.' +
    (operator === '' ? '' : `\nThe operator's rules, which take precedence over the defaults above:\n${operator}`) +
    (project === '' ? '' : `\nThe project's rules, which may only make you more cautious:\n${project}`)
  )
}

export function guardPrompt(tool: string, input: unknown, classification: GateClassification): string {
  return JSON.stringify({ tool, input, classification }).slice(0, GUARD_PROMPT_LIMIT)
}

/** The request `$.model.complete` gets, settings included. */
export function guardRequest(
  tool: string,
  input: unknown,
  classification: GateClassification,
  operator: string,
  project: string,
  settings: GuardSettings = GUARD_SETTINGS,
) {
  return {
    model: GUARD_MODEL,
    ...settings,
    system: guardSystem(operator, project),
    prompt: guardPrompt(tool, input, classification),
  }
}

/** Anything but a clean JSON verdict is null, which the ladder turns into ask. */
export function parseGuardAnswer(text: string): GuardVerdict | null {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^```(json)?|```$/g, '').trim())
    if (typeof parsed !== 'object' || parsed === null) return null
    const { action, reason } = parsed as Record<string, unknown>
    if (action !== 'approve' && action !== 'ask' && action !== 'deny') return null
    return { action, reason: `guard: ${typeof reason === 'string' && reason !== '' ? reason : action}` }
  } catch {
    return null
  }
}

export type GuardUsage = { input: number; output: number; cacheRead: number; cacheCreation: number }

/** One `$.model.complete` call of the guard, as the host answered it. */
export type GuardCall = {
  model: string
  maxTokens: number
  thinking?: boolean
  effort?: string
  schema: boolean
  startMs: number
  endMs: number
  answered: boolean
  /** The host's reason when it did not answer: 'empty-reply' is a reply with no text, which is what a spent token cap looks like. */
  unanswered?: string
  /** True when the host applied the schema (structured output). */
  schemaApplied?: boolean
  parsed: boolean
  action?: GuardVerdict['action']
  usage: GuardUsage
}

/** Reads the host's usage object, which counts every output token including thinking. Missing fields are zero. */
export function readUsage(usage: unknown): GuardUsage {
  const u = (typeof usage === 'object' && usage !== null ? usage : {}) as Record<string, unknown>
  const n = (key: string) => (typeof u[key] === 'number' && Number.isFinite(u[key] as number) ? (u[key] as number) : 0)
  return {
    input: n('input_tokens'),
    output: n('output_tokens'),
    cacheRead: n('cache_read_input_tokens'),
    cacheCreation: n('cache_creation_input_tokens'),
  }
}

export type GuardStats = {
  calls: number
  answered: number
  unanswered: Record<string, number>
  parseFailed: number
  verdicts: { approve: number; ask: number; deny: number }
  usage: GuardUsage
  /** The loop guard: calls it stopped, and repeats it let through because the result changed or the call is a poll. */
  loop: { blockedStuck: number; blockedCap: number; repeatsAllowed: number; pollRepeatsAllowed: number }
}

export function emptyGuardStats(): GuardStats {
  return {
    calls: 0,
    answered: 0,
    unanswered: {},
    parseFailed: 0,
    verdicts: { approve: 0, ask: 0, deny: 0 },
    usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    loop: { blockedStuck: 0, blockedCap: 0, repeatsAllowed: 0, pollRepeatsAllowed: 0 },
  }
}

export function addGuardCall(stats: GuardStats, call: GuardCall): void {
  stats.calls += 1
  if (call.answered) stats.answered += 1
  else stats.unanswered[call.unanswered ?? 'unknown'] = (stats.unanswered[call.unanswered ?? 'unknown'] ?? 0) + 1
  if (call.answered && !call.parsed) stats.parseFailed += 1
  if (call.action) stats.verdicts[call.action] += 1
  stats.usage.input += call.usage.input
  stats.usage.output += call.usage.output
  stats.usage.cacheRead += call.usage.cacheRead
  stats.usage.cacheCreation += call.usage.cacheCreation
}

/** The /trace line for the guard; empty when neither the guard model nor the loop guard did anything this session. */
export function guardStatsLine(stats: GuardStats): string {
  const parts: string[] = []
  if (stats.calls > 0) {
    const lost = Object.entries(stats.unanswered).map(([reason, count]) => `${count} ${reason}`)
    parts.push(
      `Guard model ${GUARD_MODEL}: ${stats.calls} calls, ${stats.answered} answered` +
        (lost.length > 0 ? `, ${stats.calls - stats.answered} unanswered (${lost.join(', ')}; each one asks the operator)` : '') +
        (stats.parseFailed > 0 ? `, ${stats.parseFailed} unreadable` : '') +
        `; verdicts ${stats.verdicts.approve} approve / ${stats.verdicts.ask} ask / ${stats.verdicts.deny} deny; ` +
        `tokens ${stats.usage.input} in, ${stats.usage.output} out, ${stats.usage.cacheRead} cache read, ${stats.usage.cacheCreation} cache write.`,
    )
  }
  const l = stats.loop
  if (l.blockedStuck + l.blockedCap + l.repeatsAllowed + l.pollRepeatsAllowed > 0) {
    parts.push(
      `Loop guard: ${l.blockedStuck} blocked (same result), ${l.blockedCap} blocked (repeat cap), ` +
        `${l.repeatsAllowed} repeats allowed past the old limit of two (${l.pollRepeatsAllowed} of them polls).`,
    )
  }
  return parts.join('\n')
}
