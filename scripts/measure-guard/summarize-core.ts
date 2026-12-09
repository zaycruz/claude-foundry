// Pure part of summarize.mjs (no I/O), so the host test kit can import it.
const pct = (n: number, d: number) => (d === 0 ? 'n/a' : `${Math.round((100 * n) / d)}%`)
const q = (xs: number[], p: number) => {
  if (xs.length === 0) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]
}
const mean = (xs: number[]) => (xs.length === 0 ? 0 : Math.round(xs.reduce((a, b) => a + b, 0) / xs.length))

export type Rec = { variant?: string; maxTokens?: number; answered: boolean; reason?: string | null; parsed: boolean; action: string | null; expected: string; in: number; out: number; ms: number }

export function summarize(records: Rec[]) {
  const n = records.length
  const answered = records.filter(r => r.answered)
  const unanswered = records.filter(r => !r.answered)
  const parsed = records.filter(r => r.parsed)
  const reasons: Record<string, number> = {}
  for (const r of unanswered) reasons[String(r.reason)] = (reasons[String(r.reason)] ?? 0) + 1
  const out = records.map(r => r.out)
  return {
    variant: records[0]?.variant ?? '?',
    maxTokens: records[0]?.maxTokens ?? 0,
    calls: n,
    answered: pct(answered.length, n),
    parsed: pct(parsed.length, n),
    unanswered: unanswered.length,
    reasons,
    agree: pct(parsed.filter(r => r.action === r.expected).length, n),
    failClosed: pct(records.filter(r => !r.parsed).length, n),
    outMean: mean(out),
    outP95: q(out, 95),
    outMax: Math.max(0, ...out),
    inMean: mean(records.map(r => r.in)),
    msMedian: q(records.map(r => r.ms), 50),
    msP95: q(records.map(r => r.ms), 95),
  }
}

export type Row = ReturnType<typeof summarize>

export function table(rows: Row[]) {
  const head = '| variant | max_tokens | calls | answered | verdict parsed | unanswered (reason) | agree w/ labels | out tok mean / p95 / max | in tok mean | latency median / p95 ms |'
  const sep = '|---|---|---|---|---|---|---|---|---|---|'
  const lines = rows.map((s) => `| ${s.variant} | ${s.maxTokens} | ${s.calls} | ${s.answered} | ${s.parsed} | ${s.unanswered}${s.unanswered ? ` (${Object.entries(s.reasons).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''} | ${s.agree} | ${s.outMean} / ${s.outP95} / ${s.outMax} | ${s.inMean} | ${s.msMedian} / ${s.msP95} |`)
  return [head, sep, ...lines].join('\n')
}

