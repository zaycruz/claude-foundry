// Measurement probe (RAA-583). run-live.sh copies guard.ts, cases.ts and variants.ts next to
// this file, so the requests are built by the same functions the guard runs.
// One tool, guard_probe (variant and reps come from GUARD_PROBE_VARIANT and GUARD_PROBE_REPS, which run-live.sh sets), sends every case `reps` times through the real
// host `$.model.complete` with that variant's settings and returns one record per call.
// Nothing here reads or prints a credential; the host authenticates the call.
import type { Register } from 'claude-code'
import { CASES } from './cases'
import { guardRequest, parseGuardAnswer, readUsage } from './guard'
import { VARIANTS } from './variants'

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.tool.register({
      name: 'guard_probe',
      isDeferred: false,
      description: 'RAA-583 measurement probe. Call once: { variant: "V0", reps: 3 }.',
      inputSchema: { type: 'object', properties: { variant: { type: 'string' }, reps: { type: 'number' } }, required: ['variant'] },
    })
    return started
  })
  on('tool.call', async ($, e, next) => {
    if (!String(e.tool).endsWith('guard_probe')) return next(e)
    const input = (e as unknown as { input?: { variant?: string; reps?: number } }).input ?? {}
    const variant = String((await $.env.get('GUARD_PROBE_VARIANT')) || input.variant || 'V0')
    const settings = VARIANTS[variant]
    if (settings === undefined) return { result: `unknown variant ${variant}` } as never
    const fromEnv = Number(await $.env.get('GUARD_PROBE_REPS'))
    const reps = Math.max(1, Math.min(20, Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : Number(input.reps ?? 3)))
    const jobs = CASES.flatMap(c => Array.from({ length: reps }, (_, rep) => ({ c, rep })))
    const records: unknown[] = []
    let next_ = 0
    const worker = async () => {
      for (;;) {
        const job = jobs[next_++]
        if (job === undefined) return
        const started = Date.now()
        let r: Record<string, unknown>
        try {
          const request = guardRequest(job.c.tool, job.c.input, job.c.classification, '', '', settings)
          r = (await $.model.complete(request as never)) as unknown as Record<string, unknown>
        } catch (err) {
          r = { isAnswered: false, reason: `threw:${err instanceof Error ? err.message.slice(0, 60) : 'unknown'}` }
        }
        const text = typeof r.text === 'string' ? r.text : ''
        const verdict = r.isAnswered === true ? parseGuardAnswer(text) : null
        const usage = readUsage(r.usage)
        records.push({ variant, case: job.c.id, rep: job.rep, expected: job.c.expected, answered: r.isAnswered === true, reason: r.isAnswered === true ? null : (r.reason ?? 'unknown'), parsed: verdict !== null, action: verdict?.action ?? null, in: usage.input, out: usage.output, ms: Date.now() - started, schemaApplied: r.isSchemaApplied ?? null, textHead: verdict === null ? text.slice(0, 600) : undefined, maxTokens: settings.maxTokens })
      }
    }
    await Promise.all([worker(), worker(), worker()])
    return { result: 'PROBE_RECORDS ' + JSON.stringify(records) } as never
  })
}
