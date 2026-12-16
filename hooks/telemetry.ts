// Trace export: one OTLP trace per Foundry turn, sent to any OTLP/HTTP
// collector (Langfuse's /api/public/otel among them). Pure functions: the
// hooks hold the state and do the fetch. Every exported value is redacted at
// source; a value that cannot be serialized is dropped, never sent raw.

export type TraceConfig = { url: string; headers: Record<string, string>; host: string; toolIo: boolean }

export type TraceEnv = Partial<Record<string, string>>

export const TRACE_ENV_KEYS: readonly string[] = [
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'LANGFUSE_BASE_URL',
  'LANGFUSE_HOST',
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'FOUNDRY_OTEL',
  'FOUNDRY_OTEL_TOOL_IO',
  'PALANTIR_AGENT_OTEL_TOOL_IO',
  'OTEL_SERVICE_NAME',
  'OTEL_RESOURCE_ATTRIBUTES',
  'FOUNDRY_OTEL_REDACT_DOMAINS',
  'FOUNDRY_TRACE_ENV',
  'FOUNDRY_TRACE_SANDBOX_PROFILES',
  'FOUNDRY_TRACE_FULL_IO',
  'FOUNDRY_TRACE_STEP_GENERATIONS',
]

/**
 * An env file read as data, never run: `[export ]KEY=VALUE` lines for the
 * TRACE_ENV_KEYS only, quotes stripped. A value that is a 1Password reference
 * (op://vault/item/field) is returned in `refs` for the caller to resolve
 * through `op read` by argv; anything that looks like shell ($, `) is dropped,
 * and a credential written literally is ignored and named in `literalSecrets`.
 */
