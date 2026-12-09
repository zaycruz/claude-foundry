// Shared rig for the guard tests (guard-telemetry.test.ts, loop-guard.test.ts): the host mocked at its
// edges, the store set to the auto tier, every orthanc command answered with `run(line)` (default
// { ok: true }), the guard model answered with `reply`, every AskUserQuestion answered Approve.
// Synthetic stack only.
import type { On } from 'claude-code'
import { mock } from 'claude-code/testing'
import { GUARD_MODEL } from './guard'

export const CLI = 'mcp__foundry__orthanc_cli'
export const MANIFEST = [
  { path: 'configure list', kind: 'local', args: [] },
  { path: 'ontology list', kind: 'read-only', auth: 'bearer-token', args: [] },
  { path: 'dataset create', kind: 'mutation', auth: 'bearer-token', args: [] },
  { path: 'dataset get', kind: 'read-only', auth: 'bearer-token', args: [] },
  { path: 'sql wait', kind: 'read-only', auth: 'bearer-token', args: [] },
]
export const agentJson = (data: unknown) => JSON.stringify({ schema_version: 'foundry-agent-v1', data, meta: {}, warnings: [], errors: [], artifacts: [], pagination: null })

export type Reply = Record<string, unknown>
export type Rig = { requests: Record<string, unknown>[]; asked: string[]; fetches: { url: string; body?: string }[]; reply: Reply; clock: ReturnType<typeof mock.clock> }

export function rig(on: On, run: (line: string) => unknown = () => ({ ok: true })): Rig {
  const h: Rig = {
    requests: [],
    asked: [],
    fetches: [],
    reply: { isAnswered: true, text: '{"action":"approve","reason":"routine"}', usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 }, model: GUARD_MODEL },
    clock: mock.clock(on, { now: 1_700_000_000_000 }),
  }
  const store = new Map<string, unknown>([['approvalMode', 'auto']])
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('session.cwd', () => ({ value: '/tmp' }))
  on('process.run', (_$, e) => {
    let words = e.argv.slice(1).filter(word => word !== '--agent' && word !== '--non-interactive')
    if (words[0] === '--profile') words = words.slice(2)
    const line = words.join(' ')
    const data = line === 'agent-manifest' ? { commands: MANIFEST } : line === 'configure list' ? { profiles: [{ name: 'acme', host: 'acme.example.net', is_default: true, status: 'ok' }] } : run(line)
    return { value: { exitCode: 0, stdout: agentJson(data), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('env.get', (_$, e) => ({ value: ({ HOME: '/home/tester', LANGFUSE_BASE_URL: 'https://lf.example.com', LANGFUSE_PUBLIC_KEY: 'pk-lf-test-1234', LANGFUSE_SECRET_KEY: 'sk-lf-test-5678' } as Record<string, string>)[e.name] }))
  on('env.set', () => ({ value: {} }))
  on('store.get', (_$, e) => ({ value: store.get(e.key) }))
  on('store.set', (_$, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.stat', () => ({ value: { kind: 'other', size: 0, mtimeMs: 0, isLink: false } as never }))
  on('fs.read', (_$, e) => {
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'test: no surface' } }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.id', () => ({ value: 'sess-guard-1' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('classic.SubagentStart', () => ({}))
  on('model.complete', (_$, e) => {
    h.requests.push(e as unknown as Record<string, unknown>)
    return { value: h.reply } as never
  })
  on('http.fetch', (_$, e) => {
    h.fetches.push({ url: e.url, body: typeof e.init?.body === 'string' ? e.init.body : undefined })
    return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
  })
  on('tool.call', (_$, e) => {
    const call = e as unknown as { tool: string; questions?: { question: string }[] }
    if (call.tool !== 'AskUserQuestion') return { result: 'ran' } as never
    const question = call.questions?.[0]?.question ?? ''
    h.asked.push(question)
    return { result: { questions: call.questions, answers: { [question]: 'Approve' } } } as never
  })
  return h
}