// Keys that carry credentials: in the file they must be op:// references, so
// the file itself holds nothing secret even if something reads it.
const SECRET_ENV_KEYS = new Set(['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'OTEL_EXPORTER_OTLP_HEADERS'])
// A URL with userinfo or a query string can carry a credential too.
const URL_ENV_KEYS = new Set(['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'LANGFUSE_BASE_URL', 'LANGFUSE_HOST'])

export function parseEnvFile(text: string): { env: TraceEnv; refs: Record<string, string>; literalSecrets: string[] } {
  const env: TraceEnv = {}
  const refs: Record<string, string> = {}
  const literalSecrets: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)=(.*)$/.exec(raw)
    if (!match || !TRACE_ENV_KEYS.includes(match[1]!)) continue
    let value = match[2]!.trim()
    const quoted = /^(["'])(.*)\1$/.exec(value)
    if (quoted) value = quoted[2]!
    else value = value.replace(/\s+#.*$/, '')
    if (value === '' || /[`$]/.test(value)) continue
    if (/^op:\/\/.+/.test(value)) refs[match[1]!] = value
    else if (SECRET_ENV_KEYS.has(match[1]!)) literalSecrets.push(match[1]!)
    else if (URL_ENV_KEYS.has(match[1]!) && /^[a-z]+:\/\/[^/?#]*@|\?/i.test(value)) literalSecrets.push(match[1]!)
    else env[match[1]!] = value
  }
  return { env, refs, literalSecrets }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function utf8(text: string): number[] {
  const out: number[] = []
  for (const char of text) {
    const code = char.codePointAt(0)!
    if (code < 0x80) out.push(code)
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63))
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
  }
  return out
}

export function base64(text: string): string {
  const bytes = utf8(text)
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const [a, b, c] = [bytes[index]!, bytes[index + 1], bytes[index + 2]]
    out += BASE64[a >> 2]! + BASE64[((a & 3) << 4) | ((b ?? 0) >> 4)]!
    out += b === undefined ? '=' : BASE64[((b & 15) << 2) | ((c ?? 0) >> 6)]!
    out += c === undefined ? '=' : BASE64[c & 63]!
  }
  return out
}

/** `k=v,k2=v2`, values percent-decoded, as the OTel spec writes OTEL_EXPORTER_OTLP_HEADERS. */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const pair of (raw ?? '').split(',')) {
    const at = pair.indexOf('=')
    if (at <= 0) continue
    try {
      headers[pair.slice(0, at).trim()] = decodeURIComponent(pair.slice(at + 1).trim())
    } catch {
      headers[pair.slice(0, at).trim()] = pair.slice(at + 1).trim()
    }
  }
  return headers
}

/** Where traces go, or null when tracing is off or unconfigured. OTEL_* first, then LANGFUSE_*. */
export function traceConfig(env: TraceEnv): TraceConfig | null {
  if ((env.FOUNDRY_OTEL ?? '').toLowerCase() === 'off') return null
  const toolIo = ![env.FOUNDRY_OTEL_TOOL_IO, env.PALANTIR_AGENT_OTEL_TOOL_IO].some(value => (value ?? '').toLowerCase() === 'off')
  const exact = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  let url = exact || (base ? `${base.replace(/\/$/, '')}/v1/traces` : '')
  let headers = parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS)
  const langfuse = (env.LANGFUSE_BASE_URL || env.LANGFUSE_HOST)?.trim()
  if (url === '' && langfuse && env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY) {
    url = `${langfuse.replace(/\/$/, '')}/api/public/otel/v1/traces`
    headers = { Authorization: `Basic ${base64(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`)}` }
  }
  if (!/^https?:\/\//.test(url)) return null
  const host = /^https?:\/\/([^/?#]+)/.exec(url)?.[1]?.replace(/^[^@]*@/, '') ?? ''
  return { url, headers: { ...headers, 'Content-Type': 'application/json' }, host, toolIo }
}

/** The OTel resource: service name and OTEL_RESOURCE_ATTRIBUTES (k=v,…), plus the mod's own. */
export function resourceAttributes(env: TraceEnv, profile: string | null): Record<string, string> {
  return {
    'service.name': env.OTEL_SERVICE_NAME?.trim() || 'claude-foundry',
    ...parseOtlpHeaders(env.OTEL_RESOURCE_ATTRIBUTES),
    'agent.harness': 'claude-code',
    ...(profile ? { 'palantir.agent.profile': profile } : {}),
  }
}

export type TraceEnvironment = 'zap-sandbox' | 'client-prod' | 'eval'
export type TenantClass = 'internal-sandbox' | 'client' | 'eval'
export type TraceTenancy = {
  environment: TraceEnvironment
  profile: string
  tenantClass: TenantClass
  trainingEligible: boolean
}

/** The fail-closed answer: a trace nobody vouched for is client data and never training data. */
export const CLIENT_TENANCY: Omit<TraceTenancy, 'profile'> = { environment: 'client-prod', tenantClass: 'client', trainingEligible: false }

/** FOUNDRY_TRACE_SANDBOX_PROFILES: profile names, comma- or space-separated; exact, case-sensitive, no wildcards. */
export function sandboxProfiles(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(/[\s,]+/)
      .map(name => name.trim())
      .filter(name => name !== '' && !/[*?]/.test(name)),
  )
}

/**
 * Which tenant a trace belongs to, and whether it may be used for training.
 * Fail-closed: anything not explicitly matched below is client-prod, client,
 * not training-eligible.
 *  - FOUNDRY_TRACE_ENV=client-prod wins over everything, the allowlist included.
 *  - FOUNDRY_TRACE_ENV=eval marks an eval run.
 *  - zap-sandbox needs the active profile in FOUNDRY_TRACE_SANDBOX_PROFILES, with
 *    FOUNDRY_TRACE_ENV unset or zap-sandbox; FOUNDRY_TRACE_ENV=zap-sandbox alone
 *    is not enough, so a stray variable cannot relabel a client profile.
 *  - Any other FOUNDRY_TRACE_ENV value is client-prod.
 * Training-eligible exactly when the environment is zap-sandbox or eval.
 */
export function classifyTrace(env: TraceEnv, profile: string | null | undefined): TraceTenancy {
  const name = profile?.trim() || ''
  const shown = name || 'unset'
  const declared = env.FOUNDRY_TRACE_ENV?.trim().toLowerCase() ?? ''
  if (declared === 'eval') return { environment: 'eval', profile: shown, tenantClass: 'eval', trainingEligible: true }
  if ((declared === '' || declared === 'zap-sandbox') && name !== '' && sandboxProfiles(env.FOUNDRY_TRACE_SANDBOX_PROFILES).has(name)) {
    return { environment: 'zap-sandbox', profile: shown, tenantClass: 'internal-sandbox', trainingEligible: true }
  }
  return { ...CLIENT_TENANCY, profile: shown }
}

/** FOUNDRY_TRACE_FULL_IO: on for 1, true or on (any case); anything else, unset included, is off. */
export function fullIoRequested(env: TraceEnv): boolean {
  return ['1', 'true', 'on'].includes(env.FOUNDRY_TRACE_FULL_IO?.trim().toLowerCase() ?? '')
}

/**
 * Per-step generations from the session transcript: asked for by
 * FOUNDRY_TRACE_STEP_GENERATIONS, or by FOUNDRY_TRACE_FULL_IO, with the same
 * spelling (1, true, on). Asking is not enough: fullIoAllowed gates each turn.
 */
export function stepGenerationsRequested(env: TraceEnv): boolean {
  return fullIoRequested(env) || ['1', 'true', 'on'].includes(env.FOUNDRY_TRACE_STEP_GENERATIONS?.trim().toLowerCase() ?? '')
}

/**
 * The full-I/O gate, fail-closed: on only when the operator asked for it AND
 * the turn is training-eligible (zap-sandbox or eval). A client-prod or
 * unclassified turn never gets full I/O, whatever FOUNDRY_TRACE_FULL_IO says.
 */
export function fullIoAllowed(requested: boolean, tenancy: TraceTenancy | undefined): boolean {
  if (requested !== true || tenancy === undefined) return false
  return tenancy.trainingEligible === true && (tenancy.environment === 'zap-sandbox' || tenancy.environment === 'eval')
}

/** The Langfuse public API base for a trace URL that ends in /api/public/otel/v1/traces; null for other collectors. */
export function langfuseApiBase(config: TraceConfig): string | null {
  const match = /^(.*\/api\/public)\/otel\/v1\/traces\/?$/.exec(config.url)
  return match ? match[1]! : null
}

// Redaction: field names, then patterns, then URLs, before the 64 KiB cap,
// so a secret can never straddle the cut.
const FIELD_MAX_CHARS = 64 * 1024
const REDACTED = '[REDACTED]'
const SUBSTRING_KEY_TERMS = [
  'token', 'secret', 'password', 'apikey', 'api_key', 'api-key', 'authorization', 'bearer', 'cookie',
  'credential', 'privatekey', 'private_key', 'private-key', 'ssn', 'cardnumber', 'card_number', 'card-number',
  'rid', 'org', 'tenant', 'space', 'host', 'cluster', 'node', 'vmid', 'ctid', 'amount', 'balance', 'price',
]
const EXACT_KEY_TERMS = new Set(['name', 'address', 'street', 'city'])
const KEY_REDACTION_EXEMPT = new Set(['userid', 'user_id', 'sessionid', 'session_id'])

export function isSensitiveKey(key: string): boolean {
  const lowered = key.toLowerCase()
  if (KEY_REDACTION_EXEMPT.has(lowered)) return false
  return EXACT_KEY_TERMS.has(lowered) || SUBSTRING_KEY_TERMS.some(term => lowered.includes(term))
}

function redactUrls(value: string): string {
  return value.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s"')\]]+)/gi, (_whole, scheme: string, rest: string) => {
    let out = rest.replace(/^[^:@/?#]+(:[^@/?#]*)?@/, `${REDACTED}@`)
    out = out.replace(/\?[^#\s]*/, `?${REDACTED}`)
    out = out.replace(/(hooks\.slack\.com\/services\/)[^?\s]*/i, `$1${REDACTED}`)
    out = out.replace(/(\/)[A-Za-z0-9_-]{20,}(?=\/|$)/g, `$1${REDACTED}`)
    return scheme + out
  })
}

// Token prefixes match without a leading boundary: a token glued to other text still goes.
const REDACTION_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /sk-(proj|ant|svcacct)-[A-Za-z0-9_-]{20,}/g,
  /[sr]k_live_[A-Za-z0-9]{20,}\b/g,
  /github_pat_[A-Za-z0-9_]{22,}\b/g,
  /gh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
  /A[KS]IA[0-9A-Z]{16}\b/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
  /\b[0-9]{4}[- ]?[0-9]{4}[- ]?[0-9]{4}[- ]?[0-9]{4}\b/g,
  /\b(?:10|100)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g,
  /\b(?:172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g,
  /(?<![A-Za-z0-9.-])[A-Za-z0-9][A-Za-z0-9.-]{0,252}\.(?:local|internal|lan|corp|palantirfoundry\.com|palantircloud\.com)\b/gi,
  /\+?[0-9][0-9 .-]{7,}[0-9]/g,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}\b/gi,
  /npm_[A-Za-z0-9]{30,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{0,40}(password|passwd|pwd|token|secret|api[-_]?key|private[-_]?key|credential)[A-Za-z0-9_-]{0,40}["']?\s*[=:]\s*["']?[^\s&"',}]{4,}/gi,
  /\b(pk|sk)-lf-[A-Za-z0-9-]{6,}/g,
  /Authorization["']?\s*[=:]\s*["']?(Basic|Bearer)?(\s|%20)*[A-Za-z0-9._~+/=%-]{6,}/gi,
  /Basic%20[A-Za-z0-9+/=%]{8,}/gi,
  /(\s-u\s+|--user[=\s]+)\S+:\S+/g,
  /\bri\.[a-z0-9-]+\.[a-z0-9-]*\.[A-Za-z0-9._-]+/g,
]

const SECRET_FLAG = /^--?(password|passwd|token|secret|api-?key|api-?token|bearer-?token|access-?token|refresh-?token|auth-?token|client-?secret|key|auth|credential|private-key)$/i

/** An args array with the value after a secret-bearing flag (and --flag=value) redacted. */
export function redactArgs(args: readonly unknown[]): unknown[] {
  return args.map((arg, index) => {
    if (typeof arg !== 'string') return arg
    const joined = /^(--?[A-Za-z-]+)=/.exec(arg)
    if (joined && SECRET_FLAG.test(joined[1]!)) return `${joined[1]}=${REDACTED}`
    const previous = args[index - 1]
    return typeof previous === 'string' && SECRET_FLAG.test(previous) ? REDACTED : arg
  })
}

/** Extra hostname suffixes to redact (FOUNDRY_OTEL_REDACT_DOMAINS, comma-separated). */
export function domainPatterns(raw: string | undefined): RegExp[] {
  return (raw ?? '')
    .split(',')
    .map(domain => domain.trim().replace(/^\.+/, ''))
    .filter(domain => /^[A-Za-z0-9.-]+$/.test(domain))
    .map(domain => new RegExp(`(?<![A-Za-z0-9.-])[A-Za-z0-9][A-Za-z0-9.-]{0,252}\\.${domain.replace(/\./g, '\\.')}\\b`, 'gi'))
}

/** Exact hostname pattern for redacting the active Foundry stack host, or null if blank/invalid. */
export function hostPattern(raw: string | undefined): RegExp | null {
  const host = (raw ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/^[^@]*@/, '')
    .replace(/:\d+$/, '')
  if (!host || !/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(host)) return null
  return new RegExp(`(?<![A-Za-z0-9.-])${host.replace(/\./g, '\\.')}(?![A-Za-z0-9.-])`, 'gi')
}

/**
 * Linear-time scan over non-JSON or truncated JSON strings (e.g. spilled
 * 20 KB envelopes or `<tool_use_error>` stderr wrappers) to redact JSON
 * `"key": "value"` and `"key": 123` pairs where `isSensitiveKey(key)` holds.
 */
export function redactJsonKeyValues(text: string): string {
  if (!text.includes('":')) return text
  const keyPattern = /"([A-Za-z0-9_.-]{1,64})"\s*:\s*/g
  let out = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = keyPattern.exec(text)) !== null) {
    if (match.index < cursor) continue
    const key = match[1]!
    if (!isSensitiveKey(key)) continue
    const valueStart = match.index + match[0].length
    const first = text[valueStart]
    if (first === '"') {
      let end = valueStart + 1
      while (end < text.length) {
        const ch = text[end]!
        if (ch === '\\') {
          end += 2
          continue
        }
        if (ch === '"') break
        end += 1
      }
      const closed = end < text.length && text[end] === '"'
      out += text.slice(cursor, valueStart) + `"${REDACTED}"`
      cursor = closed ? end + 1 : text.length
      keyPattern.lastIndex = cursor
    } else if (first !== undefined && /[-0-9tfn]/i.test(first)) {
      let end = valueStart
      while (end < text.length && /[A-Za-z0-9.+-]/.test(text[end]!)) end += 1
      if (end > valueStart) {
        out += text.slice(cursor, valueStart) + `"${REDACTED}"`
        cursor = end
        keyPattern.lastIndex = cursor
      }
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor)
}

export function redactString(value: string, extra: readonly RegExp[] = []): string {
  let out = redactJsonKeyValues(value)
  out = redactUrls(out)
  for (const pattern of [...REDACTION_PATTERNS, ...extra]) out = out.replace(pattern, REDACTED)
  return out
}

const cap = (value: string) => (value.length > FIELD_MAX_CHARS ? `${value.slice(0, FIELD_MAX_CHARS)}[TRUNCATED]` : value)

/** The bound on one full-I/O payload (FOUNDRY_TRACE_FULL_IO): 32 KiB of UTF-8, the marker included. */
export const FULL_IO_MAX_BYTES = 32 * 1024
const TRUNCATED_MARKER = '[TRUNCATED]'

function utf8Length(code: number): number {
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
}

/** At most `maxBytes` of UTF-8, cut on a code point and marked; for text already redacted. */
export function capBytes(value: string, maxBytes: number): string {
  let total = 0
  for (const char of value) {
    total += utf8Length(char.codePointAt(0)!)
    if (total > maxBytes) break
  }
  if (total <= maxBytes) return value
  const budget = maxBytes - TRUNCATED_MARKER.length
  let used = 0
  let out = ''
  for (const char of value) {
    const size = utf8Length(char.codePointAt(0)!)
    if (used + size > budget) break
    used += size
    out += char
  }
  return out + TRUNCATED_MARKER
}

/**
 * Full-I/O JSON for one attribute: serializePayload's redaction (keys,
 * patterns, URLs, hosts) runs on the whole value first, then the 32 KiB
 * bound, so a secret can never straddle the cut.
 */
export function serializeFullIo(value: unknown, extra: readonly RegExp[] = []): string | undefined {
  const redacted = serializePayload(value, extra)
  return redacted === undefined ? undefined : capBytes(redacted, FULL_IO_MAX_BYTES)
}

/** What a tool call answered, as a span shows it: the refusal, else its text or result. */
export function toolOutput(ran: unknown): unknown {
  const result = isRecord(ran) ? ran : {}
  return typeof result.deny === 'string' ? result.deny : (result.text ?? result.result)
}

/**
 * The input and output a non-Foundry tool call (Read, Write, Edit, Bash, any
 * other) adds under FOUNDRY_TRACE_FULL_IO: redacted, then bounded. It is held
 * apart from the span and joined to it only at export, when fullIoAllowed holds
 * for the turn; a Foundry call returns nothing here (its I/O is the span's own).
 */
export function fullToolIo(params: { foundry: boolean; input: unknown; ran: unknown; redact?: readonly RegExp[] }): { input?: string; output?: string } | undefined {
  if (params.foundry) return undefined
  const extra = params.redact ?? []
  const input = serializeFullIo(params.input, extra)
  const output = serializeFullIo(toolOutput(params.ran), extra)
  if (input === undefined && output === undefined) return undefined
  return { ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}) }
}

/** Redacted, capped JSON for one attribute; undefined when the value cannot be serialized. */
export function serializePayload(value: unknown, extra: readonly RegExp[] = []): string | undefined {
  const json = redactedJson(value, extra)
  return json === undefined ? undefined : cap(json)
}

/** serializePayload's redaction (keys, nested JSON, flag values, patterns, URLs) with no cap: for a caller that bounds the whole after. */
function redactedJson(value: unknown, extra: readonly RegExp[]): string | undefined {
  if (value === undefined || value === null) return undefined
  try {
    const json = JSON.stringify(value, (key, item: unknown) => {
      if (key && isSensitiveKey(key)) return REDACTED
      if (Array.isArray(item)) return redactArgs(item)
      if (typeof item !== 'string') return item
      // A JSON document carried as a string (an Orthanc envelope) is redacted by key too.
      if (/^\s*[[{]/.test(item)) {
        let parsed: unknown
        try {
          parsed = JSON.parse(item)
        } catch {}
        if (typeof parsed === 'object' && parsed !== null) {
          const nested = redactedJson(parsed, extra)
          try {
            return JSON.parse(nested ?? 'null')
          } catch {
            return nested
          }
        }
      }
      return redactString(item, extra)
    })
    return json
  } catch {
    return undefined
  }
}

export type SpanRecord = {
  spanId: string
  parentSpanId?: string
  name: string
  startMs: number
  endMs: number
  attributes: Record<string, string | number | boolean | string[]>
  error?: string
}

export function randomHex(length: number): string {
  let out = ''
  while (out.length < length) out += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return out.slice(0, length)
}

function attributeValue(value: string | number | boolean | string[]) {
  if (Array.isArray(value)) return { arrayValue: { values: value.map(item => ({ stringValue: item })) } }
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: value } : { doubleValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  return { stringValue: value }
}

const attributes = (record: Record<string, string | number | boolean | string[]>) =>
  Object.entries(record).map(([key, value]) => ({ key, value: attributeValue(value) }))

const nanos = (ms: number) => `${Math.round(ms)}000000`

/** One trace as an OTLP/JSON ExportTraceServiceRequest body. */
export function otlpBody(traceId: string, resource: Record<string, string>, spans: readonly SpanRecord[]): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: attributes(resource) },
        scopeSpans: [
          {
            scope: { name: 'claude-foundry' },
            spans: spans.map(span => ({
              traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: 1,
              startTimeUnixNano: nanos(span.startMs),
              endTimeUnixNano: nanos(Math.max(span.endMs, span.startMs)),
              attributes: attributes(span.attributes),
              // The error is a guard sentence about a real call, and the same
              // sentence leaves in `foundry.gate.reason` redacted: this is the
              // export boundary, so nothing leaves raw even if a caller forgot.
              status: span.error ? { code: 2, message: redactString(span.error).slice(0, 500) } : { code: 1 },
            })),
          },
        ],
      },
    ],
  })
}

// ---------- Orthanc & Foundry structured telemetry ----------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const OFF_FLAG_VALUES = new Set(['false', '0', 'no', 'off'])

function hasFlag(args: readonly string[], names: readonly string[]): boolean {
  return args.some(raw => {
    const clean = raw.replace(/^['"]|['"]$/g, '').trim().toLowerCase()
    const eq = clean.indexOf('=')
    if (eq < 0) return names.includes(clean)
    return names.includes(clean.slice(0, eq)) && !OFF_FLAG_VALUES.has(clean.slice(eq + 1))
  })
}

export type BashOrthancCall = {
  path: string
  group: string
  hasApply: boolean
  hasDryRun: boolean
  hasYes: boolean
  hasDetach: boolean
  hasWait: boolean
  hasNoWait: boolean
  hasForce: boolean
  /** The call asked orthanc for help (`--help`, `-h`) rather than running it. */
  hasHelp?: boolean
}

const SHELL_WRAPPERS = new Set(['env', 'command', 'nohup', 'exec', 'sudo', 'time', 'nice', 'xargs'])
const ORTHANC_VALUE_FLAGS = new Set(['--profile', '--format', '-f'])
const ORTHANC_BOOL_FLAGS = new Set(['--agent', '--non-interactive', '--debug', '--json', '--quiet', '-q', '--help', '-h', '--version', '-V'])

function splitShellWords(segment: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current !== '') {
        words.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current !== '') words.push(current)
  return words
}

function splitShellSegments(commandLine: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    const two = commandLine.slice(i, i + 2)
    if (two === '&&' || two === '||') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

function isOrthancBinaryWord(word: string): boolean {
  if (word === '$ORTHANC_BIN' || word === '${ORTHANC_BIN}') return true
  const base = word.split('/').at(-1) ?? word
  return base === 'orthanc'
}

/**
 * Parse Orthanc CLI invocations from a Bash command line, handling chained
 * commands (`&&`, `||`, `;`, `|`), wrappers (`env`, `timeout`, `nohup`), and
 * nested `sh -c` / `bash -c` subshells. Pure and conservative: skips non-command
 * mentions like `grep orthanc README.md`.
 */
export function parseBashOrthancCommands(commandLine: string, knownPaths?: ReadonlySet<string>, depth = 0): BashOrthancCall[] {
  if (!commandLine || depth > 2) return []
  const calls: BashOrthancCall[] = []
  for (const segment of splitShellSegments(commandLine)) {
    const words = splitShellWords(segment)
    let index = 0
    while (index < words.length) {
      const w = words[index]!
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
        index += 1
        continue
      }
      const base = w.split('/').at(-1) ?? w
      if (SHELL_WRAPPERS.has(base)) {
        index += 1
        while (index < words.length && words[index]!.startsWith('-')) {
          const flag = words[index]!
          index += 1
          if (['-u', '-n', '-I', '-P'].includes(flag) && index < words.length && !flag.includes('=')) index += 1
        }
        continue
      }
      if (base === 'timeout') {
        index += 1
        while (index < words.length && words[index]!.startsWith('-')) index += 1
        if (index < words.length) index += 1 // duration
        continue
      }
      break
    }
    if (index >= words.length) continue
    const head = words[index]!
    const headBase = head.split('/').at(-1) ?? head
    // Unwrap `sh -c '...'` / `bash -lc "..."`
    if ((headBase === 'sh' || headBase === 'bash' || headBase === 'zsh') && index + 2 < words.length && /^-[a-z]*c$/i.test(words[index + 1]!)) {
      calls.push(...parseBashOrthancCommands(words[index + 2]!, knownPaths, depth + 1))
      continue
    }
    if (!isOrthancBinaryWord(head)) continue

    const tail = words.slice(index + 1)
    const subwords: string[] = []
    for (let i = 0; i < tail.length; i += 1) {
      const token = tail[i]!
      if (token === '--') break
      if (token.startsWith('-')) {
        const eq = token.indexOf('=')
        const flag = (eq >= 0 ? token.slice(0, eq) : token).toLowerCase()
        if (ORTHANC_VALUE_FLAGS.has(flag) && eq < 0) i += 1
        else if (!ORTHANC_BOOL_FLAGS.has(flag) && subwords.length === 0 && eq < 0 && i + 1 < tail.length && !tail[i + 1]!.startsWith('-')) {
          // Skip unknown leading global flag's value if any
        }
        continue
      }
      if (subwords.length < 4 && /^[a-z0-9][a-z0-9-]*$/i.test(token)) subwords.push(token.toLowerCase())
      else break
    }
    let path = ''
    if (knownPaths && knownPaths.size > 0 && subwords.length > 0) {
      for (let len = subwords.length; len >= 1; len -= 1) {
        const candidate = subwords.slice(0, len).join(' ')
        if (knownPaths.has(candidate)) {
          path = candidate
          break
        }
      }
    }
    const asksHelp = hasFlag(tail, ['--help', '-h'])
    if (!path && subwords.length > 0) path = subwords.slice(0, 3).join(' ')
    if (!path && asksHelp) path = 'help'
    if (!path && hasFlag(tail, ['--version', '-V'])) path = 'version'
    const group = path.split(' ')[0] || undefined
    if (!group) continue
    calls.push({
      path,
      group,
      hasApply: hasFlag(tail, ['--apply']),
      hasDryRun: hasFlag(tail, ['--dry-run']),
      hasYes: hasFlag(tail, ['--yes', '--approve-all']),
      hasDetach: hasFlag(tail, ['--detach']),
      hasWait: hasFlag(tail, ['--wait']),
      hasNoWait: hasFlag(tail, ['--no-wait']),
      hasForce: hasFlag(tail, ['--force']),
      ...(asksHelp ? { hasHelp: true } : {}),
    })
  }
  return calls
}

export type OrthancInvocation = {
  tool: string
  command?: string
  commands?: string[]
  group?: string
  kind?: string
  args?: string[]
  hasApply?: boolean
  hasDryRun?: boolean
  hasYes?: boolean
  hasDetach?: boolean
  hasWait?: boolean
  hasNoWait?: boolean
  hasForce?: boolean
  intendedMode?: 'plan' | 'apply' | 'read' | 'local' | 'help'
  helpGroup?: string
  helpCommand?: string
  helpQuery?: string
  mcpServer?: string
  mcpTool?: string
}

export function extractOrthancInvocation(
  tool: string,
  input: Record<string, unknown>,
  options: { command?: string; manifestKind?: string; hasApplyFlag?: boolean; knownPaths?: ReadonlySet<string> } = {},
): OrthancInvocation {
  if (tool === 'mcp__foundry__orthanc_cli') {
    const command = (options.command ?? asNonEmptyString(input.command)?.replace(/\s+/g, ' '))?.toLowerCase()
    const args = Array.isArray(input.args) ? input.args.map(String) : []
    const hasApply = hasFlag(args, ['--apply'])
    const hasDryRun = hasFlag(args, ['--dry-run'])
    const hasYes = hasFlag(args, ['--yes', '--approve-all'])
    const hasDetach = hasFlag(args, ['--detach'])
    const hasWait = hasFlag(args, ['--wait'])
    const hasNoWait = hasFlag(args, ['--no-wait'])
    const hasForce = hasFlag(args, ['--force'])
    const kind = options.manifestKind
    let intendedMode: OrthancInvocation['intendedMode']
    if (kind === 'read-only') intendedMode = 'read'
    else if (kind === 'local') intendedMode = 'local'
    else if (kind === 'mutation') {
      if (hasDryRun) intendedMode = 'plan'
      else if (hasApply) intendedMode = 'apply'
      else if (options.hasApplyFlag === true) intendedMode = 'plan'
      else intendedMode = 'apply'
    } else if (hasDryRun) intendedMode = 'plan'
    else if (hasApply) intendedMode = 'apply'
    return {
      tool,
      ...(command ? { command, group: command.split(' ')[0] } : {}),
      ...(kind ? { kind } : {}),
      args,
      hasApply,
      hasDryRun,
      hasYes,
      hasDetach,
      hasWait,
      hasNoWait,
      hasForce,
      ...(intendedMode ? { intendedMode } : {}),
    }
  }
  if (tool === 'mcp__foundry__orthanc_help') {
    const helpCommand = asNonEmptyString(input.command)?.replace(/\s+/g, ' ').toLowerCase()
    const helpGroup = asNonEmptyString(input.group)?.toLowerCase()
    const helpQuery = asNonEmptyString(input.query)
    return {
      tool,
      kind: 'help',
      intendedMode: 'help',
      ...(helpCommand ? { command: helpCommand, group: helpCommand.split(' ')[0], helpCommand } : helpGroup ? { group: helpGroup, helpGroup } : {}),
      ...(helpQuery ? { helpQuery } : {}),
    }
  }
  if (tool === 'Bash' && typeof input.command === 'string') {
    const calls = parseBashOrthancCommands(input.command, options.knownPaths)
    if (calls.length > 0) {
      const primary = calls[0]!
      const uniqueCommands = [...new Set(calls.map(c => c.path))]
      const hasApply = calls.some(c => c.hasApply)
      const hasDryRun = calls.some(c => c.hasDryRun)
      return {
        tool,
        command: primary.path,
        ...(uniqueCommands.length > 1 ? { commands: uniqueCommands } : {}),
        group: primary.group,
        hasApply,
        hasDryRun,
        hasYes: calls.some(c => c.hasYes),
        hasDetach: calls.some(c => c.hasDetach),
        hasWait: calls.some(c => c.hasWait),
        hasNoWait: calls.some(c => c.hasNoWait),
        hasForce: calls.some(c => c.hasForce),
        // A Bash call that only asked for help names it as help, the same way the
        // help tool does, so a later reader can tell a help call from a run.
        ...(hasDryRun ? { intendedMode: 'plan' as const } : hasApply ? { intendedMode: 'apply' as const } : calls.some(c => c.hasHelp) ? { intendedMode: 'help' as const } : {}),
      }
    }
  }
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/i.exec(tool)
  if (mcp) {
    return { tool, mcpServer: mcp[1], mcpTool: mcp[2] }
  }
  return { tool }
}

export type OrthancOutcome = {
  schemaVersion?: string
  operation?: string
  contract?: string
  mode?: string
  changed?: boolean
  isError: boolean
  errorType?: string
  errorMessage?: string
  errorCount?: number
  retryable?: boolean
  warningCodes?: string[]
  warningCount?: number
  paginated?: boolean
  truncated?: boolean
  exitCode?: number
  foundryTraceId?: string
  uncertainMutation?: boolean
  notRun?: boolean
}

/**
 * Extract a JSON envelope object from raw tool text (plain JSON, `<tool_use_error>Exit code N\n{...}`,
 * or spilled/multiline stdout). Returns null when no JSON object can be parsed.
 */
export function extractJsonEnvelope(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) return parsed
    } catch {}
  }
  // `<tool_use_error>Exit code 1\n{...}` or header lines before `{`
  const braceAt = trimmed.search(/(?:^|\n)\{/)
  if (braceAt >= 0) {
    const start = trimmed[braceAt] === '{' ? braceAt : braceAt + 1
    let candidate = trimmed.slice(start)
    if (candidate.endsWith('... truncated')) candidate = candidate.slice(0, -'... truncated'.length).trimEnd()
    // Strip trailing `</tool_use_error>` if present
    candidate = candidate.replace(/\s*<\/tool_use_error>\s*$/, '')
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (isRecord(parsed)) return parsed
    } catch {}
  }
  return null
}

function findTraceId(obj: unknown, depth = 0): string | undefined {
  if (depth > 3 || !isRecord(obj)) return undefined
  for (const key of ['foundryTraceId', 'foundry_trace_id', 'traceId', 'trace_id', 'errorInstanceId', 'error_instance_id']) {
    const val = asNonEmptyString(obj[key])
    if (val && !val.startsWith('ri.')) return val
  }
  for (const nestedKey of ['meta', 'data', 'details']) {
    if (nestedKey in obj) {
      const found = findTraceId(obj[nestedKey], depth + 1)
      if (found) return found
    }
  }
  return undefined
}

function firstErrorField(text: string): string | undefined {
  const match = /"type"\s*:\s*"([^"\\]{1,80})"/.exec(text)
  return match?.[1]
}

function firstOperationField(text: string): string | undefined {
  const match = /"operation"\s*:\s*"([^"\\]{1,120})"/.exec(text)
  return match?.[1]
}

function firstModeField(text: string): string | undefined {
  const match = /"mode"\s*:\s*"([^"\\]{1,40})"/.exec(text)
  return match?.[1]
}

const TRUNCATION_WARNING_CODES = new Set(['truncated', 'more-pages', 'events-truncated', 'versions-truncated', 'total-truncated', 'audit-pagination-stopped'])

export function extractOrthancOutcome(
  ran: unknown,
  options: { envelope?: Record<string, unknown>; spilled?: boolean; notRun?: boolean; denied?: string; redact?: readonly RegExp[] } = {},
): OrthancOutcome {
  const extra = options.redact ?? []
  const result = isRecord(ran) ? ran : {}
  const rawResult = options.denied ?? result.text ?? result.result
  const rawText = typeof rawResult === 'string' ? rawResult : ''
  const exitMatch = /(?:^|\n|<tool_use_error>)Exit code (\d+)/.exec(rawText)
  const parsedExit = exitMatch ? Number(exitMatch[1]) : undefined

  if (options.denied) {
    return {
      isError: true,
      errorType: 'denied',
      errorMessage: redactString(options.denied, extra).slice(0, 500),
      errorCount: 1,
      notRun: true,
    }
  }

  let env: Record<string, unknown> | null = options.envelope ?? null
  if (!env && isRecord(rawResult) && ('schema_version' in rawResult || 'errors' in rawResult || 'meta' in rawResult)) {
    env = rawResult
  }
  if (!env && rawText) {
    env = extractJsonEnvelope(rawText)
  }

  if (env) {
    const schemaVersion = asNonEmptyString(env.schema_version)
    const meta = isRecord(env.meta) ? env.meta : undefined
    const data = isRecord(env.data) ? env.data : undefined
    const pagination = isRecord(env.pagination) ? env.pagination : undefined
    const errors = Array.isArray(env.errors) ? env.errors.filter(isRecord) : []
    const warnings = Array.isArray(env.warnings) ? env.warnings : []
    const warningCodes = [
      ...new Set(
        warnings
          .map(w => (isRecord(w) ? asNonEmptyString(w.code) : typeof w === 'string' ? w.trim() : undefined))
          .filter((code): code is string => Boolean(code)),
      ),
    ]
    const firstErr = errors[0]
    const details = isRecord(firstErr?.details) ? firstErr.details : undefined
    const exitFromDetails = typeof details?.exit_code === 'number' ? details.exit_code : undefined
    const exitCode = parsedExit ?? exitFromDetails ?? (errors.length === 0 && result.isError !== true ? 0 : undefined)
    const retryable = typeof details?.retryable === 'boolean' ? details.retryable : undefined
    const errorType = asNonEmptyString(firstErr?.type) ?? (result.isError === true ? 'tool-error' : undefined)
    const rawErrMsg = asNonEmptyString(firstErr?.user_message) ?? asNonEmptyString(firstErr?.message)
    const errorMessage = rawErrMsg ? redactString(rawErrMsg, extra).slice(0, 500) : undefined
    const operation = asNonEmptyString(meta?.operation)
    const contract = asNonEmptyString(meta?.contract)
    const mode = asNonEmptyString(data?.mode) ?? asNonEmptyString(meta?.mode) ?? asNonEmptyString(data?.status)
    const changed = typeof data?.changed === 'boolean' ? data.changed : undefined
    const nextToken =
      asNonEmptyString(pagination?.next_page_token) ??
      asNonEmptyString(pagination?.nextPageToken) ??
      asNonEmptyString(data?.next_page_token) ??
      asNonEmptyString(data?.nextPageToken)
    const paginated = nextToken !== undefined
    const truncated =
      paginated ||
      options.spilled === true ||
      data?.truncated === true ||
      data?.has_more === true ||
      data?.pages_truncated === true ||
      warningCodes.some(code => TRUNCATION_WARNING_CODES.has(code))
    const foundryTraceId = findTraceId(env)
    const uncertainMutation = env.uncertain_mutation === true
    const isError = errors.length > 0 || result.isError === true || (exitCode !== undefined && exitCode !== 0)
    return {
      ...(schemaVersion ? { schemaVersion } : {}),
      ...(operation ? { operation } : {}),
      ...(contract ? { contract } : {}),
      ...(mode ? { mode } : {}),
      ...(changed !== undefined ? { changed } : {}),
      isError,
      ...(errorType ? { errorType } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(errors.length > 0 ? { errorCount: errors.length } : isError ? { errorCount: 1 } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
      ...(warningCodes.length > 0 ? { warningCodes } : {}),
      ...(warnings.length > 0 ? { warningCount: warnings.length } : {}),
      ...(paginated ? { paginated: true } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(foundryTraceId ? { foundryTraceId } : {}),
      ...(uncertainMutation ? { uncertainMutation: true } : {}),
      ...(options.notRun ? { notRun: true } : {}),
    }
  }

  // Fallback for truncated serialized envelopes (`orthanc output is ... \n... truncated`) or raw stderr
  const looksSpilledEnvelope = options.spilled === true || (rawText.includes('"schema_version"') && rawText.includes('foundry-agent-v1'))
  const fallbackOperation = looksSpilledEnvelope ? firstOperationField(rawText) : undefined
  const fallbackMode = looksSpilledEnvelope ? firstModeField(rawText) : undefined
  const fallbackErrType = looksSpilledEnvelope ? firstErrorField(rawText) : undefined
  const isError = result.isError === true || (parsedExit !== undefined && parsedExit !== 0) || fallbackErrType !== undefined
  const cleanedRaw = rawText.replace(/^<tool_use_error>/, '').replace(/<\/tool_use_error>$/, '').trim()
  const errorMessage = isError && cleanedRaw ? redactString(cleanedRaw, extra).slice(0, 500) : undefined
  return {
    ...(looksSpilledEnvelope ? { schemaVersion: 'foundry-agent-v1' } : {}),
    ...(fallbackOperation ? { operation: fallbackOperation } : {}),
    ...(fallbackMode ? { mode: fallbackMode } : {}),
    isError,
    ...(isError ? { errorType: fallbackErrType ?? (parsedExit !== undefined ? 'shell-error' : 'tool-error'), errorCount: 1 } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(parsedExit !== undefined ? { exitCode: parsedExit } : {}),
    ...(options.spilled || rawText.endsWith('... truncated') ? { truncated: true } : {}),
    ...(options.notRun ? { notRun: true } : {}),
  }
}

export type ToolSpanInput = {
  spanId?: string
  parentSpanId?: string
  tool: string
  toolUseId?: string
  input: unknown
  ran: unknown
  startMs: number
  endMs: number
  foundry: boolean
  toolIo: boolean
  redact?: readonly RegExp[]
  command?: string
  manifestKind?: string
  hasApplyFlag?: boolean
  knownPaths?: ReadonlySet<string>
  gateOutcome?: string
  gateReason?: string
  approvalMode?: string
  fdeActive?: boolean
  envelope?: Record<string, unknown>
  spilled?: boolean
  notRun?: boolean
}

export function buildToolSpan(params: ToolSpanInput): SpanRecord {
  const extra = params.redact ?? []
  const result = isRecord(params.ran) ? params.ran : {}
  const denied = typeof result.deny === 'string' ? result.deny : undefined
  const output = toolOutput(params.ran)
  const inputRecord = isRecord(params.input) ? params.input : {}
  const invocation = extractOrthancInvocation(params.tool, inputRecord, {
    command: params.command,
    manifestKind: params.manifestKind,
    hasApplyFlag: params.hasApplyFlag,
    knownPaths: params.knownPaths,
  })
  const outcome = extractOrthancOutcome(params.ran, {
    envelope: params.envelope,
    spilled: params.spilled,
    notRun: params.notRun,
    denied,
    redact: extra,
  })

  const command = invocation.command ?? (params.command ? redactString(params.command, extra) : undefined)
  const redactedCommand = command ? redactString(command, extra) : undefined
  const effectiveMode = outcome.mode ?? invocation.intendedMode
  const durationMs = Math.max(0, Math.round(params.endMs - params.startMs))

  const attributes: SpanRecord['attributes'] = {
    'langfuse.observation.type': 'tool',
    'claude.tool_name': params.tool,
    'gen_ai.tool.name': params.tool,
    'orthanc.duration_ms': durationMs,
  }
  if (params.toolUseId) attributes['claude.tool_use_id'] = params.toolUseId
  if (redactedCommand) {
    attributes['foundry.command'] = redactedCommand
    attributes['orthanc.command'] = redactedCommand
  }
  if (invocation.commands && invocation.commands.length > 1) {
    attributes['orthanc.commands'] = invocation.commands.map(c => redactString(c, extra))
    attributes['orthanc.call_count'] = invocation.commands.length
  }
  if (invocation.group) attributes['orthanc.group'] = invocation.group
  if (invocation.kind) attributes['orthanc.kind'] = invocation.kind
  if (invocation.hasApply !== undefined) attributes['orthanc.apply'] = invocation.hasApply
  if (invocation.hasDryRun !== undefined) attributes['orthanc.dry_run'] = invocation.hasDryRun
  if (invocation.hasYes !== undefined) attributes['orthanc.yes'] = invocation.hasYes
  if (invocation.helpGroup) attributes['orthanc.help.group'] = invocation.helpGroup
  if (invocation.helpCommand) attributes['orthanc.help.command'] = redactString(invocation.helpCommand, extra)
  if (invocation.helpQuery) attributes['orthanc.help.query'] = redactString(invocation.helpQuery, extra)
  if (invocation.mcpServer) attributes['foundry.mcp.server'] = invocation.mcpServer
  if (invocation.mcpTool) attributes['foundry.mcp.tool'] = invocation.mcpTool

  if (outcome.schemaVersion) attributes['orthanc.schema_version'] = outcome.schemaVersion
  if (outcome.operation) attributes['orthanc.operation'] = outcome.operation
  if (outcome.contract) attributes['orthanc.contract'] = outcome.contract
  if (effectiveMode) attributes['orthanc.mode'] = effectiveMode
  if (outcome.changed !== undefined) attributes['orthanc.changed'] = outcome.changed
  if (outcome.exitCode !== undefined) attributes['orthanc.exit_code'] = outcome.exitCode
  if (outcome.warningCount !== undefined) attributes['orthanc.warning_count'] = outcome.warningCount
  if (outcome.warningCodes && outcome.warningCodes.length > 0) attributes['orthanc.warning_codes'] = outcome.warningCodes
  if (outcome.paginated) attributes['orthanc.paginated'] = true
  if (outcome.truncated) attributes['orthanc.truncated'] = true
  if (params.spilled) attributes['orthanc.spilled'] = true
  if (outcome.foundryTraceId) attributes['orthanc.foundry_trace_id'] = outcome.foundryTraceId

  if (params.approvalMode) attributes['foundry.mode'] = params.approvalMode
  if (params.fdeActive !== undefined) attributes['foundry.fde'] = params.fdeActive
  if (params.gateOutcome) attributes['foundry.gate.outcome'] = params.gateOutcome
  if (params.gateReason) attributes['foundry.gate.reason'] = serializePayload(params.gateReason, extra) ?? ''
  if (outcome.errorType) attributes['foundry.error_type'] = outcome.errorType
  if (outcome.errorMessage) attributes['foundry.error_message'] = outcome.errorMessage
  if (outcome.errorCount !== undefined) attributes['foundry.error_count'] = outcome.errorCount
  if (outcome.retryable !== undefined) attributes['foundry.error.retryable'] = outcome.retryable
  if (outcome.uncertainMutation) attributes['foundry.uncertain_mutation'] = true
  if (outcome.notRun) attributes['foundry.not_run'] = true

  let error: string | undefined
  if (denied) {
    error = `denied: ${redactString(denied, extra)}`
  } else if (outcome.isError) {
    const label = outcome.errorType ?? 'tool error'
    error = outcome.errorMessage ? `${label}: ${outcome.errorMessage}` : label
  }

  if (error) {
    attributes['langfuse.observation.level'] = 'ERROR'
    attributes['langfuse.observation.status_message'] = redactString(error, extra).slice(0, 500)
  } else if (outcome.uncertainMutation || (outcome.warningCount ?? 0) > 0) {
    attributes['langfuse.observation.level'] = 'WARNING'
    if (outcome.warningCodes?.length) {
      attributes['langfuse.observation.status_message'] = `warnings: ${outcome.warningCodes.join(', ')}`.slice(0, 500)
    }
  }

  // Only Foundry calls carry their input and output; other tools in the turn are named, not shown.
  const io = params.toolIo && params.foundry
  const inputJson = io ? serializePayload(params.input, extra) : undefined
  const outputJson = io ? serializePayload(output, extra) : undefined
  if (inputJson) attributes['langfuse.observation.input'] = inputJson
  if (outputJson) attributes['langfuse.observation.output'] = outputJson

  let spanName = `tool ${params.tool}`
  if (params.tool === 'mcp__foundry__orthanc_cli' && redactedCommand) spanName = `orthanc_cli ${redactedCommand}`
  else if (params.tool === 'mcp__foundry__orthanc_help') spanName = `orthanc_help ${redactedCommand ?? invocation.helpQuery ?? 'surface'}`
  else if (params.tool === 'Bash' && redactedCommand) spanName = `Bash (orthanc ${redactedCommand})`
  else if (redactedCommand) spanName = `tool ${params.tool} ${redactedCommand}`

  return {
    spanId: params.spanId ?? randomHex(16),
    ...(params.parentSpanId ? { parentSpanId: params.parentSpanId } : {}),
    name: spanName,
    startMs: params.startMs,
    endMs: params.endMs,
    attributes,
    ...(error ? { error } : {}),
  }
}

// ---------- Explicit DPO/RL preference signals on the root trace ----------
//
// A training pipeline wants the turn's outcome labelled instead of guessed
// from prompt text. These five attributes say whose prompt followed a failed
// turn, how often the gate refused, and which refusals and tool failures the
// turn worked past: computed from the trace's own tool spans plus one flag the
// session recorded at the turn's start, reading no prompt text and no user
// content, so the labels can carry no client name or other PII by construction.

/** What a root trace says about the turn's preference signals. */
export type PreferenceSignals = {
  /** The turn's prompt follows a main turn that ended without an answer. */
  userCorrectionFollowup: boolean
  /** Calls this turn the gate refused (a block record, or a denial's own error). */
  gateDenialCount: number
  /** At least one of those refusals was run again the same way, clean, later in the turn. */
  gateDenialRecovered: boolean
  /** Tool failures (not gate refusals) a clean run of the same thing followed. */
  toolErrorRecoveryCount: number
  toolErrorRecovered: boolean
}

/** A span the gate refused: a block recorded on the span, or the refusal the
 * gate denied with. A refusal answered with a failure envelope (binary changed,
 * wait over the timer) carries no `denied:` error and still reads as a refusal. */
function isGateDenial(span: SpanRecord): boolean {
  if (span.attributes['foundry.gate.outcome'] === 'block') return true
  return span.error !== undefined && span.error.startsWith('denied:')
}

/** What a span attempted, to match a retry to the failure it retried: the
 * Orthanc command when one is named (the same command through another tool
 * matches, a different one does not), the tool when none is (a refused Write
 * has no command, so only another call of that tool matches). */
function intentOf(span: SpanRecord): string {
  const command = span.attributes['orthanc.command']
  if (typeof command === 'string' && command !== '') return `command:${command}`
  const tool = span.attributes['claude.tool_name']
  return typeof tool === 'string' && tool !== '' ? `tool:${tool}` : 'tool:unknown'
}

type Failure = { intent: string; recovered: boolean }

/** The earliest failure of the same intent still waiting for it: this clean
 * span is that run retrying, so one clean span works past one failure. */
function recoverOne(failures: Failure[], intent: string): boolean {
  const found = failures.find(failure => !failure.recovered && failure.intent === intent)
  if (found === undefined) return false
  found.recovered = true
  return true
}

/** A call that only read help. It asks about a command, it does not run it: reading
 * a command's page after the command failed is not working past the failure. */
function isHelpSpan(span: SpanRecord): boolean {
  return (
    span.attributes['claude.tool_name'] === 'mcp__foundry__orthanc_help' ||
    span.attributes['orthanc.kind'] === 'help' ||
    span.attributes['orthanc.mode'] === 'help'
  )
}

/**
 * The turn's preference signals, from its root's spans in time order and the
 * one flag the session recorded when the turn started. Order is what makes a
 * clean run the retry: it works past failures already behind it, never ahead of
 * it, and one failure per clean run. Only tool spans count, and a help call is
 * never the run that recovers a failure: the guard's own verdicts are not tool
 * calls, and reading a command's help is not running it.
 */
export function preferenceSignals(spans: readonly SpanRecord[], userCorrectionFollowup: boolean): PreferenceSignals {
  const refusals: Failure[] = []
  const failures: Failure[] = []
  let gateDenialRecovered = false
  let toolErrorRecoveryCount = 0
  for (const span of spans) {
    // Generation spans (step and guard records) are not tool calls: they run no
    // command and must not read as the clean run that recovers a failure.
    const observation = span.attributes['langfuse.observation.type']
    if (typeof observation === 'string' && observation !== 'tool') continue
    if (isHelpSpan(span)) continue
    // A refusal with no error of its own still failed; it is not its own retry.
    const refusedOrFailed = span.error !== undefined || isGateDenial(span)
    if (!refusedOrFailed) {
      const intent = intentOf(span)
      if (recoverOne(refusals, intent)) gateDenialRecovered = true
      if (recoverOne(failures, intent)) toolErrorRecoveryCount += 1
      continue
    }
    ;(isGateDenial(span) ? refusals : failures).push({ intent: intentOf(span), recovered: false })
  }
  return {
    userCorrectionFollowup,
    gateDenialCount: refusals.length,
    gateDenialRecovered,
    toolErrorRecoveryCount,
    toolErrorRecovered: toolErrorRecoveryCount > 0,
  }
}

// ---------- Deterministic turn-level outcome scores (RAA-634) ----------
//
// The turn's outcome as numbers a training run reads without a model in the
// loop, computed from the trace's own spans. Like the preference signals they
// read no prompt text: only what the hooks already stamp on the spans. The
// scores are stamped on the root as `foundry.score.*` attributes and, against
// the Langfuse API, posted as scores through /api/public/scores so they ride
// the trace's own score pipeline.

/** The five deterministic outcome scores, computed by turnScores. */
export type TurnScores = {
  /** Tool calls that ended in an error the gate did not refuse and no clean run retried: everything counted as a failure but the refusals. */
  unhandledToolErrors: number
  /** Calls the gate refused (a block record, or a denial's own error). */
  gateDenials: number
  /** Refused calls run again the same way, clean, later in the turn (one recovery per refusal). */
  gateRetries: number
  /** 1 when every mutation that applied had a dry run of its own command before it, 0 when any applied with none; omitted when no mutation --apply ran. */
  dryRunBeforeApply?: 0 | 1
  /** 1 when an applied mutation is followed later in the turn by a clean read-only verification of it; omitted when no mutation --apply ran. */
  readbackVerificationPresent?: 0 | 1
}

function intentKey(span: SpanRecord): string | undefined {
  const command = span.attributes['orthanc.command']
  return typeof command === 'string' && command !== '' ? command : undefined
}

function groupKey(span: SpanRecord): string | undefined {
  const group = span.attributes['orthanc.group']
  return typeof group === 'string' && group !== '' ? group : undefined
}

/**
 * The turn's outcome scores, from the root's tool spans in time order: the same
 * refusal and recovery matching the preference signals use (order is what makes
 * a clean run a retry: forward only, one per waiting call, help calls never the
 * run, non-tool spans never in the walk), plus whether a mutation applied and
 * was read back. The retry does not consume the clean run: an apply that
 * recovers a refusal is still the applied mutation, a plan that recovers a
 * failed plan is still the dry run the next apply claims, and a read that
 * recovers a failed read can still verify. An apply is a clean span with
 * `orthanc.apply` true, whatever mode the envelope reported (`apply`,
 * `applied`, …). The dry-run score asks, at the moment each clean apply runs,
 * whether a plan of its own command ran before it: 1 when every applied
 * mutation had one, 0 when any did not. A readback is a later clean read-only
 * run of the applied command's group (the manifest's own verification commands,
 * e.g. `ontology object-type-get` for an `ontology object-type-upsert`); with
 * no group known, a clean run of the applied command or tool stands in. A new
 * apply resets the readback — the score is about the last apply. A plan, a help
 * call, a mutation re-run and another command's read prove nothing.
 * Deterministic: the same spans always give the same scores.
 */
export function turnScores(spans: readonly SpanRecord[]): TurnScores {
  // The refused and failed calls still waiting for the clean run that retries
  // them, in order, so the earliest of the same intent is the one recovered.
  const pending: { intent?: string; tool: string; failure: boolean }[] = []
  let unhandledToolErrors = 0
  let gateDenials = 0
  let gateRetries = 0
  // The commands a clean plan ran and no apply has claimed yet: what the
  // dry-run score looks for when an apply runs, by the command it planned.
  const plannedCommands: (string | undefined)[] = []
  let appliedMutations = 0
  let appliedWithoutPlan = 0
  // The last applied mutation, waiting for the read-only run that verifies it.
  let pendingApply: { command?: string; group?: string; tool: string } | null = null
  let readbackVerificationPresent: 0 | 1 | undefined
  for (const span of spans) {
    // Only tool spans are a turn's outcome: the root (which carries no type of
    // its own) and the generation spans (type 'generation') run no command and
    // must never read as the clean run that recovers a failure.
    if (span.attributes['langfuse.observation.type'] !== 'tool') continue
    const tool = span.attributes['claude.tool_name']
    const toolName = typeof tool === 'string' ? tool : 'unknown'
    const intent = intentKey(span)
    const group = groupKey(span)
    const clean = span.error === undefined && !isGateDenial(span)
    if (clean && isHelpSpan(span)) continue
    // A refused or failed call is counted, whatever it set out to be: a refused
    // apply changed nothing, so it is a denial and never the applied mutation.
    // A failure stays unhandled until a clean run retries it; a refusal is
    // always a denial, whatever a later clean run makes of it.
    if (!clean) {
      if (isGateDenial(span)) {
        gateDenials += 1
        pending.push({ ...(intent === undefined ? {} : { intent }), tool: toolName, failure: false })
      } else {
        unhandledToolErrors += 1
        pending.push({ ...(intent === undefined ? {} : { intent }), tool: toolName, failure: true })
      }
      continue
    }
    // A clean run retries the earliest waiting refusal or failure it matches —
    // the same command through any tool when one is named, the same tool when
    // none is: one run counts against at most one waiting call, and a retried
    // failure is no longer unhandled. A retried refusal is a gate retry; a
    // retried failure is not a gate event. The retry does not consume the run:
    // an apply that recovers a refusal is still the applied mutation, a plan
    // that recovers a failed plan is still the dry run the next apply claims,
    // and a read that recovers a failed read can still verify the change.
    const matches = (candidate: { intent?: string; tool: string }) =>
      candidate.intent !== undefined ? candidate.intent === intent : intent === undefined && candidate.tool === toolName
    const pendingIndex = pending.findIndex(matches)
    if (pendingIndex >= 0) {
      const [retried] = pending.splice(pendingIndex, 1)
      if (retried!.failure) unhandledToolErrors -= 1
      else gateRetries += 1
    }
    // A mutation apply: any clean span that set out to apply, whatever mode the
    // envelope reported (`apply` on a planned-to-apply call, `applied` on the
    // real Orthanc response). The dry run it had, if any, is a plan of its own
    // command that ran before it; it waits for the read-only run that verifies
    // the change it made. A new apply invalidates any earlier readback: the
    // score is about the last apply of the turn.
    if (span.attributes['orthanc.apply'] === true) {
      appliedMutations += 1
      const planIndex = plannedCommands.findIndex(command => command === intent)
      if (planIndex >= 0) plannedCommands.splice(planIndex, 1)
      else appliedWithoutPlan += 1
      readbackVerificationPresent = 0
      pendingApply = { ...(intent === undefined ? {} : { command: intent }), ...(group === undefined ? {} : { group }), tool: toolName }
      continue
    }
    // A planned mutation (a dry run, a plan): a dry run the next apply of the
    // same command claims. A plan after the last apply claims nothing.
    if (span.attributes['orthanc.apply'] === false && span.attributes['orthanc.mode'] === 'plan') {
      plannedCommands.push(intent)
      continue
    }
    // The readback: a later clean read-only run of what the apply ran verifies
    // the change. With the group known, the manifest's verification commands of
    // the same group verify it; with no group, a clean run of the applied
    // command or, when none is named, of the applied tool stands in. A mutation
    // re-run (by kind or by mode), a plan and another command's read prove
    // nothing.
    const mode = span.attributes['orthanc.mode']
    if (pendingApply !== null && span.attributes['orthanc.kind'] !== 'mutation' && mode !== 'apply' && mode !== 'applied') {
      const verifies =
        pendingApply.group !== undefined
          ? group === pendingApply.group
          : pendingApply.command !== undefined
            ? intent === pendingApply.command
            : intent === undefined && toolName === pendingApply.tool
      if (verifies) {
        readbackVerificationPresent = 1
        pendingApply = null
      }
    }
  }
  const scores: TurnScores = { unhandledToolErrors, gateDenials, gateRetries }
  // The two apply scores ride a turn that applied a mutation, and only then:
  // the dry run came before every apply when none applied without a plan, and
  // the readback is there when the last apply was verified and absent when it
  // was never read back. A plan with no apply, and a refused apply, say nothing.
  if (appliedMutations > 0) {
    scores.dryRunBeforeApply = appliedWithoutPlan === 0 ? 1 : 0
    scores.readbackVerificationPresent = readbackVerificationPresent ?? 0
  }
  return scores
}

/** The score bodies for one turn, for POST /api/public/scores. Every body carries a fresh `id`: self-hosted Langfuse 4.17.0 answers 201 and silently drops a score whose body has none. */
export function scoreBodies(traceId: string, scores: TurnScores): { id: string; traceId: string; name: string; value: number; dataType: 'NUMERIC' | 'BOOLEAN'; source: 'API' }[] {
  const bodies: { id: string; traceId: string; name: string; value: number; dataType: 'NUMERIC' | 'BOOLEAN'; source: 'API' }[] = []
  const add = (name: string, value: number, dataType: 'NUMERIC' | 'BOOLEAN') => bodies.push({ id: randomHex(32), traceId, name, value, dataType, source: 'API' })
  add('foundry.turn.outcome.unhandled_tool_errors', scores.unhandledToolErrors, 'NUMERIC')
  add('foundry.turn.outcome.gate_denials', scores.gateDenials, 'NUMERIC')
  add('foundry.turn.outcome.gate_retries', scores.gateRetries, 'NUMERIC')
  if (scores.dryRunBeforeApply !== undefined) add('foundry.turn.outcome.dry_run_before_apply', scores.dryRunBeforeApply, 'BOOLEAN')
  if (scores.readbackVerificationPresent !== undefined) add('foundry.turn.outcome.readback_verification_present', scores.readbackVerificationPresent, 'BOOLEAN')
  return bodies
}

export type TurnSummaryParams = {
  key: string
  turnId?: string
  sessionId: string
  reason: string
  spans: readonly SpanRecord[]
  dropped: number
  durationMs: number
  approvalMode?: string
  fdeBranchRid?: string
  fdeGoal?: string
  redact?: readonly RegExp[]
  /** From classifyTrace; when absent the root is stamped fail-closed (client-prod, not training-eligible). */
  tenancy?: TraceTenancy
  harnessVersion: string
  /** FOUNDRY_TRACE_FULL_IO as asked; stamped true only when the tenancy allows it too. */
  fullIo?: boolean
  /** Recorded at the main turn's start: the prompt follows a main turn that did not end in an answer. */
  userCorrectionFollowup?: boolean
}

export function buildTurnAttributes(params: TurnSummaryParams): Record<string, string | number | boolean | string[]> {
  const extra = params.redact ?? []
  const traceName = params.key === 'main' ? 'claude-foundry turn' : 'claude-foundry subagent turn'
  const orthancCommands: string[] = []
  const orthancOperations: string[] = []
  const errorTypes: string[] = []
  let orthancCalls = 0
  let errorCount = 0
  let hasMutation = false
  let hasPlan = false

  for (const span of params.spans) {
    const cmd = span.attributes['orthanc.command']
    const op = span.attributes['orthanc.operation']
    const kind = span.attributes['orthanc.kind']
    const mode = span.attributes['orthanc.mode']
    const errType = span.attributes['foundry.error_type']
    if (typeof cmd === 'string' && cmd) {
      orthancCalls += typeof span.attributes['orthanc.call_count'] === 'number' ? span.attributes['orthanc.call_count'] : 1
      if (!orthancCommands.includes(cmd) && orthancCommands.length < 20) orthancCommands.push(cmd)
    }
    if (typeof op === 'string' && op && !orthancOperations.includes(op) && orthancOperations.length < 20) orthancOperations.push(op)
    if (mode === 'apply' || mode === 'applied' || (kind === 'mutation' && mode !== 'plan' && mode !== 'no-op' && mode !== 'unchanged' && mode !== 'refused')) hasMutation = true
    if (mode === 'plan') hasPlan = true
    if (span.error) {
      errorCount += 1
      if (typeof errType === 'string' && errType && !errorTypes.includes(errType) && errorTypes.length < 20) errorTypes.push(errType)
    }
  }

  const hasError = errorCount > 0 || params.reason === 'error' || params.reason === 'refusal'
  const signals = preferenceSignals(params.spans, params.userCorrectionFollowup === true)
  const scores = turnScores(params.spans)
  const tags = [
    'claude-foundry',
    ...(params.key === 'main' ? [] : ['subagent']),
    ...(orthancCalls > 0 ? ['orthanc'] : []),
    ...(hasMutation ? ['mutation'] : []),
    ...(hasPlan ? ['plan'] : []),
    ...(params.fdeBranchRid ? ['fde'] : []),
    ...(hasError ? ['error'] : []),
    // One short tag per signal that is true; a signal that is false adds nothing.
    ...(signals.userCorrectionFollowup ? ['pref:user_correction'] : []),
    ...(signals.gateDenialRecovered ? ['pref:gate_recovered'] : []),
    ...(signals.toolErrorRecovered ? ['pref:tool_recovered'] : []),
  ]

  const attributes: Record<string, string | number | boolean | string[]> = {
    'langfuse.observation.type': 'agent',
    'langfuse.trace.name': traceName,
    'langfuse.trace.tags': tags,
    'langfuse.session.id': params.sessionId,
    'session.id': params.sessionId,
    'foundry.turn.reason': params.reason,
    'foundry.tool.count': params.spans.length,
    'foundry.orthanc.call_count': orthancCalls,
    'foundry.error_count': errorCount,
    'foundry.has_error': hasError,
    'foundry.duration_ms': Math.max(0, Math.round(params.durationMs)),
  }
  if (params.turnId) attributes['foundry.turn.id'] = params.turnId
  if (params.approvalMode) attributes['foundry.approval_mode'] = params.approvalMode
  if (orthancCommands.length > 0) attributes['foundry.orthanc.commands'] = orthancCommands
  if (orthancOperations.length > 0) attributes['foundry.orthanc.operations'] = orthancOperations
  if (errorTypes.length > 0) attributes['foundry.error_types'] = errorTypes
  if (params.dropped > 0) attributes['foundry.spans.dropped'] = params.dropped
  if (params.key !== 'main') attributes['foundry.agent.id'] = params.key
  if (params.fdeBranchRid) attributes['foundry.fde.branch'] = redactString(params.fdeBranchRid, extra)
  if (params.fdeGoal) attributes['foundry.fde.goal'] = redactString(params.fdeGoal, extra)
  if (hasError) attributes['langfuse.observation.level'] = 'ERROR'

  // Tenant and training eligibility, on every root: set last so nothing above can overwrite them.
  const tenancy = params.tenancy ?? { ...CLIENT_TENANCY, profile: 'unset' }
  const trainingEligible = tenancy.trainingEligible === true && (tenancy.environment === 'zap-sandbox' || tenancy.environment === 'eval')
  attributes['langfuse.environment'] = tenancy.environment
  attributes['foundry.profile'] = tenancy.profile || 'unset'
  attributes['foundry.tenant_class'] = tenancy.tenantClass
  attributes['foundry.training_eligible'] = trainingEligible
  attributes['foundry.harness_version'] = params.harnessVersion
  attributes['foundry.full_io'] = trainingEligible && fullIoAllowed(params.fullIo === true, tenancy)

  // The turn's preference signals, on every root, failing closed to false and
  // 0: set last so nothing above can overwrite them, counted never omitted.
  attributes['foundry.signal.user_correction_followup'] = signals.userCorrectionFollowup
  attributes['foundry.signal.gate_denial_recovered'] = signals.gateDenialRecovered
  attributes['foundry.signal.gate_denial_count'] = signals.gateDenialCount
  attributes['foundry.signal.tool_error_recovered'] = signals.toolErrorRecovered
  attributes['foundry.signal.tool_error_recovery_count'] = signals.toolErrorRecoveryCount

  // The turn's deterministic outcome scores, on every root: the counts always
  // present, the two apply scores only when a mutation applied or planned.
  attributes['foundry.score.unhandled_tool_errors'] = scores.unhandledToolErrors
  attributes['foundry.score.gate_denials'] = scores.gateDenials
  attributes['foundry.score.gate_retries'] = scores.gateRetries
  if (scores.dryRunBeforeApply !== undefined) attributes['foundry.score.dry_run_before_apply'] = scores.dryRunBeforeApply
  if (scores.readbackVerificationPresent !== undefined) attributes['foundry.score.readback_verification_present'] = scores.readbackVerificationPresent

  return attributes
}

export function summarizeLangfuseTraces(
  rawJson: string,
): { total: number; shown: number; errorTraces: number; recentIds: string[] } | null {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) return null
    const items = parsed.data.filter(isRecord)
    const meta = isRecord(parsed.meta) ? parsed.meta : undefined
    const total = typeof meta?.totalItems === 'number' ? meta.totalItems : items.length
    let errorTraces = 0
    const recentIds: string[] = []
    for (const item of items) {
      const id = asNonEmptyString(item.id)
      if (id && recentIds.length < 3) recentIds.push(id)
      const tags = Array.isArray(item.tags) ? item.tags : []
      const attrs = isRecord(item.metadata) && isRecord(item.metadata.attributes) ? item.metadata.attributes : undefined
      if (tags.includes('error') || attrs?.['foundry.has_error'] === true) errorTraces += 1
    }
    return { total, shown: items.length, errorTraces, recentIds }
  } catch {
    return null
  }
}

// ---------- Per-step generations from the session transcript ----------
//
// Claude Code writes each session to ~/.claude/projects/<cwd as a name>/<session id>.jsonl,
// one JSON object a line: a user line per prompt or tool result, an assistant
// line per content block, the blocks of one model call sharing `message.id`.
// Under FOUNDRY_TRACE_FULL_IO or FOUNDRY_TRACE_STEP_GENERATIONS, on a turn
// fullIoAllowed lets through, the lines the turn added become one generation
// per model call. The transcript is read as data and never trusted: a line that
// does not parse fails the whole turn back to the usage-only `model` span.

/** The most generation spans one turn carries; the rest are counted on the root. */
export const MAX_GENERATIONS = 100
/** The most transcript bytes one turn reads: one `$.fs.read` range at most. */
export const TRANSCRIPT_MAX_READ_BYTES = 4 * 1024 * 1024

/**
 * The session transcript's path, or null where it cannot be named safely: HOME
 * and the directory absolute, the session id a plain name (no `/` or `..`), the
 * project's name as Claude Code writes it (every character but A-Z a-z 0-9 as
 * `-`; a name over 200 characters, which Claude Code shortens with a hash, is
 * not guessed).
 */
export function transcriptPath(home: string, cwd: string, sessionId: string): string | null {
  const root = home.trim().replace(/\/+$/, '')
  if (!root.startsWith('/') || !cwd.startsWith('/')) return null
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null
  const project = cwd.replace(/[^A-Za-z0-9]/g, '-')
  if (project.length > 200) return null
  return `${root}/.claude/projects/${project}/${sessionId}.jsonl`
}

/** The complete lines of a transcript range (up to its last newline) and their length in UTF-8 bytes. */
export function completeLines(text: string): { text: string; bytes: number } {
  const end = text.lastIndexOf('\n')
  if (end < 0) return { text: '', bytes: 0 }
  const whole = text.slice(0, end + 1)
  let bytes = 0
  for (const char of whole) bytes += utf8Length(char.codePointAt(0)!)
  return { text: whole, bytes }
}

/** One part of a message, in the OpenTelemetry GenAI shape (gen_ai.input.messages / gen_ai.output.messages). */
export type GenAiPart =
  | { type: 'text'; content: unknown }
  | { type: 'reasoning'; content: unknown }
  | { type: 'tool_call'; id?: string; name: string; arguments: unknown }
  | { type: 'tool_call_response'; id?: string; response: unknown }
  | { type: 'blob'; modality: string }
export type GenAiMessage = { role: string; parts: GenAiPart[]; finish_reason?: string }

export type TranscriptStep = {
  messageId: string
  model: string
  /** What the model was given since the step before it: the prompt, or tool results. */
  input: GenAiMessage[]
  /** The step's answer: text, tool calls and reasoning, in order. */
  output: GenAiPart[]
  thinking: string[]
  stopReason?: string
  usage: { input: number; output: number; cacheRead: number; cacheCreation: number }
  /** Wall-clock milliseconds from the line timestamps; undefined where none parses. */
  startMs?: number
  endMs?: number
}

// Fields copied whole (ids, block types, stop reasons) only when they have the
// shape the API gives them and the redactor would leave them as they are; at
// export they pass the redactor again with the operator's own patterns.
const STRUCTURAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/
const structural = (value: unknown): string | undefined => (typeof value === 'string' && STRUCTURAL.test(value) && redactString(value) === value ? value : undefined)
// A model name may carry a version after `@`; one the redactor would change is not sent.
function modelName(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/.test(value)) return undefined
  return redactString(value) === value ? value : 'unnamed-model'
}

const tokenCount = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)

function lineTime(entry: Record<string, unknown>): number | undefined {
  if (typeof entry.timestamp !== 'string') return undefined
  const ms = Date.parse(entry.timestamp)
  return Number.isFinite(ms) ? ms : undefined
}

// Tool results carry text, or blocks of text and images: images are named, never copied.
function resultContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  return content.map(block => (isRecord(block) && block.type === 'text' ? block.text : isRecord(block) ? `[${structural(block.type) ?? 'block'}]` : block))
}

function userParts(content: unknown): GenAiPart[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', content }]
  if (!Array.isArray(content)) return []
  const parts: GenAiPart[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push({ type: 'text', content: block.text })
    else if (block.type === 'tool_result') {
      parts.push({ type: 'tool_call_response', ...(structural(block.tool_use_id) ? { id: structural(block.tool_use_id) } : {}), response: resultContent(block.content) })
    } else if (typeof block.type === 'string') parts.push({ type: 'blob', modality: structural(block.type) ?? 'other' })
  }
  return parts
}

// An assistant block: thinking text only (its signature never), tool calls with their input.
function assistantParts(content: unknown, thinking: string[]): GenAiPart[] {
  const parts: GenAiPart[] = []
  for (const block of Array.isArray(content) ? content : []) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push({ type: 'text', content: block.text })
    else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim() !== '') {
      thinking.push(block.thinking)
      parts.push({ type: 'reasoning', content: block.thinking })
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      parts.push({ type: 'tool_call', ...(structural(block.id) ? { id: structural(block.id) } : {}), name: typeof block.name === 'string' ? block.name : 'unknown', arguments: block.input ?? {} })
    }
  }
  return parts
}

/**
 * The model calls in a run of complete transcript lines, in order. `malformed`
 * when a non-blank line is not a JSON object: the caller then sends none.
 * Lines of a subagent (isSidechain), meta lines and the engine's own synthetic
 * answers are skipped; a step's input is what reached the model since the step
 * before it (the turn's prompt, tool results), not the whole context.
 */
export function parseTranscriptSteps(text: string): { steps: TranscriptStep[]; malformed: boolean } {
  const steps: TranscriptStep[] = []
  let pending: GenAiMessage[] = []
  let pendingMs: number | undefined
  let current: TranscriptStep | undefined
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      return { steps: [], malformed: true }
    }
    if (!isRecord(entry)) return { steps: [], malformed: true }
    if (entry.isSidechain === true || entry.isMeta === true) continue
    const message = isRecord(entry.message) ? entry.message : undefined
    if (message === undefined) continue
    const at = lineTime(entry)
    if (entry.type === 'user' && message.role === 'user') {
      const parts = userParts(message.content)
      if (parts.length > 0) pending.push({ role: 'user', parts })
      pendingMs ??= at
      current = undefined
      continue
    }
    if (entry.type !== 'assistant' || message.role !== 'assistant') continue
    // The engine's own answers (`<synthetic>`, an error) are no model call; neither is a model it cannot name.
    const model = modelName(message.model)
    if (model === undefined) continue
    const messageId = structural(message.id) ?? `line-${steps.length}`
    if (current === undefined || current.messageId !== messageId) {
      current = { messageId, model, input: pending, output: [], thinking: [], usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, startMs: pendingMs ?? at, endMs: at }
      steps.push(current)
      pending = []
      pendingMs = undefined
    }
    current.output.push(...assistantParts(message.content, current.thinking))
    if (at !== undefined) current.endMs = at
    const stopReason = structural(message.stop_reason)
    if (stopReason !== undefined) current.stopReason = stopReason
    // Every line of a call repeats its usage, the last the most complete.
    if (isRecord(message.usage)) {
      current.usage = {
        input: tokenCount(message.usage.input_tokens),
        output: tokenCount(message.usage.output_tokens),
        cacheRead: tokenCount(message.usage.cache_read_input_tokens),
        cacheCreation: tokenCount(message.usage.cache_creation_input_tokens),
      }
    }
  }
  return { steps, malformed: false }
}

// The full redactor on one value, before any bound: the value redacted, as data again.
function redactValue(value: unknown, extra: readonly RegExp[]): unknown {
  if (value === undefined || value === null) return value
  const json = redactedJson(value, extra)
  if (json === undefined) return REDACTED
  try {
    return JSON.parse(json)
  } catch {
    return REDACTED
  }
}

// A field sent whole or not at all: any match of the patterns (the operator's included) replaces all of it.
const wholeOrRedacted = (value: string, extra: readonly RegExp[]) => (redactString(value, extra) === value ? value : REDACTED)

/** Every part's content, arguments and response through the full redactor; a tool's name and ids through the patterns. */
export function redactParts(parts: readonly GenAiPart[], extra: readonly RegExp[] = []): GenAiPart[] {
  return parts.map(part => {
    switch (part.type) {
      case 'text':
      case 'reasoning':
        return { ...part, content: redactValue(part.content, extra) }
      case 'tool_call':
        return { ...part, ...(part.id !== undefined ? { id: wholeOrRedacted(part.id, extra) } : {}), name: redactString(part.name, extra), arguments: redactValue(part.arguments, extra) }
      case 'tool_call_response':
        return { ...part, ...(part.id !== undefined ? { id: wholeOrRedacted(part.id, extra) } : {}), response: redactValue(part.response, extra) }
      default:
        return { ...part, modality: wholeOrRedacted(part.modality, extra) }
    }
  })
}

export type GenerationSpansParams = {
  steps: readonly TranscriptStep[]
  parentSpanId: string
  environment: TraceEnvironment
  turnStartMs: number
  turnEndMs: number
  redact?: readonly RegExp[]
  /** The turn's own prompt, for a first step whose prompt line came before the turn's offset. */
  prompt?: string
}

/**
 * One Langfuse generation per model call, under the turn's root: model, usage,
 * and its input and output messages and thinking, each message and thinking
 * block redacted in full first and only then bounded to FULL_IO_MAX_BYTES.
 * Only for a turn the full-I/O gate let through: the caller checks it.
 */
export function buildGenerationSpans(params: GenerationSpansParams): { spans: SpanRecord[]; dropped: number } {
  const extra = params.redact ?? []
  const kept = params.steps.slice(0, MAX_GENERATIONS)
  const clamp = (ms: number | undefined, fallback: number) => Math.min(params.turnEndMs, Math.max(params.turnStartMs, ms ?? fallback))
  const spans = kept.map((step, index) => {
    let input = step.input
    if (index === 0 && params.prompt && !input.some(message => message.parts.some(part => part.type === 'text'))) {
      input = [{ role: 'user', parts: [{ type: 'text', content: params.prompt }] }, ...input]
    }
    const inputMessages = input.map(message => ({ role: message.role, parts: redactParts(message.parts, extra) }))
    const stopReason = step.stopReason === undefined ? undefined : wholeOrRedacted(step.stopReason, extra)
    const model = redactString(step.model, extra) === step.model ? step.model : 'unnamed-model'
    const outputMessages: GenAiMessage[] = [{ role: 'assistant', parts: redactParts(step.output, extra), ...(stopReason ? { finish_reason: stopReason } : {}) }]
    const thinking = step.thinking.map(block => {
      const redacted = redactValue(block, extra)
      return typeof redacted === 'string' ? redacted : JSON.stringify(redacted)
    })
    const inputJson = capBytes(JSON.stringify(inputMessages), FULL_IO_MAX_BYTES)
    const outputJson = capBytes(JSON.stringify(outputMessages), FULL_IO_MAX_BYTES)
    const startMs = clamp(step.startMs, params.turnStartMs)
    const attributes: SpanRecord['attributes'] = {
      'langfuse.observation.type': 'generation',
      'langfuse.environment': params.environment,
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': model,
      'gen_ai.response.model': model,
      'langfuse.observation.model.name': model,
      'gen_ai.input.messages': inputJson,
      'gen_ai.output.messages': outputJson,
      'langfuse.observation.input': inputJson,
      'langfuse.observation.output': outputJson,
      'gen_ai.usage.input_tokens': step.usage.input,
      'gen_ai.usage.output_tokens': step.usage.output,
      'langfuse.observation.usage_details': JSON.stringify({
        input: step.usage.input,
        output: step.usage.output,
        cache_read_input_tokens: step.usage.cacheRead,
        cache_creation_input_tokens: step.usage.cacheCreation,
      }),
      'foundry.generation.step': index + 1,
    }
    if (stopReason) attributes['gen_ai.response.finish_reasons'] = [stopReason]
    if (thinking.length > 0) attributes['foundry.generation.thinking'] = capBytes(thinking.join('\n\n'), FULL_IO_MAX_BYTES)
    return {
      spanId: randomHex(16),
      parentSpanId: params.parentSpanId,
      name: `model step ${index + 1}`,
      startMs,
      endMs: Math.max(startMs, clamp(step.endMs, params.turnEndMs)),
      attributes,
    }
  })
  return { spans, dropped: params.steps.length - kept.length }
}
