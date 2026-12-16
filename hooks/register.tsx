// foundry: a governed Palantir Foundry lane as a Claude Code mod.
// Orthanc tools, the approval ladder, Foundry context in the system prompt,
// one slash command per Foundry resource, and /foundry, the visual view of what is in context.
// Orthanc is the only path to Foundry: what it cannot do waits on an orthanc bead.

import { atom, read, update } from 'claude-code'
import type { Args, EngineInterface, EventResult, Next, Register } from 'claude-code'

import type { FdeSession, FoundryNamed, FoundryNamespace, FoundryPicker, FoundryPickerKind, FoundryPickItem, FoundryResource, FoundryResourceKind, FoundryScope } from '../types'
import {
  applyClear,
  blockedText,
  type ClearTarget,
  COMMAND_TABLE,
  type CommandEntry,
  COMPASS_KINDS,
  type CompassKind,
  contextLines,
  emptyScope,
  entityRows,
  ENTITY_KINDS,
  type EntityKind,
  foundryTree,
  hasFocus,
  mergeSelections,
  namespaceChanged,
  normalizeScope,
  OBJECT_QUERY_BEAD,
  objectsQuery,
  ontologyChanged,
  pickedText,
  PICKER_RESOURCES,
  RESOURCE_LABELS,
  resourceArgs,
  resourceRows,
} from './catalog'
import {
  adoptable,
  branchCreateArgs,
  branchRidFrom,
  fdeBind,
  fdeBranchName,
  fdeContext,
  fdeHandoff,
  fdeStatus,
  goalLabel,
  isAgentBranch,
  normalizeFde,
  openProposal,
  parseFdeArgs,
  plainSpace,
  readBranch,
  recordWrite,
  spacesOf,
} from './fde'
import {
  CLI_TIMEOUT_FLOOR_MS,
  cliWait,
  credentialFailure,
  type Envelope,
  failure,
  guideEnvelope,
  isErrorEnvelope,
  isOversized,
  isRecord,
  isUsageError,
  listItems,
  manifestFrom,
  normalizeCommand,
  notRunFailure,
  overCapFailure,
  parseEnvelope,
  renderCommand,
  renderListing,
  rowsOf,
  serialize,
  withStoppedHint,
} from './orthanc'
import {
  addGuardCall,
  emptyGuardStats,
  type GuardCall,
  guardRequest,
  guardStatsLine,
  parseGuardAnswer,
  readUsage,
} from './guard'
import { type BinaryIdentity, binaryIdentity, type LoadedManifest, ManifestCache, named } from './manifest'
import { MIN_ORTHANC, ORTHANC_CHECKED, orthancVersionWarning, PLUGIN_VERSION } from './orthanc-tie'
import { PROCESS_RUN_MAX_MS, coverShellWaits, type ProcessOutput, readToExit, shellTimer, shellWaitDenial } from './process'
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type ManifestCommand,
  classifyCall,
  classifyOrthancCommand,
  isLocalPull,
  compassRootReason,
  DEFAULT_APPROVAL_MODE,
  type GateClassification,
  type GuardVerdict,
  FOUNDRY_GIT_PUSH_REASON,
  gitPushDirectories,
  gitPushNamesFoundry,
  isCredentialCommand,
  ladderDecision,
  replacesBinary,
  isPollCommand,
  loopIdentity,
  type LoopState,
  loopRecord,
  loopStep,
  resultDigest,
  modeGuidance,
  ORTHANC_CLI,
  ORTHANC_HELP,
  parseApprovalMode,
  canonicalProfileName,
  profileReadOnlyMark,
  profileStoreWriteReason,
  readOnlyStackGate,
  clearsReadOnlyMark,
  resolveOrthancCommand,
  rulesWriteReason,
  touchesFoundryTool,
  shellOrthancCalls,
  branchesIn,
  STORED_BRANCH_RUNS,
  storedBranchReads,
  type StackMark,
  wouldWriteOnStack,
} from './policy'
import {
  buildGenerationSpans,
  buildToolSpan,
  buildTurnAttributes,
  classifyTrace,
  completeLines,
  domainPatterns,
  fullIoAllowed,
  fullIoRequested,
  fullToolIo,
  hostPattern,
  langfuseApiBase,
  otlpBody,
  parseEnvFile,
  parseTranscriptSteps,
  randomHex,
  redactString,
  resourceAttributes,
  scoreBodies,
  serializeFullIo,
  serializePayload,
  type SpanRecord,
  stepGenerationsRequested,
  summarizeLangfuseTraces,
  turnScores,
  type TraceConfig,
  type TraceEnv,
  traceConfig,
  TRANSCRIPT_MAX_READ_BYTES,
  transcriptPath,
} from './telemetry'

const SCOPE = { plugin: 'foundry', key: 'scope' } as const
const PICKER = { plugin: 'foundry', key: 'picker' } as const
const BRANCH = { plugin: 'foundry', key: 'workingBranch' } as const
const FDE = { plugin: 'foundry', key: 'fde' } as const
const PANE = 'foundry-picker'
const CONTEXT_PANE = 'foundry-context'
const pickerAtom = atom(PICKER, null)
const scopeAtom = atom(SCOPE, emptyScope('unknown', ''))
const fdeAtom = atom(FDE, null)
const VISIBLE_ROWS = 12
const TREE_ROWS = 8
const ROOT_CONCURRENCY = 6

let loop: LoopState | null = null
const manifestCache = new ManifestCache()
// --help text of the binary whose identity is helpKey; cleared when it changes.
const helpCache = new Map<string, string>()
let helpKey = ''
const refusedCommands: string[] = []

const asString = (value: unknown) => (typeof value === 'string' ? value : '')
const errorsOf = (envelope: Envelope) => JSON.stringify(envelope.errors).slice(0, 400)

async function orthancBin($: EngineInterface): Promise<string> {
  return (await $.env.get('ORTHANC_BIN'))?.trim() || 'orthanc'
}

// $.process.run stops at ten minutes: a longer wait streams under its own
// deadline. `stop.byTimer` is set when that deadline fires.
async function runLong($: EngineInterface, command: readonly string[], timeoutMs: number, stop: { byTimer: boolean }): Promise<ProcessOutput> {
  let expire = () => {}
  const expired = new Promise<void>(resolve => {
    expire = resolve
  })
  const timer = $.clock.after(timeoutMs, () => {
    stop.byTimer = true
    expire()
  })
  try {
    return await readToExit($.process.spawn({ argv: command }), expired, timeoutMs)
  } finally {
    timer.cancel()
  }
}

// The time for an elapsed count; the wall clock when $.clock cannot answer.
const clockNow = ($: EngineInterface) => $.clock.now().catch(() => Date.now())

// A stop this close to the timer is the timer's, whatever the host's error says.
const TIMER_SLACK_MS = 1000

/**
 * Why a call that threw was stopped: 'timeout' when orthanc_cli's timer fired
 * (the streamed deadline's flag, or the time ran out), 'cancelled' when it
 * was aborted before that, undefined for a failure to launch. The host's
 * wording is only the fallback.
 */
function stopReason(message: string, byTimer: boolean, elapsedMs: number, timeoutMs: number): 'timeout' | 'cancelled' | undefined {
  if (byTimer || elapsedMs >= timeoutMs - TIMER_SLACK_MS) return 'timeout'
  if (message.includes('still running after')) return 'timeout'
  return /\baborted\b/.test(message) ? 'cancelled' : undefined
}

// orthanc in agent mode, argv only, no shell; any failure comes back as an
// envelope so callers handle one shape.
async function runOrthanc(
  $: EngineInterface,
  argv: readonly string[],
  profile?: string,
  timeoutMs = CLI_TIMEOUT_FLOOR_MS,
  bin?: string,
): Promise<Envelope> {
  const full = ['--agent', '--non-interactive', ...(profile ? ['--profile', profile] : []), ...argv]
  const started = await clockNow($)
  const stop = { byTimer: false }
  try {
    const command = [bin ?? (await orthancBin($)), ...full]
    const ran = timeoutMs > PROCESS_RUN_MAX_MS ? await runLong($, command, timeoutMs, stop) : await $.process.run(command, { timeoutMs })
    return (
      parseEnvelope(ran.stdout) ??
      failure('orthanc-launch-error', `orthanc exited ${ran.exitCode} with no foundry-agent-v1 envelope`, argv.join(' '), {
        exit_code: ran.exitCode,
        stderr: ran.stderr.slice(0, 4000),
      })
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const elapsedMs = (await clockNow($)) - started
    const elapsed = Math.round(elapsedMs / 1000)
    const timer = timeoutMs / 1000
    const reason = stopReason(message, stop.byTimer, elapsedMs, timeoutMs)
    const said =
      reason === 'cancelled'
        ? `The call was stopped after ${elapsed} s, before its ${timer} s limit, from outside orthanc_cli's timer: ${message}`
        : message
    return failure('orthanc-launch-error', said, argv.join(' '), {
      timeout_seconds: timer,
      ...(reason ? { reason, elapsed_seconds: elapsed } : {}),
    })
  }
}

/** The executable to start for `identity`: the file the stat found, else the name as given. */
const spawnPath = (identity: BinaryIdentity) => identity.path ?? identity.bin

// agent-manifest and version of the binary `identity` found; throws when the
// manifest has no commands, so the cache keeps the one it had.
async function readManifest($: EngineInterface, identity: BinaryIdentity): Promise<{ commands: readonly ManifestCommand[]; version: string | null }> {
  const bin = spawnPath(identity)
  const [manifest, version] = await Promise.all([
    runOrthanc($, ['agent-manifest'], undefined, 30_000, bin),
    runOrthanc($, ['version'], undefined, 15_000, bin),
  ])
  const data = version.data as { version?: unknown } | null | undefined
  const read = typeof data?.version === 'string' && data.version.trim() !== '' ? data.version.trim() : null
  tieWarning($, orthancVersionWarning(read))
  const commands = manifestFrom(manifest)
  if (commands.length === 0) {
    throw new Error(isErrorEnvelope(manifest) ? `orthanc agent-manifest failed: ${errorsOf(manifest)}` : 'orthanc agent-manifest returned no commands')
  }
  return { commands, version: read }
}

// The version warning of the last manifest read (orthanc-tie.ts V1-V5). Each
// new text is shown once; the read at session start shows it in the session's
// first lines. It never blocks a call.
let orthancTieWarning: string | null = null
const STARTUP_MANIFEST_WAIT_MS = 3_000
const shownTieWarnings = new Set<string>()
function tieWarning($: EngineInterface, warning: string | null) {
  orthancTieWarning = warning
  if (warning === null || shownTieWarnings.has(warning)) return
  shownTieWarnings.add(warning)
  // A warning never changes what a call does: a failed toast or log is dropped.
  for (const show of [() => $.ui.log(warning), () => $.ui.toast(warning)]) {
    try {
      void Promise.resolve(show()).catch(() => undefined)
    } catch {
      // dropped
    }
  }
}

/** The manifest the cache holds, and the identity of the binary a call would start now. */
type ManifestSnapshot = { loaded: LoadedManifest; current: BinaryIdentity }

/**
 * One stat walk, and a read only when the binary changed. `loaded` can be
 * another binary's (a failed read, a deleted binary): a caller that runs
 * anything compares `loaded.identity.key` with `current.key` first. Throws
 * when no manifest was ever read. The --help cache follows the binary.
 */
async function manifestSnapshot($: EngineInterface): Promise<ManifestSnapshot> {
  const current = await binaryIdentity($)
  if (current.key !== helpKey) {
    helpCache.clear()
    helpKey = current.key
  }
  const loaded = await manifestCache.get(current, () => clockNow($), () => readManifest($, current))
  return { loaded, current }
}

async function loadManifest($: EngineInterface): Promise<readonly ManifestCommand[]> {
  return (await manifestSnapshot($)).loaded.commands
}

/** orthanc_cli's refusal when the binary that would start is not the one its list came from. */
function binaryChangedFailure(loaded: LoadedManifest, current: BinaryIdentity, operation: string, when: 'before' | 'after'): Envelope {
  const from = `${named(loaded.version)} at ${spawnPath(loaded.identity)}`
  const message =
    current.path === null
      ? `orthanc is not found (${current.bin === 'orthanc' ? 'not on PATH' : `ORTHANC_BIN=${current.bin}`}), so the call was not run. The command list is from ${from}.`
      : when === 'after'
        ? `orthanc at ${current.path} changed after this call was checked, so it was not run: it was judged by the command list of ${from}. Call it again.`
        : `orthanc at ${current.path} changed, and its command list could not be read, so the call was not run: the list orthanc_cli holds is from ${from}. orthanc_help says why; reinstall orthanc or wait for the next read.`
  return failure('orthanc-binary-changed', message, operation)
}

async function helpText($: EngineInterface, path: string, identity: BinaryIdentity): Promise<string | null> {
  const cached = helpCache.get(path)
  if (cached !== undefined) return cached
  try {
    const ran = await $.process.run([spawnPath(identity), ...path.split(' '), '--help'], { timeoutMs: 15_000 })
    const text = `${ran.stdout}${ran.stderr}`.trim()
    if (text === '') return null
    helpCache.set(path, text)
    return text
  } catch {
    return null
  }
}

async function renderHelp($: EngineInterface, input: { group?: string; command?: string; query?: string }): Promise<string> {
  const { loaded, current } = await manifestSnapshot($)
  const commands = loaded.commands
  const notes = manifestCache.takeNotes()
  const withNotes = (text: string) => (notes.length === 0 ? text : `${notes.join('\n')}\n\n${text}`)
  if (!input.command) {
    // Say it in the first lines: an agent that reads the command surface learns
    // here that a write on such a stack will never run.
    const marked = (await listProfiles($)).filter(profile => profile.readOnly)
    const stacks =
      marked.length === 0
        ? []
        : [
            `Read-only stacks: ${marked.map(profile => profile.name).join(', ')} (orthanc configure list: read_only true).`,
            'orthanc_cli refuses every write on them before it asks anyone; reads and plans (the same call with --apply left off) run. Only the operator clears the mark.',
            '',
          ]
    return withNotes([...stacks, renderListing(commands, input)].join('\n'))
  }
  const path = normalizeCommand(input.command)
  const command = commands.find(entry => entry.path === path)
  if (command === undefined) return withNotes(`Unknown Orthanc command '${path}'. Use orthanc_help with query to search commands.`)
  return withNotes(renderCommand(command, await helpText($, command.path, current)))
}

// `checked` is the manifest the guard judged this call by. The binary is
// stat'ed again just before the spawn, and the call is refused when it is no
// longer the one that manifest came from; the spawn names that file. With no
// manifest (the guard's read failed) the call is refused, never read afresh.
async function executeCli($: EngineInterface, input: { command: string; args: string[]; profile?: string }, checked: LoadedManifest | undefined): Promise<Envelope> {
  if (checked === undefined) {
    return failure('orthanc-manifest-unavailable', 'orthanc_cli has no Orthanc command list for this call, so it was not run. Call orthanc_help to see why.', input.command)
  }
  const commands = checked.commands
  // The same resolution the guard classified, so what runs is what was judged.
  const resolved = resolveOrthancCommand(input.command, input.args, commands)
  const command = commands.find(entry => entry.path === resolved.path)
  if (command === undefined) {
    return failure('unknown-command', `Unknown Orthanc command '${input.command}'. Call orthanc_help first.`, input.command)
  }
  if (isCredentialCommand(command)) return credentialFailure(command)
  if (replacesBinary(command)) {
    return failure(
      'self-update-denied',
      `Orthanc command '${command.path}' replaces the orthanc binary this session reads its command list from${
        command.path === 'update' ? ' (with --plugin, the foundry plugin too)' : ''
      }, so orthanc_cli did not run it. The operator installs it in their own terminal.`,
      command.path,
    )
  }
  const wait = cliWait(command, resolved.args)
  if (wait.overCap) return overCapFailure(command, wait)
  const now = await binaryIdentity($)
  if (now.key !== checked.identity.key) return binaryChangedFailure(checked, now, command.path, 'after')
  const envelope = withStoppedHint(await runOrthanc($, [...command.path.split(' '), ...resolved.args], input.profile, wait.timeoutMs, spawnPath(now)), command)
  return guideEnvelope(envelope, command, isUsageError(envelope) ? await helpText($, command.path, now) : null)
}

async function storedScopes($: EngineInterface): Promise<Record<string, unknown>> {
  const value = await $.store.get('scopes')
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

async function saveScope($: EngineInterface, scope: FoundryScope): Promise<void> {
  updateActiveHost(scope.host)
  const next = { ...scope, updatedAt: new Date().toISOString() }
  await $.state.set(SCOPE, next)
  await $.store.set('scopes', { ...(await storedScopes($)), [next.profile]: next })
}

async function approvalMode($: EngineInterface): Promise<ApprovalMode> {
  return parseApprovalMode(asString(await $.store.get('approvalMode'))) ?? DEFAULT_APPROVAL_MODE
}

type Profile = { name: string; host: string; isDefault: boolean; status: string; readOnly: boolean }

const profilesFrom = (envelope: Envelope): Profile[] =>
  listItems(envelope, 'profiles').map(entry => ({
    name: asString(entry.name),
    host: asString(entry.host),
    isDefault: entry.is_default === true,
    status: asString(entry.status),
    // v0.7.8 reports read_only per profile (orthanc configure profile set <name> --read-only).
    readOnly: profileReadOnlyMark(entry) === true,
  }))

async function listProfiles($: EngineInterface): Promise<Profile[]> {
  return profilesFrom(await runOrthanc($, ['configure', 'list'], undefined, 30_000))
}

/**
 * What `configure list` says about the stack a call would run on, read afresh:
 * the operator marks a stack read-only in their own terminal, mid-session. A
 * list that failed, or a mark that is not a true/false, is `readOnly: null`, and
 * readOnlyStackGate turns that into a question rather than a blind write.
 */
async function stackMark($: EngineInterface): Promise<StackMark> {
  const wanted = profileArg(await currentScope($))
  const envelope = await runOrthanc($, ['configure', 'list'], undefined, 30_000)
  if (isErrorEnvelope(envelope)) return { name: wanted ?? 'default', readOnly: null }
  const rows = listItems(envelope, 'profiles')
  // Match the way orthanc matches a mark: canonical name (RO3). The stack is the one
  // /profile picked, or the default when nothing was picked, which is what orthanc
  // picks too. A named stack with no row is not the default stack, so its mark is
  // unknown and the gate asks instead of borrowing another stack's answer.
  const named = wanted === undefined ? undefined : rows.find(found => canonicalProfileName(asString(found.name)) === canonicalProfileName(wanted))
  if (wanted !== undefined && named === undefined) return { name: wanted, readOnly: null }
  const entry = named ?? rows.find(found => found.is_default === true)
  // No rows at all: nothing is configured, and an env-credential run has no profile
  // for a mark to belong to (orthanc skips those, RO6/RO21), so there is no mark.
  if (rows.length === 0) return { name: wanted ?? 'default', readOnly: false }
  // Rows, but no default and nothing picked: the stack is not identifiable, so the
  // mark is unknown and the gate asks rather than answering "writable".
  if (entry === undefined) return { name: wanted ?? 'default', readOnly: null }
  return { name: asString(entry.name), readOnly: profileReadOnlyMark(entry) }
}

async function activateProfile($: EngineInterface, profile: Profile): Promise<FoundryScope> {
  const next = normalizeScope((await storedScopes($))[profile.name], profile.name, profile.host)
  // A remembered subagent prompt belongs to the profile it was given under: none crosses a switch.
  subagentPrompts.clear()
  await $.env.set('FOUNDRY_PROFILE', profile.name)
  await $.store.set('defaultProfile', profile.name)
  await $.state.set(BRANCH, null)
  await saveScope($, { ...next, host: profile.host || next.host })
  return next
}

async function startupScope($: EngineInterface): Promise<void> {
  const profiles = await listProfiles($)
  const wanted = (await $.env.get('FOUNDRY_PROFILE')) || asString(await $.store.get('defaultProfile'))
  const chosen = profiles.find(profile => profile.name === wanted) ?? profiles.find(profile => profile.isDefault)
  if (chosen === undefined) {
    await $.state.set(SCOPE, emptyScope(wanted || 'unknown', ''))
    return
  }
  const scope = normalizeScope((await storedScopes($))[chosen.name], chosen.name, chosen.host)
  updateActiveHost(chosen.host || scope.host)
  await $.env.set('FOUNDRY_PROFILE', chosen.name)
  await $.state.set(SCOPE, { ...scope, host: chosen.host || scope.host })
}

async function currentScope($: EngineInterface): Promise<FoundryScope> {
  return normalizeScope((await $.state.get(SCOPE)).value, 'unknown', '')
}

const profileArg = (scope: FoundryScope) => (scope.profile === 'unknown' ? undefined : scope.profile)

const spaceArgs = (scope: FoundryScope) => (scope.namespace ? ['--space-rid', scope.namespace.rid] : [])

function contextText(scope: FoundryScope, mode: ApprovalMode): string {
  const lines = [
    '# Palantir Foundry',
    'Tools: `mcp__foundry__orthanc_help` (orthanc_help in the skills) discovers the Orthanc command surface; ' +
      '`mcp__foundry__orthanc_cli` (orthanc_cli) runs Orthanc in agent mode. Prefer them over raw `orthanc` in Bash ' +
      'and over any Palantir MCP server, which is a read-only fallback for documentation.',
    `Foundry stack: ${scope.profile}${scope.host ? ` (${scope.host})` : ''}. The operator switches it with /profile; do not pass --profile.`,
    ...contextLines(scope),
  ]
  if (hasFocus(scope)) {
    lines.push(
      'Start Foundry resource discovery from the selected ontology, projects and resources.',
      'For a bounded change: inspect the target, make the smallest reversible change, then run focused verification.',
      'Read documentation only for a concrete unknown, a tool error, or a high-risk irreversible operation.',
    )
  }
  lines.push(modeGuidance(mode))
  return lines.join('\n')
}

const RULES_LIMIT = 4000

// Operator rules for the Haiku guard: ~/.claude/foundry/rules.md (the
// operator's), then the project's .claude/foundry-rules.md, which a cloned
// repository can carry and so may only make the guard stricter. They steer the
// guard only; the branch rule and the destructive rule run before it.
type OperatorRule = { path: string; text: string; isProject: boolean }
// Read once per session: an edit made mid-session (by anyone) waits for the next.
let rulesSnapshot: OperatorRule[] | undefined

async function operatorRules($: EngineInterface): Promise<OperatorRule[]> {
  if (rulesSnapshot !== undefined) return rulesSnapshot
  const home = (await $.env.get('HOME'))?.trim()
  const paths = [...(home ? [{ path: `${home}/.claude/foundry/rules.md`, isProject: false }] : []), { path: '.claude/foundry-rules.md', isProject: true }]
  const found: { path: string; text: string; isProject: boolean }[] = []
  for (const { path, isProject } of paths) {
    const text = await $.fs.read(path).then(String).catch(() => '')
    if (text.trim() !== '') found.push({ path, text: text.trim().slice(0, RULES_LIMIT), isProject })
  }
  rulesSnapshot = found
  return found
}

// The auto tier's classifier: a Haiku call.
// Anything but a clean JSON verdict is null, which the ladder turns into ask.
// Project rules can come with a cloned repository, so they only tighten: the
// guard runs with and without them and the stricter verdict stands.
async function guardVerdict(
  $: EngineInterface,
  tool: string,
  input: unknown,
  classification: GateClassification,
  agentKey: string,
): Promise<GuardVerdict | null> {
  const rules = await operatorRules($)
  const operator = rules.filter(rule => !rule.isProject).map(rule => rule.text).join('\n\n')
  const project = rules.filter(rule => rule.isProject).map(rule => rule.text).join('\n\n')
  const base = await guardOnce($, tool, input, classification, operator, '', agentKey)
  if (project === '' || base === null || base.action === 'deny') return base
  const withProject = await guardOnce($, tool, input, classification, operator, project, agentKey)
  if (withProject === null) return null
  return GUARD_RANK[withProject.action] > GUARD_RANK[base.action] ? withProject : base
}

const GUARD_RANK = { approve: 0, ask: 1, deny: 2 } as const

async function guardOnce(
  $: EngineInterface,
  tool: string,
  input: unknown,
  classification: GateClassification,
  operator: string,
  project: string,
  agentKey: string,
): Promise<GuardVerdict | null> {
  const request = guardRequest(tool, input, classification, operator, project)
  const startMs = Date.now()
  const answer = (await $.model.complete(request)) as { isAnswered: boolean; text?: string; reason?: string; usage?: unknown; isSchemaApplied?: boolean }
  const verdict = answer.isAnswered && typeof answer.text === 'string' ? parseGuardAnswer(answer.text) : null
  recordGuardCall(agentKey, {
    model: request.model,
    maxTokens: request.maxTokens,
    ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
    schema: request.schema !== undefined,
    startMs,
    endMs: Date.now(),
    answered: answer.isAnswered === true,
    ...(answer.isAnswered === true ? {} : { unanswered: typeof answer.reason === 'string' ? answer.reason : 'unknown' }),
    ...(answer.isSchemaApplied !== undefined ? { schemaApplied: answer.isSchemaApplied } : {}),
    parsed: verdict !== null,
    ...(verdict ? { action: verdict.action } : {}),
    usage: readUsage(answer.usage),
  })
  return verdict
}

// The session's directory; '/' where the host has none (the test kit).
async function sessionCwd($: EngineInterface): Promise<string> {
  try {
    return await $.session.cwd()
  } catch {
    return '/'
  }
}

async function homeDir($: EngineInterface): Promise<string> {
  try {
    return (await $.env.get('HOME'))?.trim() ?? ''
  } catch {
    return ''
  }
}

// Orthanc resolves its config dir from XDG_CONFIG_HOME when the operator set it
// (profiles.rs config_dir), so the mark-store guard has to resolve it the same way.
async function xdgConfigHome($: EngineInterface): Promise<string> {
  try {
    return (await $.env.get('XDG_CONFIG_HOME'))?.trim() ?? ''
  } catch {
    return ''
  }
}

// Tracing: one OTLP trace per turn that touched Foundry, sent to Langfuse or
// any OTLP/HTTP collector. Config comes from the environment, else from an env
// file (~/.claude/foundry/otel.env, which Claude cannot write) sourced in a
// subprocess; keys and headers stay in the mod's memory and are never shown.
// Tracing never changes a gate outcome and never blocks a turn.
// fullIo is FOUNDRY_TRACE_FULL_IO as asked; each turn's export checks it again against that turn's tenancy (fullIoAllowed).
// stepGenerations is FOUNDRY_TRACE_FULL_IO or FOUNDRY_TRACE_STEP_GENERATIONS as asked, gated the same way per turn.
type Tracing = { config: TraceConfig; resource: Record<string, string>; redact: RegExp[]; everyTurn: boolean; source: string; tenancyEnv: TraceEnv; fullIo: boolean; stepGenerations: boolean }
type TurnTrace = {
  traceId: string
  rootSpanId: string
  turnId?: string
  startMs: number
  prompt: string
  spans: SpanRecord[]
  touched: boolean
  dropped: number
  // Full I/O of non-Foundry calls, by span id: redacted and bounded, kept off
  // the spans and joined to them at export only when the turn passes the gate.
  fullIo: Map<string, { input?: string; output?: string }>
  // Whether the gate held when the turn started; a turn begun on a client profile gets no full I/O.
  fullIoAtStart?: boolean
  // The main turn's own range of the session transcript, when the step-generation
  // gate held at its start: from its size then, to the size when the next main
  // turn started (open while none has). Its export reads that range and no other.
  transcript?: TranscriptRange
  // Whether this main turn's prompt follows a main turn that ended without an
  // answer (the user's correction): read once, at the turn's start, so neither
  // a later turn's ending nor a subagent's can relabel it.
  correctionFollowup?: boolean
}
type TranscriptRange = { path: string; from: number; to?: number }
type GateNote = {
  outcome?: string
  reason?: string
  command?: string
  manifestKind?: string
  hasApplyFlag?: boolean
  knownPaths?: ReadonlySet<string>
  approvalMode?: string
  fdeActive?: boolean
  envelope?: Record<string, unknown>
  spilled?: boolean
  notRun?: boolean
  foundry: boolean
}
let tracing: Tracing | null = null
let activeHostPattern: RegExp | null = null
let literalNote = ''
let tracingNote = 'off: no OTLP endpoint or Langfuse keys configured'
let lastExport: { traceId: string; status: string; atMs: number; error?: string } | null = null
// The last main turn's ending, read by the next main turn when it starts: only
// a main turn answers the user, only the last one counts, and a fresh session
// starts with none. undefined until one has ended.
let mainTurnAnswered: boolean | undefined = undefined
let sessionStats = { exported: 0, failed: 0, toolCalls: 0, orthancCalls: 0, orthancFailures: 0, scoresSent: 0, scoresFailed: 0 }
let guardStats = emptyGuardStats()
const turnTraces = new Map<string, TurnTrace>()
// For subagent turns under full I/O: the last prompt each subagent's run began
// with (a continued turn starts with ""), with the profile it was given under,
// kept only when the gate held then; and which subagents are the mod's own.
const subagentPrompts = new Map<string, { text: string; profile: string }>()
const foundryAgents = new Set<string>()
// The session's transcript offset tracking: the range of the latest main turn,
// still open, closed by the next main turn's start before that turn writes a line.
let openTranscript: TranscriptRange | null = null
const MAX_REMEMBERED_AGENTS = 200
const ENV_FILE_TIMEOUT_MS = 10_000
const MAX_SPANS = 200
const STALE_TURN_MS = 3_600_000

function updateActiveHost(host: string | undefined): void {
  activeHostPattern = hostPattern(host)
}

function activeRedactPatterns(): RegExp[] {
  if (!tracing) return activeHostPattern ? [activeHostPattern] : []
  return activeHostPattern ? [...tracing.redact, activeHostPattern] : tracing.redact
}

// Read as data (parseEnvFile), never sourced. 1Password references resolve
// through `op read` by argv, in-process; the values never reach the model.
async function traceEnvFromFile($: EngineInterface, path: string): Promise<TraceEnv | null> {
  const text = await $.fs.read(path).then(String).catch(() => null)
  if (text === null) return null
  const { env, refs, literalSecrets } = parseEnvFile(text)
  if (literalSecrets.length > 0) literalNote = ` (ignored ${literalSecrets.join(', ')}: write them as op:// references)`
  // Together, so a hung `op` costs one timeout, not one per reference.
  await Promise.all(
    Object.entries(refs).map(async ([key, ref]) => {
      const ran = await $.process.run(['op', 'read', '--no-newline', ref], { timeoutMs: ENV_FILE_TIMEOUT_MS }).catch(() => null)
      if (ran && ran.exitCode === 0 && ran.stdout.trim() !== '') env[key] = ran.stdout.trim()
    }),
  )
  return env
}

async function loadTracing($: EngineInterface, profile: string | null): Promise<void> {
  tracing = null
  literalNote = ''
  // $.env.get takes literal names, so the variables the mod reads stay listable.
  const read = (value: string | undefined) => value || undefined
  const env: TraceEnv = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: read(await $.env.get('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT')),
    OTEL_EXPORTER_OTLP_ENDPOINT: read(await $.env.get('OTEL_EXPORTER_OTLP_ENDPOINT')),
    OTEL_EXPORTER_OTLP_HEADERS: read(await $.env.get('OTEL_EXPORTER_OTLP_HEADERS')),
    LANGFUSE_BASE_URL: read(await $.env.get('LANGFUSE_BASE_URL')),
    LANGFUSE_HOST: read(await $.env.get('LANGFUSE_HOST')),
    LANGFUSE_PUBLIC_KEY: read(await $.env.get('LANGFUSE_PUBLIC_KEY')),
    LANGFUSE_SECRET_KEY: read(await $.env.get('LANGFUSE_SECRET_KEY')),
    FOUNDRY_OTEL: read(await $.env.get('FOUNDRY_OTEL')),
    FOUNDRY_OTEL_TOOL_IO: read(await $.env.get('FOUNDRY_OTEL_TOOL_IO')),
    PALANTIR_AGENT_OTEL_TOOL_IO: read(await $.env.get('PALANTIR_AGENT_OTEL_TOOL_IO')),
    OTEL_SERVICE_NAME: read(await $.env.get('OTEL_SERVICE_NAME')),
    OTEL_RESOURCE_ATTRIBUTES: read(await $.env.get('OTEL_RESOURCE_ATTRIBUTES')),
    FOUNDRY_OTEL_REDACT_DOMAINS: read(await $.env.get('FOUNDRY_OTEL_REDACT_DOMAINS')),
    FOUNDRY_TRACE_ENV: read(await $.env.get('FOUNDRY_TRACE_ENV')),
    FOUNDRY_TRACE_SANDBOX_PROFILES: read(await $.env.get('FOUNDRY_TRACE_SANDBOX_PROFILES')),
    FOUNDRY_TRACE_FULL_IO: read(await $.env.get('FOUNDRY_TRACE_FULL_IO')),
    FOUNDRY_TRACE_STEP_GENERATIONS: read(await $.env.get('FOUNDRY_TRACE_STEP_GENERATIONS')),
  }
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
  let source = 'environment'
  if ((env.FOUNDRY_OTEL ?? '').toLowerCase() === 'off') {
    tracingNote = 'off: FOUNDRY_OTEL=off'
    return
  }
  if (traceConfig(env) === null) {
    const home = await homeDir($)
    // Only the operator's own file: a path from the environment could come with a project.
    if (home === '') return
    const path = `${home}/.claude/foundry/otel.env`
    const fromFile = await traceEnvFromFile($, path).catch(() => null)
    if (fromFile === null) return
    // The tenancy and full-I/O keys keep the environment's value over the file's: the file must not relabel a client run, nor turn on full I/O the environment turned off.
    const declared = {
      FOUNDRY_TRACE_ENV: env.FOUNDRY_TRACE_ENV,
      FOUNDRY_TRACE_SANDBOX_PROFILES: env.FOUNDRY_TRACE_SANDBOX_PROFILES,
      FOUNDRY_TRACE_FULL_IO: env.FOUNDRY_TRACE_FULL_IO,
      FOUNDRY_TRACE_STEP_GENERATIONS: env.FOUNDRY_TRACE_STEP_GENERATIONS,
    }
    // An operator's tool I/O opt-out in the environment holds too: the file cannot turn tool I/O back on.
    const toolIoOff = { FOUNDRY_OTEL_TOOL_IO: env.FOUNDRY_OTEL_TOOL_IO, PALANTIR_AGENT_OTEL_TOOL_IO: env.PALANTIR_AGENT_OTEL_TOOL_IO }
    Object.assign(env, fromFile)
    for (const [key, value] of Object.entries(declared)) if (value !== undefined) env[key] = value
    for (const [key, value] of Object.entries(toolIoOff)) if (value?.toLowerCase() === 'off') env[key] = value
    source = '~/.claude/foundry/otel.env'
  }
  const config = traceConfig(env)
  if (config === null) {
    tracingNote = (env.FOUNDRY_OTEL ?? '').toLowerCase() === 'off' ? 'off: FOUNDRY_OTEL=off' : `off: ${source} has no OTLP endpoint or Langfuse keys (or a key reference did not resolve)`
    return
  }
  tracing = {
    config,
    resource: resourceAttributes(env, profile),
    redact: domainPatterns(env.FOUNDRY_OTEL_REDACT_DOMAINS),
    everyTurn: (env.FOUNDRY_OTEL ?? '').toLowerCase() === 'all',
    source,
    tenancyEnv: { FOUNDRY_TRACE_ENV: env.FOUNDRY_TRACE_ENV, FOUNDRY_TRACE_SANDBOX_PROFILES: env.FOUNDRY_TRACE_SANDBOX_PROFILES },
    // FOUNDRY_OTEL_TOOL_IO=off is the operator's opt-out of tool I/O: it wins over full I/O.
    fullIo: config.toolIo && fullIoRequested(env),
    // Generations carry the model's whole I/O: the tool I/O opt-out wins over them too.
    stepGenerations: config.toolIo && stepGenerationsRequested(env),
  }
  $.ui.log(`foundry: tracing to ${config.host}`, { to: 'debug' })
  const fullIoNote = tracing.fullIo ? ', full I/O and model steps on sandbox and eval turns' : tracing.stepGenerations ? ', model steps on sandbox and eval turns' : ''
  tracingNote = `on: ${config.host} (from ${source}${config.toolIo ? '' : ', tool input and output off'}${fullIoNote}${tracing.everyTurn ? ', every turn' : ', Foundry turns'})`
}

function startTurn(key: string, prompt: string, nowMs: number, turnId?: string): TurnTrace {
  for (const [stale, turn] of turnTraces) if (stale !== 'main' && nowMs - turn.startMs > STALE_TURN_MS) turnTraces.delete(stale)
  const turn: TurnTrace = { traceId: randomHex(32), rootSpanId: randomHex(16), ...(turnId ? { turnId } : {}), startMs: nowMs, prompt, spans: [], touched: false, dropped: 0, fullIo: new Map() }
  turnTraces.set(key, turn)
  return turn
}

function recordTool(key: string, tool: string, toolUseId: string | undefined, input: unknown, ran: unknown, note: GateNote, startMs: number, endMs: number, fullIoNow = false): void {
  if (tracing === null) return
  const turn = turnTraces.get(key) ?? startTurn(key, '', startMs)
  turn.touched ||= note.foundry
  sessionStats.toolCalls += 1
  if (turn.spans.length >= MAX_SPANS) {
    turn.dropped += 1
    return
  }
  const redact = activeRedactPatterns()
  const span = buildToolSpan({
    parentSpanId: turn.rootSpanId,
    tool,
    toolUseId,
    input,
    ran,
    startMs,
    endMs,
    foundry: note.foundry,
    toolIo: tracing.config.toolIo,
    redact,
    command: note.command,
    manifestKind: note.manifestKind,
    hasApplyFlag: note.hasApplyFlag,
    knownPaths: note.knownPaths,
    gateOutcome: note.outcome,
    gateReason: note.reason,
    approvalMode: note.approvalMode,
    fdeActive: note.fdeActive,
    envelope: note.envelope,
    spilled: note.spilled,
    notRun: note.notRun,
  })
  if (span.attributes['orthanc.command']) {
    sessionStats.orthancCalls += 1
    if (span.error) sessionStats.orthancFailures += 1
  }
  // Captured only when the gate holds at the call, and joined at export only if it holds then too.
  if (tracing.fullIo && fullIoNow) {
    const io = fullToolIo({ foundry: note.foundry, input, ran, redact })
    if (io) turn.fullIo.set(span.spanId, io)
  }
  turn.spans.push(span)
}

// One guard-model call, as a generation span in the turn it served, and in the session's counters.
function recordGuardCall(key: string, call: GuardCall): void {
  addGuardCall(guardStats, call)
  if (tracing === null) return
  const turn = turnTraces.get(key) ?? startTurn(key, '', call.startMs)
  turn.touched = true
  if (turn.spans.length >= MAX_SPANS) {
    turn.dropped += 1
    return
  }
  turn.spans.push({
    spanId: randomHex(16),
    parentSpanId: turn.rootSpanId,
    name: 'foundry guard',
    startMs: call.startMs,
    endMs: call.endMs,
    attributes: {
      'langfuse.observation.type': 'generation',
      'gen_ai.request.model': call.model,
      'langfuse.observation.model.name': call.model,
      'langfuse.observation.usage_details': JSON.stringify({
        input: call.usage.input,
        output: call.usage.output,
        cache_read_input_tokens: call.usage.cacheRead,
        cache_creation_input_tokens: call.usage.cacheCreation,
      }),
      ...(call.answered ? {} : { 'langfuse.observation.level': 'WARNING' }),
      'foundry.guard.max_tokens': call.maxTokens,
      'foundry.guard.answered': call.answered,
      'foundry.guard.parsed': call.parsed,
      'foundry.guard.schema': call.schema,
      ...(call.unanswered ? { 'foundry.guard.unanswered_reason': call.unanswered } : {}),
      ...(call.action ? { 'foundry.guard.action': call.action } : {}),
      ...(call.thinking !== undefined ? { 'foundry.guard.thinking': call.thinking } : {}),
      ...(call.effort ? { 'foundry.guard.effort': call.effort } : {}),
      ...(call.schemaApplied !== undefined ? { 'foundry.guard.schema_applied': call.schemaApplied } : {}),
    },
  })
}

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_REMEMBERED_AGENTS) map.delete(map.keys().next().value!)
}

// The full-I/O gate against the profile active now (false when FOUNDRY_TRACE_FULL_IO is off), and that profile.
async function fullIoGate($: EngineInterface): Promise<{ allowed: boolean; profile: string }> {
  if (tracing === null || !tracing.fullIo) return { allowed: false, profile: 'unset' }
  const env = tracing.tenancyEnv
  const profile = await currentScope($)
    .then(scope => profileArg(scope) ?? null)
    .catch(() => null)
  const tenancy = classifyTrace(env, profile)
  return { allowed: fullIoAllowed(true, tenancy), profile: tenancy.profile }
}

// A subagent's prompt, kept for its turns that start with "" or unheard; only
// while the gate holds, so a prompt given on a client profile is never kept.
function rememberPrompt(key: string, text: string, gate: { allowed: boolean; profile: string }): void {
  if (key === 'main') return
  if (!gate.allowed) subagentPrompts.delete(key)
  else if (text !== '') remember(subagentPrompts, key, { text, profile: gate.profile })
}

async function noteTurnStart($: EngineInterface, key: string, text: string, nowMs: number, turnId?: string): Promise<void> {
  const turn = startTurn(key, text, nowMs, turnId)
  if (tracing === null) return
  // The correction signal for this prompt, decided here and kept on the turn:
  // the last main turn ended without an answer, so this one follows the user's
  // steer. A subagent's turn is not the user's prompt: it never carries it.
  if (key === 'main') turn.correctionFollowup = mainTurnAnswered === false
  if (key === 'main' && tracing.stepGenerations) await noteTranscriptStart($, turn).catch(() => undefined)
  if (!tracing.fullIo) return
  const gate = await fullIoGate($)
  turn.fullIoAtStart = gate.allowed
  rememberPrompt(key, text, gate)
}

// The session transcript, as Claude Code names it, from HOME, the session's directory and id; null where it cannot be named.
async function sessionTranscript($: EngineInterface): Promise<string | null> {
  const [home, cwd, sessionId] = await Promise.all([homeDir($), $.session.cwd().catch(() => ''), $.session.id().catch(() => '')])
  return transcriptPath(home, cwd, sessionId)
}

// Each main turn's generations are the transcript's lines from where it started
// to where the next main turn started: both offsets are taken at the turn starts
// and kept on the turns, so an export that runs late reads its own turn's lines,
// never a later turn's (a client one above all), and never an earlier one's.
// A transcript that cannot be measured gets no steps: only one known not to
// exist yet starts at 0. The turn's prompt line may land before its start: the
// turn's own prompt stands in for it.
async function noteTranscriptStart($: EngineInterface, turn: TurnTrace): Promise<void> {
  if (tracing === null || !tracing.stepGenerations) return
  // The previous main turn ends here, whatever this one's fate.
  const previous = openTranscript
  openTranscript = null
  const path = await sessionTranscript($)
  const size = path === null ? null : await transcriptSize($, path)
  if (previous !== null) previous.to = path === previous.path && size !== null ? size : previous.from
  if (path === null || size === null) return
  const range: TranscriptRange = { path, from: size }
  openTranscript = range
  const profile = await currentScope($)
    .then(scope => profileArg(scope) ?? null)
    .catch(() => null)
  if (fullIoAllowed(true, classifyTrace(tracing.tenancyEnv, profile))) turn.transcript = range
}

// The transcript's size now: 0 while it does not exist, null where that cannot be told.
async function transcriptSize($: EngineInterface, path: string): Promise<number | null> {
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat !== null) return stat.kind === 'file' ? stat.size : null
  const exists = await $.fs.exists(path).catch(() => null)
  return exists === false ? 0 : null
}

// The model calls in the turn's range (to its end, or the file's end while it is
// open), up to the last complete line; null where there are none to send: no
// transcript, unreadable, shrunk, too large, or a line that is not JSON.
type TranscriptSteps = ReturnType<typeof parseTranscriptSteps>['steps']
async function readTranscript($: EngineInterface, range: TranscriptRange): Promise<TranscriptSteps | null> {
  const stat = await $.fs.stat(range.path).catch(() => null)
  if (stat === null || stat.kind !== 'file') return null
  // Read the bound once: a next turn's start may close the range meanwhile.
  const to = range.to ?? stat.size
  if (stat.size < to || to < range.from || to - range.from > TRANSCRIPT_MAX_READ_BYTES) return null
  if (to === range.from) return []
  const text = await $.fs.read(range.path, { offset: range.from, length: to - range.from }).catch(() => null)
  if (typeof text !== 'string') return null
  const parsed = parseTranscriptSteps(completeLines(text).text)
  return parsed.malformed ? null : parsed.steps
}

// A turn that answered ends on a step the model ended: if the transcript reads
// but that line is not in it yet, read once more after a moment (within the
// turn's range still); if that read fails, the turn falls back.
const TRANSCRIPT_SETTLE_MS = 300
const unsettled = (steps: TranscriptSteps | null) => steps !== null && steps.at(-1)?.stopReason !== 'end_turn'

async function transcriptSteps($: EngineInterface, range: TranscriptRange, answered: boolean): Promise<TranscriptSteps | null> {
  let steps = await readTranscript($, range)
  if (answered && unsettled(steps)) {
    await $.clock.sleep(TRANSCRIPT_SETTLE_MS).catch(() => undefined)
    steps = await readTranscript($, range)
  }
  return steps === null || steps.length === 0 ? null : steps
}

type TurnEnd = { answer: string; usage: unknown; reason: string; endMs: number; turnId?: string; durationMs?: number }

async function exportTurn($: EngineInterface, key: string, end: TurnEnd): Promise<void> {
  const { answer, usage, reason, endMs } = end
  // What the next main turn's correction flag reads, recorded before any await:
  // a turn that ended without an answer sent the user back in to steer. A
  // subagent's ending is not the user's turn, so it leaves the next one alone.
  if (key === 'main') mainTurnAnswered = reason === 'answer'
  let turn = turnTraces.get(key)
  turnTraces.delete(key)
  // A subagent turn whose start no hook heard (held past its bound, or a fork)
  // ends alone; under full I/O it is still a turn, its prompt the remembered one.
  const late = turn === undefined && tracing !== null && tracing.fullIo && key !== 'main' && foundryAgents.has(key)
  if (late) {
    turn = { traceId: randomHex(32), rootSpanId: randomHex(16), ...(end.turnId ? { turnId: end.turnId } : {}), startMs: endMs - Math.max(0, end.durationMs ?? 0), prompt: '', spans: [], touched: false, dropped: 0, fullIo: new Map() }
  }
  // In FDE mode every turn is part of the engagement, so every turn is exported.
  const fde = await fdeState($).catch(() => null)
  if (tracing === null || turn === undefined) return
  const exported = turn.touched || tracing.everyTurn || fde !== null
  // Under full I/O the mod's own subagents' turns are exported even when they ran no Foundry call.
  if (!exported && !(tracing.fullIo && key !== 'main' && foundryAgents.has(key))) return
  // Classified per turn against the profile active now: a mid-session switch to a client profile is client data from then on.
  const profile = await currentScope($)
    .then(scope => profileArg(scope) ?? null)
    .catch(() => null)
  const tenancy = classifyTrace(tracing.tenancyEnv, profile)
  // The full-I/O gate, per turn and fail-closed: asked for AND training-eligible.
  const fullIo = fullIoAllowed(tracing.fullIo, tenancy) && turn.fullIoAtStart !== false
  const foundrySubagent = fullIo && key !== 'main' && foundryAgents.has(key)
  // A late turn exists for full I/O alone: on a turn the gate refuses, it is dropped as before.
  if ((late && !fullIo) || (!exported && !foundrySubagent)) return
  const sessionId = await $.session.id().catch(() => 'unknown')
  const mode = await approvalMode($).catch(() => undefined)
  const redact = activeRedactPatterns()
  const rootAttributes = buildTurnAttributes({
    key,
    turnId: turn.turnId ?? end.turnId,
    sessionId,
    reason,
    spans: turn.spans,
    dropped: turn.dropped,
    durationMs: endMs - turn.startMs,
    approvalMode: mode,
    fdeBranchRid: fde?.branchRid,
    fdeGoal: fde?.goal,
    redact,
    tenancy,
    harnessVersion: PLUGIN_VERSION,
    fullIo,
    // The flag this turn read at its own start: never recomputed at export.
    userCorrectionFollowup: turn.correctionFollowup === true,
  })
  const root: SpanRecord = {
    spanId: turn.rootSpanId,
    name: key === 'main' ? 'claude-foundry turn' : 'claude-foundry subagent turn',
    startMs: turn.startMs,
    endMs,
    attributes: rootAttributes,
    ...(reason === 'error' || reason === 'refusal' ? { error: reason } : {}),
  }
  // A subagent's I/O under full I/O: its prompt (the run's, for a continued
  // turn) and its answer, redacted and bounded like a tool's. Otherwise as ever.
  const subagentIo = fullIo && key !== 'main'
  // The remembered prompt only under the profile it was given under.
  const remembered = subagentIo ? subagentPrompts.get(key) : undefined
  const promptText = turn.prompt || (remembered !== undefined && remembered.profile === tenancy.profile ? remembered.text : '')
  const serialize = subagentIo ? serializeFullIo : serializePayload
  const prompt = serialize(promptText || undefined, redact)
  const output = serialize(answer || undefined, redact)
  if (prompt) root.attributes['langfuse.observation.input'] = prompt
  if (output) root.attributes['langfuse.observation.output'] = output
  // Non-Foundry calls' I/O joins its spans only past the gate; a client turn's is dropped here unsent.
  if (fullIo) {
    for (const span of turn.spans) {
      const io = turn.fullIo.get(span.spanId)
      if (io?.input) span.attributes['langfuse.observation.input'] = io.input
      if (io?.output) span.attributes['langfuse.observation.output'] = io.output
    }
  }
  turn.fullIo.clear()
  const spans = [root, ...turn.spans]
  // Langfuse reads the environment per observation; children carry the root's so none lands in 'default'.
  for (const span of turn.spans) span.attributes['langfuse.environment'] = tenancy.environment
  // Per-step generations, under the same gate as full I/O and only for a main
  // turn that began past it; any trouble with the transcript falls back to the
  // usage-only span below.
  const stepsAllowed = tracing.stepGenerations && key === 'main' && turn.transcript !== undefined && fullIoAllowed(true, tenancy)
  const steps = stepsAllowed ? await transcriptSteps($, turn.transcript!, reason === 'answer').catch(() => null) : null
  const generations = steps && steps.length > 0 ? buildGenerationSpans({ steps, parentSpanId: turn.rootSpanId, environment: tenancy.environment, turnStartMs: turn.startMs, turnEndMs: endMs, redact, prompt: turn.prompt }) : null
  if (generations !== null) {
    spans.push(...generations.spans)
    root.attributes['foundry.generation.count'] = generations.spans.length
    if (generations.dropped > 0) root.attributes['foundry.generations.dropped'] = generations.dropped
  }
  const counted = usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; model?: string } | undefined
  if (generations === null && counted?.model) {
    spans.push({
      spanId: randomHex(16),
      parentSpanId: turn.rootSpanId,
      name: 'model',
      startMs: turn.startMs,
      endMs,
      attributes: {
        'langfuse.observation.type': 'generation',
        'langfuse.environment': tenancy.environment,
        'gen_ai.request.model': counted.model,
        'langfuse.observation.model.name': counted.model,
        'langfuse.observation.usage_details': JSON.stringify({
          input: counted.input_tokens ?? 0,
          output: counted.output_tokens ?? 0,
          cache_read_input_tokens: counted.cache_read_input_tokens ?? 0,
          cache_creation_input_tokens: counted.cache_creation_input_tokens ?? 0,
        }),
      },
    })
  }
  const body = otlpBody(turn.traceId, tracing.resource, spans)
  const sent: { traceId: string; status: string; atMs: number; error?: string } = { traceId: turn.traceId, status: 'sending', atMs: endMs }
  lastExport = sent
  try {
    const headers = { 'User-Agent': `claude-foundry/${PLUGIN_VERSION}`, ...tracing.config.headers }
    const response = await $.http.fetch(tracing.config.url, { method: 'POST', headers, body })
    sent.status = `HTTP ${response.status}`
    if (response.ok) {
      sessionStats.exported += 1
    } else {
      sessionStats.failed += 1
      const detail = response.text ? redactString(response.text, redact).replace(/\s+/g, ' ').trim().slice(0, 160) : ''
      if (detail) sent.error = detail
    }
  } catch (error) {
    sessionStats.failed += 1
    sent.status = `failed: ${redactString(error instanceof Error ? error.message : 'fetch error', redact).slice(0, 120)}`
  }
  // The deterministic turn scores to Langfuse's scores API, whatever the trace's
  // fate: a score posting never fails the export, its failures show in /trace.
  void postScores($, turn.traceId, spans)
}

// The deterministic turn scores ride the trace through Langfuse's own scores
// API too, so the training pipeline reads them without parsing span
// attributes. Fire-and-forget and best-effort: a failed or refused score
// posting is counted and shown in /trace, never changes the export, and the
// bodies all carry a body `id` because self-hosted Langfuse 4.17.0 answers 201
// and silently drops a score without one.
async function postScores($: EngineInterface, traceId: string, spans: readonly SpanRecord[]): Promise<void> {
  if (tracing === null) return
  const api = langfuseApiBase(tracing.config)
  if (api === null) return
  try {
    const bodies = scoreBodies(traceId, turnScores(spans))
    const headers = { 'User-Agent': `claude-foundry/${PLUGIN_VERSION}`, ...tracing.config.headers }
    const results = await Promise.all(
      bodies.map(async body => {
        try {
          const response = await $.http.fetch(`${api}/scores`, { method: 'POST', headers, body: JSON.stringify(body) })
          return { ok: response.ok }
        } catch {
          // The collector unreachable: a failed posting, never a failed export.
          return { ok: false }
        }
      }),
    )
    for (const result of results) {
      if (result.ok) sessionStats.scoresSent += 1
      else sessionStats.scoresFailed += 1
    }
  } catch {
    // A score posting never fails the turn export: at most it shows in /trace.
  }
}

async function traceText($: EngineInterface): Promise<string> {
  const lines = [`Tracing ${tracingNote}${literalNote}.`]
  const guardLine = guardStatsLine(guardStats)
  if (guardLine !== '') lines.push(guardLine)
  if (tracing === null) {
    lines.push('Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS, or LANGFUSE_BASE_URL, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, in the environment or in ~/.claude/foundry/otel.env (KEY=value lines; keys as op:// references; read once per session).')
    return lines.join('\n')
  }
  lines.push(
    `Session telemetry: ${sessionStats.exported} exported, ${sessionStats.failed} export failed · ${sessionStats.orthancCalls} Orthanc calls (${sessionStats.orthancFailures} failed) across ${sessionStats.toolCalls} tool calls.`,
  )
  if (sessionStats.scoresSent > 0 || sessionStats.scoresFailed > 0) {
    lines.push(`Turn scores: ${sessionStats.scoresSent} posted${sessionStats.scoresFailed > 0 ? `, ${sessionStats.scoresFailed} failed` : ''} (Langfuse scores API).`)
  }
  if (lastExport === null) {
    lines.push('No Foundry turn exported yet this session.')
  } else {
    lines.push(`Last trace ${lastExport.traceId}: ${lastExport.status}${lastExport.error ? ` (${lastExport.error})` : ''}.`)
  }
  const api = langfuseApiBase(tracing.config)
  if (api === null) return lines.join('\n')
  const authHeaders = Object.fromEntries(Object.entries(tracing.config.headers).filter(([name]) => name.toLowerCase() !== 'content-type'))
  const headers = { 'User-Agent': `claude-foundry/${PLUGIN_VERSION}`, ...authHeaders }
  const sessionId = await $.session.id().catch(() => 'unknown')
  const [health, sessionLookup, lastLookup] = await Promise.all([
    $.http.fetch(`${api}/health`, { headers: { 'User-Agent': `claude-foundry/${PLUGIN_VERSION}` } }).catch(() => null),
    sessionId && sessionId !== 'unknown'
      ? $.http.fetch(`${api}/traces?sessionId=${encodeURIComponent(sessionId)}&limit=10`, { headers }).catch(() => null)
      : Promise.resolve(null),
    lastExport && lastExport.status.startsWith('HTTP 2')
      ? $.http.fetch(`${api}/traces/${lastExport.traceId}`, { headers }).catch(() => null)
      : Promise.resolve(null),
  ])
  if (health === null) {
    lines.push('Langfuse health check: unreachable (network or DNS error).')
  } else if (!health.ok) {
    lines.push(`Langfuse health check: HTTP ${health.status}.`)
  } else {
    let version = ''
    try {
      const parsed = JSON.parse(health.text) as { version?: unknown; status?: unknown }
      if (typeof parsed.version === 'string' && parsed.version) version = ` v${parsed.version}`
    } catch {}
    lines.push(`Langfuse health: OK${version}.`)
  }
  if (lastExport && lastExport.status.startsWith('HTTP 2')) {
    if (lastLookup?.ok) {
      let count = '?'
      try {
        const parsed = JSON.parse(lastLookup.text) as { observations?: unknown[] }
        count = String(parsed.observations?.length ?? '?')
      } catch {}
      lines.push(`Langfuse has last trace: ${count} observations.`)
    } else {
      lines.push(`Langfuse last trace lookup: ${lastLookup ? `HTTP ${lastLookup.status}` : 'failed'} (ingestion can take a few seconds; run /trace again).`)
    }
  } else if (lastExport && (lastExport.status.startsWith('HTTP 401') || lastExport.status.startsWith('HTTP 403'))) {
    lines.push('Langfuse auth failed on export: check LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY (or 1Password op:// references in ~/.claude/foundry/otel.env).')
  }
  if (sessionLookup !== null) {
    if (sessionLookup.ok) {
      const summary = summarizeLangfuseTraces(sessionLookup.text)
      if (summary !== null) {
        lines.push(`Session traces in Langfuse (${sessionId}): ${summary.total} total${summary.shown > 0 ? ` (${summary.errorTraces}/${summary.shown} recent with errors)` : ''}.`)
      }
    } else if (sessionLookup.status === 401 || sessionLookup.status === 403) {
      lines.push(`Langfuse session query auth failed (HTTP ${sessionLookup.status}): verify Langfuse keys in ~/.claude/foundry/otel.env or environment.`)
    } else {
      lines.push(`Langfuse session query: HTTP ${sessionLookup.status}.`)
    }
  }
  return lines.join('\n')
}

async function askOperator($: EngineInterface, reason: string): Promise<boolean> {
  try {
    const answer = await $.ui.ask(`Approve Foundry mutation? ${reason}`, {
      header: 'Foundry',
      options: ['Approve', 'Decline'],
    })
    return answer === 'Approve'
  } catch {
    return false
  }
}

// `notRun` is a failure that never reached Foundry (a usage error, or a call
// orthanc_cli refused itself); any other failure may have changed something.
async function serveTool(
  $: EngineInterface,
  tool: string,
  input: Record<string, unknown>,
  manifest: LoadedManifest | undefined,
): Promise<{ out: EventResult<'tool.call'>; failed: boolean; notRun: boolean; envelope?: Envelope; spilled?: boolean; commandPath?: string; manifestKind?: string; hasApplyFlag?: boolean }> {
  if (tool === ORTHANC_HELP) {
    return {
      failed: false,
      notRun: false,
      manifestKind: 'help',
      out: {
        result: await renderHelp($, {
          group: asString(input.group).trim() || undefined,
          command: asString(input.command).trim() || undefined,
          query: asString(input.query).trim() || undefined,
        }),
      },
    }
  }
  const scope = await currentScope($)
  updateActiveHost(scope.host)
  const rawCommand = normalizeCommand(asString(input.command))
  const rawArgs = Array.isArray(input.args) ? input.args.map(String) : []
  const commands = manifest?.commands ?? []
  const resolved = resolveOrthancCommand(rawCommand, rawArgs, commands)
  const entry = commands.find(item => item.path === resolved.path)
  const envelope = await executeCli($, {
    command: rawCommand,
    args: rawArgs,
    profile: profileArg(scope),
  }, manifest)
  const failed = isErrorEnvelope(envelope)
  const spillPath = await spill($, input.command, envelope)
  return {
    failed,
    notRun: failed && notRunFailure(envelope),
    envelope,
    spilled: spillPath !== undefined || isOversized(envelope),
    commandPath: entry?.path ?? (resolved.path || rawCommand),
    manifestKind: entry?.kind,
    hasApplyFlag: entry?.flags?.some(flag => flag.flag === '--apply'),
    out: {
      result: serialize(envelope, spillPath),
      ...(failed ? { context: ['The Orthanc call returned errors; read them before retrying.'] } : {}),
    },
  }
}

// Writes an oversized envelope where the model can read it whole; undefined when
// it fits inline or the write fails (the cut text still carries the page token).
async function spill($: EngineInterface, command: unknown, envelope: Envelope): Promise<string | undefined> {
  if (!isOversized(envelope)) return undefined
  const base = ((await $.env.get('TMPDIR')) || '/tmp').replace(/\/$/, '')
  const path = `${base}/foundry-orthanc/${Date.now()}-${asString(command).trim().replace(/\W+/g, '-') || 'output'}.json`
  try {
    await $.fs.write(path, JSON.stringify(envelope, null, 2))
    return path
  } catch {
    return undefined
  }
}

// ---------- /fde ----------

async function fdeState($: EngineInterface): Promise<FdeSession | null> {
  return normalizeFde((await $.state.get(FDE)).value)
}

// The session's binding, mirrored to the store so the next session can offer /fde resume.
async function setFde($: EngineInterface, fde: FdeSession | null): Promise<void> {
  // The store mirror also identifies the outgoing binding after a restart.
  // Store the new binding first, so a failed scope write cannot leave the old
  // branch active after the operator has ended or replaced it.
  const earlier = (await fdeState($)) ?? (await fdeFromEarlier($))
  await $.state.set(FDE, fde)
  await $.state.set(BRANCH, fde?.branchRid ?? null)
  await $.store.set('fdeOpen', fde)
  if (earlier !== null && (earlier.branchRid !== fde?.branchRid || earlier.profile !== fde?.profile || earlier.ontologyRid !== fde?.ontologyRid)) await dropBranchPicks($, earlier)
}

/** Remove only picks first selected on this branch. Untagged picks came from main. */
const withoutBranchPicks = (scope: FoundryScope, branchRid: string): FoundryScope => ({
  ...scope,
  resources: { ...scope.resources, ...Object.fromEntries(Object.values(ENTITY_KINDS).map(def => [def.resource, (scope.resources[def.resource] ?? []).filter(item => item.branchRid !== branchRid)])) },
})

/**
 * Takes the branch-read picks out of one stack's scope. That stack is not the
 * active one after a /profile switch, and /profile is allowed while FDE mode is
 * bound, so the picks are dropped where they were saved (same shape as
 * storeNamespace, which reaches another stack's record for the same reason).
 */
async function dropBranchPicks($: EngineInterface, binding: FdeSession): Promise<void> {
  const active = await currentScope($)
  if (active.profile === binding.profile) {
    if (active.ontology?.rid === binding.ontologyRid) await saveScope($, withoutBranchPicks(active, binding.branchRid))
    return
  }
  const stored = await storedScopes($)
  const entry = normalizeScope(stored[binding.profile], binding.profile, '')
  if (entry.ontology?.rid !== binding.ontologyRid) return
  await $.store.set('scopes', { ...stored, [binding.profile]: { ...withoutBranchPicks(entry, binding.branchRid), updatedAt: new Date().toISOString() } })
}

async function fdeFromEarlier($: EngineInterface): Promise<FdeSession | null> {
  return normalizeFde(await $.store.get('fdeOpen').catch(() => null))
}

/** While bound, the namespace in scope is the session's: nothing may move it. */
const namespaceLocked = (fde: FdeSession) =>
  `FDE mode (${fde.branchName}) holds this session to ${fde.namespace ? `namespace ${fde.namespace.name}` : 'no namespace'}; /fde end first.`

/** `space list` as namespaces: rid, display name (or path) and path, each plain enough to show. */
function spacesFrom(envelope: Envelope): FoundryNamespace[] {
  return listItems(envelope, 'spaces').flatMap(entry => {
    const rid = asString(entry.rid)
    const path = asString(entry.path)
    return rid === '' ? [] : [plainSpace({ rid, name: asString(entry.display_name) || path, path })]
  })
}

const couldNotBind = (ontology: FoundryNamed, namespace: FoundryNamespace, why: string) =>
  `Could not check that the ontology ${ontology.name} is in ${namespace.name} (${why}). FDE mode stays off; try /fde on again.`

/**
 * The global branch's name when it is an OPEN branch of the ontology, with the
 * proposal open on it. Otherwise a reason, with `transient` set when the lookup
 * failed rather than the branch being unfit, so a resume can keep the binding
 * and try again.
 */
async function openBranch(
  $: EngineInterface,
  rid: string,
  profile: string,
  ontologyRid: string,
): Promise<{ name: string; proposal: string | null } | { reason: string; transient: boolean }> {
  const envelope = await runOrthanc($, ['global-branch', 'get', rid], profile, 60_000)
  if (isErrorEnvelope(envelope)) return { reason: `global-branch get ${rid} failed: ${errorsOf(envelope)}`, transient: true }
  const fit = adoptable(envelope.data, ontologyRid)
  return typeof fit === 'string' ? { reason: fit, transient: false } : { name: fit.name, proposal: openProposal(envelope.data) }
}

// FDE mode binds the call to the session's branch (added when an ontology write
// names none) and refuses only a write aimed directly at main or master. The
// branch rule and the ladder still judge the bound call. Returns the bound
// input, and the command to record when it runs as a mutation.
async function fdeGate(
  $: EngineInterface,
  fde: FdeSession,
  input: Record<string, unknown>,
  manifest: readonly ManifestCommand[],
): Promise<{ deny: string } | { input: Record<string, unknown>; ran: string | null }> {
  const resolved = resolveOrthancCommand(asString(input.command), Array.isArray(input.args) ? input.args.map(String) : [], manifest)
  const isMutation = resolved.path !== '' && classifyOrthancCommand(resolved.path, manifest, resolved.args) === 'mutation'
  // A clone pull stays out of the *binding*: its --branch is a Code Repository
  // branch, so pinning it to the session's global branch, or reading
  // `--branch main` as a write aimed at main, would refuse a pull
  // (hooks/fde-hold.test.ts H9a). The --force form is still the write the ladder
  // judged, and it is still recorded: hooks/local-write.test.ts LW1 and
  // hooks/fde-hold.test.ts H9b.
  const bindable = isMutation && !isLocalPull(resolved.path)
  const bound = fdeBind(fde, resolved.path, resolved.args, bindable)
  if ('deny' in bound) return bound
  return { input: { ...input, command: resolved.path, args: bound.args }, ran: isMutation ? resolved.path : null }
}

// A /fde end, /fde resume or /approval yolo from one of these is the person's own typing: the terminal and Remote
// Control. An SDK turn (`claude -p`, the Agent SDK), peers, relays, channels,
// triggers and plugins are not (zay, 2026-10-21: "Not you").
const PERSON_ORIGINS = new Set(['composer', 'bridge'])
// Loose by design: a turn that carries no origin is nobody's.
type CommandOrigin = { kind?: string }
const isPerson = (origin: CommandOrigin | undefined) => PERSON_ORIGINS.has(origin?.kind ?? '')

/** Why a resume of a branch FDE mode did not make is left to the person. */
const notYourResume = (branchName: string, origin: CommandOrigin | undefined) =>
  `Only you can resume FDE mode on a branch it did not make: type /fde resume yourself. This one came from ${
    origin?.kind || 'an unknown source'
  }, and ${branchName} is not an agent/ branch. FDE mode stays off.`

/** Puts a namespace in one stored stack's scope, leaving the active stack alone. */
async function storeNamespace($: EngineInterface, profile: string, namespace: FoundryNamespace | null): Promise<void> {
  const stored = await storedScopes($)
  const entry = normalizeScope(stored[profile], profile, '')
  const next = entry.namespace?.rid === namespace?.rid ? entry : namespaceChanged(entry, namespace)
  await $.store.set('scopes', { ...stored, [profile]: { ...next, updatedAt: new Date().toISOString() } })
}

async function fdeCommand($: EngineInterface, args: string, origin: CommandOrigin | undefined): Promise<string> {
  const parsed = parseFdeArgs(args)
  const active = await fdeState($)
  const earlier = active ? null : await fdeFromEarlier($)
  if (parsed.kind === 'error') return parsed.reason
  if (parsed.kind === 'status') {
    if (active) return fdeStatus(active)
    return [
      'FDE mode is off. /fde on (or /fde <goal>) creates an agent global branch on the selected ontology and binds this session to it; /fde --branch <rid> [goal] adopts an open one.',
      ...(earlier ? [`An earlier session left ${earlier.branchName} (${goalLabel(earlier.goal)}) bound: /fde resume rebinds it, /fde end hands it off.`] : []),
    ].join('\n')
  }
  if (parsed.kind === 'end') {
    const ending = active ?? earlier
    if (ending === null) return 'FDE mode is off.'
    // Ending the mode ends the hold on it: the person's call alone.
    if (!isPerson(origin)) {
      return `Only you can end FDE mode: type /fde end yourself. This one came from ${
        origin?.kind || 'an unknown source'
      }, so ${active ? 'FDE mode stays on' : `${ending.branchName} stays bound for /fde resume`}.`
    }
    await setFde($, null)
    const history = await $.store.get('fdeHandoffs').catch(() => null)
    await $.store.set('fdeHandoffs', [...(Array.isArray(history) ? history : []), { ...ending, endedAt: new Date().toISOString() }].slice(-10))
    return fdeHandoff(ending)
  }
  if (parsed.kind === 'goal') {
    if (!active) return 'FDE mode is off, so there is no goal to set. /fde on starts it.'
    const next = { ...active, goal: parsed.goal }
    await setFde($, next)
    return `Goal set.\n${fdeStatus(next)}`
  }
  if (parsed.kind === 'resume') {
    if (active) return fdeStatus(active)
    if (earlier === null) return 'No FDE branch to resume. /fde on starts one.'
    // Only the person resumes a branch FDE mode did not make, as with /fde --branch.
    if (!isAgentBranch(earlier.branchName) && !isPerson(origin)) return notYourResume(earlier.branchName, origin)
    const open = await openBranch($, earlier.branchRid, earlier.profile, earlier.ontologyRid)
    if ('reason' in open) {
      if (open.transient) return `${open.reason} Not resumed; the earlier binding is kept, so /fde resume can try again.`
      await $.store.set('fdeOpen', null)
      return `${open.reason} Not resumed; the earlier binding is forgotten.`
    }
    if (!isAgentBranch(open.name) && !isPerson(origin)) return notYourResume(open.name, origin)
    // The prompt must show what the resumed session is held to, not what was in
    // scope while the mode was off. On another stack, only its own scope changes.
    const bound = await currentScope($)
    if (bound.profile === earlier.profile) {
      if (bound.namespace?.rid !== earlier.namespace?.rid) await saveScope($, namespaceChanged(bound, earlier.namespace))
    } else {
      await storeNamespace($, earlier.profile, earlier.namespace)
    }
    await setFde($, earlier)
    return `Resumed.\n${fdeStatus(earlier)}`
  }
  if (active) return `Already in FDE mode:\n${fdeStatus(active)}\n/fde end first.`
  const scope = await currentScope($)
  if (scope.profile === 'unknown') return 'No Foundry stack is active. Run /profile first.'
  if (scope.ontology === null) return 'Choose the ontology first (/ontology): the branch is made on it.'
  // With a namespace in scope, the session holds it: nothing is made until the
  // ontology is in it, so a refused start leaves no branch behind.
  const namespace = scope.namespace
  let spaces: FoundryNamespace[] = []
  if (namespace !== null) {
    const listed = await runOrthanc($, ['space', 'list'], scope.profile, 60_000)
    if (isErrorEnvelope(listed)) return couldNotBind(scope.ontology, namespace, `space list failed: ${errorsOf(listed)}`)
    spaces = spacesFrom(listed)
    const located = await runOrthanc($, ['resource', 'batch-get', scope.ontology.rid], scope.profile, 60_000)
    if (isErrorEnvelope(located)) return couldNotBind(scope.ontology, namespace, `batch-get failed: ${errorsOf(located)}`)
    const spaceRid = spacesOf(located.data, [scope.ontology.rid]).get(scope.ontology.rid) ?? null
    if (spaceRid === null)
      return `The ontology ${scope.ontology.name} is not in any namespace, so FDE mode cannot hold the session to ${namespace.name}. /namespace clear runs FDE mode without one. FDE mode stays off.`
    if (spaceRid !== namespace.rid) {
      const found = spaces.find(space => space.rid === spaceRid)
      return `The ontology ${scope.ontology.name} is in ${found ? found.name : `another namespace (${spaceRid})`}, not ${namespace.name}, the namespace in scope. Choose an ontology in ${namespace.name} (/ontology) or another namespace (/namespace). FDE mode stays off.`
    }
  }
  let branchRid: string
  let branchName: string
  let proposal: string | null = null
  if (parsed.kind === 'start') {
    branchName = fdeBranchName(parsed.goal, new Date())
    const create = branchCreateArgs(branchName, scope.ontology.rid, parsed.goal)
    // The plugin's own write: a read-only stack is refused here, with the call,
    // not by orthanc after it started.
    const gate = readOnlyStackGate(await stackMark($), 'global-branch create', create.slice(2), await loadManifest($).catch(() => []))
    if (gate !== null && (gate.outcome === 'block' || !(await askOperator($, gate.reason))))
      return `${gate.reason} FDE mode stays off.`
    const envelope = await runOrthanc($, create, scope.profile, 120_000)
    const rid = branchRidFrom(envelope)
    if (rid === null) return `global-branch create ${branchName} failed, so FDE mode stays off: ${errorsOf(envelope)}`
    branchRid = rid
  } else {
    const open = await openBranch($, parsed.rid, scope.profile, scope.ontology.rid)
    if ('reason' in open) return `${open.reason} FDE mode stays off.`
    // Only the person binds the session to a branch FDE mode did not make; an
    // agent/ branch is nobody else's, so it adopts from anywhere.
    if (!isAgentBranch(open.name) && !isPerson(origin)) {
      return `Only you can bind FDE mode to a branch it did not make: type /fde --branch ${parsed.rid} yourself. This one came from ${origin?.kind || 'an unknown source'}, and ${open.name} is not an agent/ branch. FDE mode stays off.`
    }
    branchRid = parsed.rid
    branchName = open.name
    proposal = open.proposal
  }
  const fde: FdeSession = {
    goal: parsed.goal,
    profile: scope.profile,
    ontologyRid: scope.ontology.rid,
    branchRid,
    branchName,
    startedAt: new Date().toISOString(),
    plans: [],
    applied: [],
    namespace: scope.namespace,
    spaces,
  }
  await setFde($, fde)
  return [
    fdeStatus(fde),
    ...(proposal ? [`It has an open proposal (${proposal}): every write here changes what its reviewers see.`] : []),
    'Ontology writes in this session that name no branch go to this one. FDE mode refuses only a write aimed directly at main or master; ' +
      'everything else on branches — proposals, deploys, merges — the branch rule and the approval ladder judge as usual.',
  ].join('\n')
}

// ---------- pickers ----------

type Source = { title: string; isMulti: boolean; items: FoundryPickItem[]; resourceKind?: FoundryResourceKind; incomplete?: boolean }
type PickerOptions = { resourceKind?: FoundryResourceKind; chain?: FoundryPickerKind[] }

const toItems = (resources: readonly FoundryResource[]): FoundryPickItem[] =>
  resources.map(entry => ({ key: entry.rid, label: entry.name, hint: entry.hint }))

/** Orthanc's note on a read, such as part of a branch listing coming from main. */
const warningNote = (envelope: Envelope): string => {
  const first = Array.isArray(envelope.warnings) ? envelope.warnings[0] : null
  return isRecord(first) ? asString(first.message).slice(0, 90) : ''
}

async function inBatches<T, R>(values: readonly T[], size: number, run: (value: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let index = 0; index < values.length; index += size) out.push(...(await Promise.all(values.slice(index, index + size).map(run))))
  return out
}

/** The folder or project RIDs a Compass walk starts from: the selected projects, else every visible one. */
async function compassRoots($: EngineInterface, scope: FoundryScope): Promise<string[] | string> {
  const selected = scope.projects.map(project => project.rid)
  if (selected.length > 0) return selected
  const projects = await runOrthanc($, ['project', 'list', ...spaceArgs(scope)], scope.profile, 120_000)
  if (isErrorEnvelope(projects)) return `project list failed: ${errorsOf(projects)}`
  return listItems(projects, 'projects').map(entry => asString(entry.rid)).filter(Boolean)
}

/** Compass resources of one kind under the selected projects, or every visible project. */
async function compassSource($: EngineInterface, scope: FoundryScope, kind: CompassKind, query: string): Promise<Source | string> {
  const def = COMPASS_KINDS[kind]
  const found = await compassRoots($, scope)
  if (typeof found === 'string') return found
  const roots = found
  if (roots.length === 0) return `No projects are visible ${scope.namespace ? `in ${scope.namespace.name}` : 'on this stack'}. No selection was saved.`
  const search = kind === 'folders' && !query.trim() ? 'ri.compass.main.folder.' : query
  const envelopes = await inBatches(roots, ROOT_CONCURRENCY, root =>
    runOrthanc($, resourceArgs(search, def.typeId, root), scope.profile, 180_000),
  )
  const failed = envelopes.filter(isErrorEnvelope)
  if (failed.length === envelopes.length && failed[0]) return `resource listing failed: ${errorsOf(failed[0])}`
  const rows = resourceRows(envelopes.flatMap(envelope => rowsOf(envelope, ['resources'])))
  return {
    title: `${def.label}${scope.projects.length > 0 ? ' in selected projects' : scope.namespace ? ` in ${scope.namespace.name}` : ''}`,
    isMulti: true,
    items: toItems(rows),
    resourceKind: kind,
  }
}

/**
 * `automate list` under the selected projects, or under the namespace in scope.
 * With neither, one walk with no --folder-rid, which is every space; `--name` is
 * orthanc's own filter, so the command's argument goes to it and not to the
 * picker's.
 */
async function automateSource($: EngineInterface, scope: FoundryScope, query: string): Promise<Source | string> {
  const name = query.trim()
  // One root, '' = no --folder-rid, which walks every space.
  let roots = ['']
  if (scope.projects.length > 0) roots = scope.projects.map(project => project.rid)
  else if (scope.namespace !== null) {
    const found = await compassRoots($, scope)
    if (typeof found === 'string') return found
    if (found.length === 0) return `No projects are visible in ${scope.namespace.name}. No selection was saved.`
    roots = found
  }
  const envelopes = await inBatches(roots, ROOT_CONCURRENCY, root =>
    runOrthanc($, ['automate', 'list', ...(root === '' ? [] : ['--folder-rid', root]), ...(name === '' ? [] : ['--name', name])], scope.profile, 180_000),
  )
  const failed = envelopes.filter(isErrorEnvelope)
  if (failed.length === envelopes.length && failed[0]) return `automate list failed: ${errorsOf(failed[0])}`
  const rows = resourceRows(envelopes.flatMap(envelope => rowsOf(envelope, ['automations'])), ['path'])
  return {
    // A root whose listing failed shrinks this list instead of failing it, so the
    // title says when that happened, and the listing is not applied on its own:
    // the operator sees the short list before picking from it.
    incomplete: failed.length > 0,
    title: `Automations${scope.projects.length > 0 ? ' in selected projects' : scope.namespace ? ` in ${scope.namespace.name}` : ''}${failed.length === 0 ? '' : ` (${failed.length} of ${envelopes.length} listings failed)`}`,
    isMulti: true,
    items: toItems(rows),
    resourceKind: 'automations',
  }
}

/**
 * `ontology object-type-list` / `ontology action-type-list` on the ontology in
 * scope, on the main branch. Orthanc takes `--branch` on both, and the mod does
 * not pass it here: a bound session picks its link types and interfaces off its
 * own branch, and a write to a type that is not on the branch is refused by the
 * branch rule and the plan gate, which judge the call itself.
 */
async function typeSource($: EngineInterface, kind: 'object-type' | 'action-type', ontology: FoundryNamed, profile: string): Promise<Source | string> {
  const isAction = kind === 'action-type'
  const envelope = await runOrthanc($, ['ontology', isAction ? 'action-type-list' : 'object-type-list', ontology.rid], profile, 120_000)
  if (isErrorEnvelope(envelope)) return `${isAction ? 'action' : 'object'}-type-list failed: ${errorsOf(envelope)}`
  return {
    title: isAction ? 'Action types' : 'Object types',
    isMulti: true,
    items: listItems(envelope, isAction ? 'action_types' : 'object_types').map(entry => ({
      key: asString(entry.api_name),
      label: asString(entry.display_name) || asString(entry.api_name),
      hint: asString(entry.api_name),
    })),
  }
}

/**
 * `ontology link-type-list` / `ontology interface-list` on the ontology in scope,
 * on FDE mode's branch when the session has one (readBranch), the way
 * `ontology definition --branch` reads one, so an FDE session picks the types of
 * its own branch.
 */
async function entitySource($: EngineInterface, kind: EntityKind, ontology: FoundryNamed, branch: { rid: string; name: string } | null, profile: string): Promise<Source | string> {
  const def = ENTITY_KINDS[kind]
  const envelope = await runOrthanc($, ['ontology', def.list, ontology.rid, ...(branch === null ? [] : ['--branch', branch.rid])], profile, 120_000)
  const where = branch === null ? '' : ` on ${branch.name}`
  if (isErrorEnvelope(envelope)) return `${def.list}${where} failed: ${errorsOf(envelope)}`
  // Orthanc warns when part of a branch read came from main (an interface's members).
  // The listing carries the note, so the title cannot claim the branch for main's rows.
  const note = warningNote(envelope)
  return {
    title: `${def.label}${where}${note === '' ? '' : ` (orthanc: ${note})`}`,
    isMulti: true,
    items: toItems(entityRows(rowsOf(envelope, [def.rows]), def.hintKeys, def.separator)),
    resourceKind: def.resource,
  }
}

async function pickerSource(
  $: EngineInterface,
  kind: FoundryPickerKind,
  scope: FoundryScope,
  query: string,
  resourceKind?: FoundryResourceKind,
): Promise<Source | string> {
  if (kind === 'profile') {
    const profiles = await listProfiles($)
    return {
      title: 'Foundry stack',
      isMulti: false,
      items: profiles.map(profile => ({
        key: profile.name,
        label: profile.name,
        hint: [profile.host, profile.status, profile.readOnly ? 'read-only' : '', profile.name === scope.profile ? 'active' : '']
          .filter(Boolean)
          .join(' · '),
      })),
    }
  }
  if (scope.profile === 'unknown') return 'No Foundry stack is active. Run /profile first.'
  if (kind === 'resource') {
    if (resourceKind && resourceKind in COMPASS_KINDS) return compassSource($, scope, resourceKind as CompassKind, query)
    return 'This resource kind has no listing; use its lookup command.'
  }
  if (kind === 'namespace') {
    const envelope = await runOrthanc($, ['space', 'list'], scope.profile, 60_000)
    if (isErrorEnvelope(envelope)) return `space list failed: ${errorsOf(envelope)}`
    const rows = spacesFrom(envelope).map(space => ({ key: space.rid, label: space.name, hint: space.path }))
    if (rows.length === 0) return 'No namespaces are visible on this stack. No selection was saved.'
    return {
      title: 'Namespace',
      isMulti: false,
      items: [{ key: '', label: 'All namespaces', hint: 'no namespace in scope' }, ...rows],
    }
  }
  if (kind === 'ontology') {
    const envelope = await runOrthanc($, ['ontology', 'list'], scope.profile, 60_000)
    if (isErrorEnvelope(envelope)) return `ontology list failed: ${errorsOf(envelope)}`
    return {
      title: 'Ontology',
      isMulti: false,
      items: listItems(envelope, 'data').map(entry => ({
        key: asString(entry.rid),
        label: asString(entry.display_name) || asString(entry.api_name),
        hint: asString(entry.rid),
      })),
    }
  }
  if (kind === 'project') {
    const envelope = await runOrthanc($, ['project', 'list', ...spaceArgs(scope)], scope.profile, 120_000)
    if (isErrorEnvelope(envelope)) return `project list failed: ${errorsOf(envelope)}`
    return {
      title: scope.namespace ? `Projects in ${scope.namespace.name}` : 'Projects',
      isMulti: true,
      items: listItems(envelope, 'projects').map(entry => ({
        key: asString(entry.rid),
        label: asString(entry.display_name) || asString(entry.name),
        hint: asString(entry.path),
      })),
    }
  }
  if (kind === 'automation') return automateSource($, scope, query)
  const ontology = scope.ontology
  if (ontology === null) return 'No ontology is selected. Run /ontology first.'
  if (kind === 'link-type' || kind === 'interface') return entitySource($, kind, ontology, readBranch(await fdeState($), scope.profile, ontology.rid), scope.profile)
  return typeSource($, kind, ontology, scope.profile)
}

async function applyPick($: EngineInterface, picker: FoundryPicker, keys: readonly string[]): Promise<string> {
  const scope = await currentScope($)
  const chosen = picker.items.filter(item => keys.includes(item.key))
  if (picker.kind === 'profile') {
    const profile = (await listProfiles($)).find(entry => entry.name === chosen[0]?.key)
    if (profile === undefined) return 'No stack selected.'
    const next = await activateProfile($, profile)
    return `Foundry stack: ${next.profile}${next.ontology ? `, ontology ${next.ontology.name}` : ''}.${
      profile.readOnly
        ? ' It is marked read-only (orthanc configure list: read_only true): orthanc_cli runs reads, plans (a mutation with --apply left off) and local commands; no write runs, in any approval mode.'
        : ''
    }`
  }
  if (picker.kind === 'ontology') {
    const pick = chosen[0]
    if (pick === undefined) return 'No ontology selected.'
    await saveScope($, ontologyChanged(scope, { rid: pick.key, name: pick.label }))
    return `Ontology: ${pick.label}. Projects, types, link types, interfaces, automations, functions and object instances were cleared.`
  }
  if (picker.kind === 'namespace') {
    const bound = await fdeState($)
    if (bound !== null) return namespaceLocked(bound)
    const pick = chosen[0]
    if (pick === undefined) return 'No namespace selected.'
    if (pick.key === '') {
      await saveScope($, namespaceChanged(scope, null))
      return 'All namespaces: no namespace in scope.'
    }
    const next = namespaceChanged(scope, { rid: pick.key, name: pick.label, path: pick.hint })
    await saveScope($, next)
    const dropped = next.projects.length !== scope.projects.length || JSON.stringify(next.resources) !== JSON.stringify(scope.resources)
    return `Namespace: ${pick.label}.${dropped ? ' Projects, Compass resources and automations picked before were cleared.' : ''}`
  }
  if (picker.kind === 'project') {
    await saveScope($, { ...scope, projects: chosen.map(item => ({ rid: item.key, name: item.label })) })
    return `Projects: ${chosen.map(item => item.label).join(', ') || 'none'}.`
  }
  if (picker.resourceKind !== undefined) {
    const kind = picker.resourceKind
    const asResource = (item: FoundryPickItem): FoundryResource => ({ rid: item.key, name: item.label, hint: item.hint })
    const existing = scope.resources[kind] ?? []
    const branch = (picker.kind === 'link-type' || picker.kind === 'interface') && scope.ontology
      ? readBranch(await fdeState($), scope.profile, scope.ontology.rid) : null
    const selected = chosen.map(item => {
      const previous = existing.find(entry => entry.rid === item.key)
      const branchRid = previous ? previous.branchRid : branch?.rid
      return { ...asResource(item), ...(branchRid ? { branchRid } : {}) }
    })
    const merged = mergeSelections(existing, selected, picker.items.map(asResource))
    await saveScope($, { ...scope, resources: { ...scope.resources, [kind]: merged } })
    return pickedText(kind, merged)
  }
  const key = picker.kind === 'action-type' ? 'actionTypes' : 'objectTypes'
  await saveScope($, { ...scope, [key]: chosen.map(item => ({ apiName: item.key, displayName: item.label })) })
  return `${picker.title}: ${chosen.map(item => item.label).join(', ') || 'none'}.`
}

const matches = (item: FoundryPickItem, filter: string) => {
  const haystack = `${item.label} ${item.hint} ${item.key}`.toLowerCase()
  return filter.toLowerCase().split(/\s+/).filter(Boolean).every(term => haystack.includes(term))
}

function preselected(scope: FoundryScope, kind: FoundryPickerKind, resourceKind?: FoundryResourceKind): string[] {
  if (kind === 'project') return scope.projects.map(project => project.rid)
  if (kind === 'object-type') return scope.objectTypes.map(type => type.apiName)
  if (kind === 'action-type') return scope.actionTypes.map(type => type.apiName)
  if (resourceKind) return (scope.resources[resourceKind] ?? []).map(entry => entry.rid)
  return []
}

/** Opens the picker pane on `source`, or answers in text where no pane can be placed. */
async function openPicker($: EngineInterface, kind: FoundryPickerKind, source: Source, query: string, chain: FoundryPickerKind[]): Promise<string> {
  const scope = await currentScope($)
  if (source.items.length === 0) return `No ${source.title.toLowerCase()} found. No selection was saved.`
  const picker: FoundryPicker = {
    kind,
    ...(source.resourceKind ? { resourceKind: source.resourceKind } : {}),
    title: source.title,
    isMulti: source.isMulti,
    items: source.items,
    chosen: preselected(scope, kind, source.resourceKind),
    // These listings filter on the argument themselves; the picker starts unfiltered.
    filter: kind === 'resource' || kind === 'automation' ? '' : query,
    chain,
  }
  const filtered = source.items.filter(item => matches(item, picker.filter))
  const only = filtered.length === 1 ? filtered[0] : undefined
  if (query !== '' && only && !source.incomplete) return applyPick($, picker, [...new Set([...picker.chosen, only.key])])
  await $.state.set(PICKER, picker)
  const opened = await $.ui.open({ id: PANE, title: source.title, focus: true, closeOnEscape: true })
  if (!opened.isPlaced) {
    await $.state.set(PICKER, null)
    const lines = filtered.slice(0, 20).map(item => `- ${item.label}  (${item.hint || item.key})`)
    return [`${filtered.length} ${source.title.toLowerCase()}; widen the terminal for the picker, or narrow the command with a filter.`, ...lines].join('\n')
  }
  return `Choose ${source.title.toLowerCase()} in the picker (type to filter, Enter or a click selects, Esc cancels).`
}

async function runPicker($: EngineInterface, kind: FoundryPickerKind, args: string, options: PickerOptions = {}): Promise<string> {
  const scope = await currentScope($)
  const query = args.trim()
  if (kind === 'namespace') {
    const bound = await fdeState($)
    if (bound !== null) return namespaceLocked(bound)
  }
  if (query === 'clear' && kind !== 'profile') {
    if (kind === 'ontology') await saveScope($, ontologyChanged(scope, null))
    if (kind === 'namespace') await saveScope($, namespaceChanged(scope, null))
    if (kind === 'project') await saveScope($, { ...scope, projects: [] })
    if (kind === 'object-type') await saveScope($, { ...scope, objectTypes: [] })
    if (kind === 'action-type') await saveScope($, { ...scope, actionTypes: [] })
    if (options.resourceKind) {
      await saveScope($, { ...scope, resources: { ...scope.resources, [options.resourceKind]: [] } })
    }
    return `Cleared ${options.resourceKind ? RESOURCE_LABELS[options.resourceKind].toLowerCase() : kind} selection.`
  }
  const source = await pickerSource($, kind, scope, query, options.resourceKind)
  if (typeof source === 'string') return source
  return openPicker($, kind, source, query, options.chain ?? [])
}

// ---------- lookups ----------

async function lookupSource($: EngineInterface, entry: CommandEntry, args: string, scope: FoundryScope): Promise<Source | string> {
  if (entry.action.type !== 'lookup') return 'Not a lookup.'
  const { lookup, kind } = entry.action
  const query = args.trim()
  const usage = `Usage: /${entry.name} ${entry.argumentHint ?? ''}`.trim()
  const source = (title: string, rows: FoundryResource[]): Source => ({ title, isMulti: true, items: toItems(rows), resourceKind: kind })
  if (lookup === 'objects') {
    const parsed = objectsQuery(query)
    if (parsed === null) {
      return query
        ? `Free-text object search needs 'ontology object-search --query' in orthanc (bead ${OBJECT_QUERY_BEAD}). ` +
            `For now name the property: /${entry.name} <property>=<text>.`
        : usage
    }
    if (scope.ontology === null || scope.objectTypes.length === 0) return 'Choose an ontology and at least one object type first (/ontology, /object-type).'
    const where = JSON.stringify({ type: 'containsAllTerms', field: parsed.property, value: parsed.text })
    const ontology = scope.ontology
    const envelopes = await Promise.all(
      scope.objectTypes.map(type =>
        runOrthanc($, ['ontology', 'object-search', '--where-json', where, '--select', parsed.property, ontology.rid, type.apiName], scope.profile, 120_000).then(
          envelope => ({ type, envelope }),
        ),
      ),
    )
    const failed = envelopes.find(({ envelope }) => isErrorEnvelope(envelope))
    const rows = envelopes.flatMap(({ type, envelope }) =>
      rowsOf(envelope, ['data']).map(row => {
        const key = asString(row.__rid) || `${type.apiName}:${asString(row.__primaryKey) || String(row[parsed.property] ?? '')}`
        return { rid: key, name: String(row.__title ?? row[parsed.property] ?? key), hint: type.displayName }
      }),
    )
    if (rows.length === 0 && failed) return `object-search failed: ${errorsOf(failed.envelope)}`
    return source(`Object instances matching ${parsed.property}=${parsed.text}`, resourceRows(rows.map(row => ({ rid: row.rid, name: row.name, path: row.hint }))))
  }
  if (lookup === 'language-model') {
    const envelope = await runOrthanc($, ['language-models', 'list'], scope.profile, 60_000)
    if (isErrorEnvelope(envelope)) return `language-models list failed: ${errorsOf(envelope)}`
    return source('Language models', resourceRows(rowsOf(envelope, ['models', 'language_models', 'data']), ['provider', 'type']))
  }
  if (!query) return usage
  if (lookup === 'function') {
    const envelope = await runOrthanc($, ['functions', 'search', query, '--limit', '100'], scope.profile, 60_000)
    if (isErrorEnvelope(envelope)) return `functions search failed: ${errorsOf(envelope)}`
    return source(`Functions matching '${query}'`, resourceRows(rowsOf(envelope, ['results']), ['api_name', 'version', 'type']))
  }
  if (lookup === 'search') {
    // A namespace whose path is not a path (no path, or a RID standing in for one) scopes nothing.
    const prefix = scope.namespace?.path.startsWith('/') ? scope.namespace.path : ''
    const argv = prefix ? ['search', query, '--path-prefix', prefix, '--page-size', '100'] : ['search', query, '--limit', '100']
    const envelope = await runOrthanc($, argv, scope.profile, 60_000)
    if (isErrorEnvelope(envelope)) return `search failed: ${errorsOf(envelope)}`
    return source(`Resources matching '${query}'${scope.namespace ? ` in ${scope.namespace.name}` : ''}`, resourceRows(rowsOf(envelope, ['results'])))
  }
  if (lookup === 'permission') {
    const envelope = await runOrthanc($, ['resource-role', 'list', query], scope.profile, 60_000)
    if (isErrorEnvelope(envelope)) return `resource-role list failed: ${errorsOf(envelope)}`
    const rows = rowsOf(envelope, ['roles']).map(row => ({
      rid: `${query}#${asString(row.principal_id)}:${asString(row.role_name)}`,
      name: `${asString(row.principal_type).toLowerCase()} ${asString(row.principal_id)} → ${asString(row.role_name)}`,
      path: query,
    }))
    return source(`Role grants on ${query}`, resourceRows(rows))
  }
  // media-item: one item, added directly.
  const [setRid, ...rest] = query.split(/\s+/)
  const item = rest.join(' ')
  if (!setRid || !item) return usage
  const envelope = await runOrthanc(
    $,
    /^ri\./i.test(item) ? ['media-sets', 'get', setRid, item] : ['media-sets', 'get-by-path', setRid, item],
    scope.profile,
    60_000,
  )
  if (isErrorEnvelope(envelope)) return `media item lookup failed: ${errorsOf(envelope)}`
  const data = typeof envelope.data === 'object' && envelope.data !== null && !Array.isArray(envelope.data) ? (envelope.data as Record<string, unknown>) : {}
  const rid = asString(data.rid) || asString(data.media_item_rid) || asString(data.mediaItemRid) || (/^ri\./i.test(item) ? item : '')
  if (!rid) return 'The media item response did not include an RID. No selection was saved.'
  const selected = { rid, name: asString(data.path) || item, hint: setRid }
  const next = mergeSelections(scope.resources.mediaItems ?? [], [selected], [selected])
  await saveScope($, { ...scope, resources: { ...scope.resources, mediaItems: next } })
  return `Media items: ${next.map(entry => entry.name).join(', ')}.`
}

async function runLookup($: EngineInterface, entry: CommandEntry, args: string): Promise<string> {
  if (entry.action.type !== 'lookup') return 'Not a lookup.'
  const kind = entry.action.kind
  if (args.trim() === 'clear') return runPicker($, 'resource', 'clear', { resourceKind: kind })
  // Parse-only answers (usage, waits-on-bead) come before the stack check.
  if (entry.action.lookup === 'objects' && objectsQuery(args) === null) return (await lookupSource($, entry, args, emptyScope('unknown', ''))) as string
  const scope = await currentScope($)
  if (scope.profile === 'unknown') return 'No Foundry stack is active. Run /profile first.'
  const source = await lookupSource($, entry, args, scope)
  if (typeof source === 'string') return source
  return openPicker($, 'resource', source, '', [])
}

// ---------- status, onboarding, auth ----------

type Check = { label: string; ok: boolean; detail: string; fix?: string }

async function setupChecks($: EngineInterface): Promise<{ checks: Check[]; scope: FoundryScope }> {
  const checks: Check[] = []
  const version = await runOrthanc($, ['version'], undefined, 15_000)
  const versionText = JSON.stringify(version.data ?? '').replace(/[{}"]/g, '').slice(0, 120)
  checks.push({
    label: 'orthanc',
    ok: !isErrorEnvelope(version),
    detail: isErrorEnvelope(version) ? errorsOf(version) : `${await orthancBin($)} ${versionText}`,
    fix: 'install Orthanc in your terminal, then run /onboard again:\n  curl -fsSL https://github.com/zaycruz/orthanc/releases/latest/download/install.sh | sh\n  orthanc onboarding\n(or set ORTHANC_BIN to an orthanc you already have)',
  })
  const profiles = await listProfiles($)
  checks.push({ label: 'profiles', ok: profiles.length > 0, detail: profiles.map(profile => `${profile.name} (${profile.status || '?'})`).join(', ') || 'none', fix: '/auth <name> to create one.' })
  const scope = await currentScope($)
  const active = profiles.find(profile => profile.name === scope.profile)
  checks.push({ label: 'stack', ok: active !== undefined, detail: active ? `${active.name} · ${active.host}${active.readOnly ? ' · read-only' : ''}` : 'none active', fix: '/profile' })
  if (active) {
    const probe = await runOrthanc($, ['ontology', 'list'], active.name, 60_000)
    checks.push({
      label: 'credentials',
      ok: !isErrorEnvelope(probe),
      detail: isErrorEnvelope(probe) ? errorsOf(probe) : 'ontology list works',
      fix: `/auth ${active.name}`,
    })
  }
  checks.push({ label: 'context', ok: hasFocus(scope), detail: hasFocus(scope) ? 'ontology, namespace or projects selected' : 'nothing selected', fix: '/open' })
  return { checks, scope }
}

const renderChecks = (checks: readonly Check[]) =>
  checks.map(check => `${check.ok ? '✓' : '✗'} ${check.label}: ${check.detail}${check.ok || !check.fix ? '' : `  → ${check.fix}`}`).join('\n')

async function authText($: EngineInterface, args: string): Promise<string> {
  const scope = await currentScope($)
  const target = args.trim() || scope.profile
  const profile = (await listProfiles($)).find(entry => entry.name === target)
  const host = profile?.host || '<https://your-stack.palantirfoundry.com>'
  const shown = profile ? 'auth store' : 'configure profile create'
  // The guard refuses these and says the operator runs them; the operator has to
  // be able to name them, so they are read from the same list the guard reads.
  const refused = (await loadManifest($).catch(() => [] as readonly ManifestCommand[]))
    .filter(entry => isCredentialCommand(entry))
    .map(entry => entry.path)
    .filter(path => path !== shown)
    .sort()
  const lines = [
    `Credentials never pass through Claude. Run one of these in your own terminal:`,
    profile
      ? `  orthanc auth store --profile ${target} --host ${host}    # paste the token on stdin`
      : `  orthanc configure profile create    # new profile '${target}': host and token`,
    ...(refused.length ? [`  Also operator-only, and refused through Claude: ${refused.join(', ')}`] : []),
    `Then run /onboard (or /profile ${target}) here to verify.`,
  ]
  if (profile) {
    const probe = await runOrthanc($, ['ontology', 'list'], target, 60_000)
    lines.unshift(isErrorEnvelope(probe) ? `${target}: credentials do not work (${errorsOf(probe).slice(0, 160)}).` : `${target}: credentials already work.`)
  }
  return lines.join('\n')
}

// ---------- /foundry ----------

async function treeText($: EngineInterface): Promise<string> {
  const scope = await currentScope($)
  const nodes = foundryTree(scope)
  const lines = [`Foundry context · ${scope.profile}${scope.host ? ` (${scope.host})` : ''} · ~${Math.ceil(contextText(scope, await approvalMode($)).length / 4)} tokens`]
  if (nodes.length === 0) lines.push('  nothing selected: /open sets the stack, ontology, namespace and projects')
  nodes.forEach((node, index) => {
    const last = index === nodes.length - 1
    lines.push(`${last ? '└─' : '├─'} ${node.label}${node.detail ? `: ${node.detail}` : ` (${node.count})`}`)
    node.children.slice(0, TREE_ROWS).forEach((child, childIndex) => {
      lines.push(`${last ? '   ' : '│  '}${childIndex === node.children.length - 1 ? '└─' : '├─'} ${child.label}  ${child.detail}`)
    })
    if (node.children.length > TREE_ROWS) lines.push(`${last ? '   ' : '│  '}   … ${node.children.length - TREE_ROWS} more`)
  })
  return lines.join('\n')
}

async function clearFromTree($: EngineInterface, target: ClearTarget): Promise<void> {
  const scope = await currentScope($)
  // FDE mode holds the namespace: the pane's clear button clears nothing of it.
  if (target.type === 'namespace' && (await fdeState($)) !== null) return
  await saveScope($, applyClear(scope, target))
}

// ---------- registration ----------

async function runEntry($: EngineInterface, entry: CommandEntry, args: string, origin: CommandOrigin | undefined): Promise<string> {
  const action = entry.action
  switch (action.type) {
    case 'picker': {
      const resourceKind = PICKER_RESOURCES[action.kind]
      return runPicker($, action.kind, args, resourceKind === undefined ? {} : { resourceKind })
    }
    case 'resource':
      return runPicker($, 'resource', args, { resourceKind: action.kind })
    case 'blocked':
      return blockedText(action.what, action.bead)
    case 'lookup':
      return runLookup($, entry, args)
    case 'open': {
      const scope = await currentScope($)
      if (scope.profile === 'unknown') return runPicker($, 'profile', '', { chain: ['ontology', 'namespace', 'project'] })
      return runPicker($, 'ontology', '', { chain: ['namespace', 'project'] })
    }
    case 'onboard': {
      const { checks } = await setupChecks($)
      const failing = checks.filter(check => !check.ok)
      return `${renderChecks(checks)}\n${failing.length === 0 ? 'Setup is complete.' : `Next: ${failing[0]?.fix ?? ''}`}`
    }
    case 'auth':
      return authText($, args)
    case 'mcp-status': {
      const { checks } = await setupChecks($)
      const manifest = await loadManifest($).catch(() => [])
      return [
        renderChecks(checks),
        `orthanc commands: ${manifest.length} in the agent manifest${manifestCache.version ? ` of orthanc ${manifestCache.version}` : ''}`,
        orthancTieWarning ?? `plugin ${PLUGIN_VERSION}: orthanc ${MIN_ORTHANC} to ${ORTHANC_CHECKED} (guard last checked against ${ORTHANC_CHECKED})`,
        `tools: mcp__foundry__orthanc_help, mcp__foundry__orthanc_cli`,
        refusedCommands.length > 0 ? `commands Claude Code refused: ${refusedCommands.join(', ')}` : 'all foundry slash commands registered',
      ].join('\n')
    }
    case 'scope': {
      const wanted = args.trim()
      const scope = await currentScope($)
      if (wanted === 'clear') {
        const bound = await fdeState($)
        // FDE mode holds the namespace of the stack it is bound to; another stack clears as it likes.
        const namespace = bound !== null && bound.profile === scope.profile ? bound.namespace : null
        await saveScope($, { ...emptyScope(scope.profile, scope.host), namespace })
        return namespace === null
          ? 'Foundry context cleared.'
          : `Foundry context cleared; the namespace ${namespace.name} stays: FDE mode holds it until /fde end.`
      }
      if (wanted === 'ontology') return runPicker($, 'ontology', '')
      const branch = (await $.state.get(BRANCH)).value ?? null
      return [await treeText($), `Working branch: ${branch ?? 'none'} · approval: ${await approvalMode($)}`, '/foundry opens the interactive view.'].join('\n')
    }
    case 'approval': {
      const wanted = args.trim()
      if (wanted === '') return `Foundry approval mode: ${await approvalMode($)}. Modes: ${APPROVAL_MODES.join(', ')}. /approval rules shows the guard's operator rules.`
      if (wanted === 'rules') {
        const rules = await operatorRules($)
        return rules.length === 0
          ? 'No operator rules. Write them in ~/.claude/foundry/rules.md (yours) or .claude/foundry-rules.md (this project, stricter only), one per line; the auto-mode guard follows them. The branch rule always applies first.'
          : rules.map(rule => `${rule.path}${rule.isProject ? ' (project: may only make the guard stricter)' : ''}:\n${rule.text}`).join('\n\n')
      }
      const mode = parseApprovalMode(wanted)
      if (mode === null) return `Unknown mode '${wanted}'. Modes: ${APPROVAL_MODES.join(', ')}.`
      // yolo is where destructive writes and promotions run with no ask, and the
      // mode persists: only the person's own typing turns it on. An SDK turn, a
      // peer or a relay can still pick a stricter mode.
      if (mode === 'yolo' && !isPerson(origin)) {
        return `Only you can turn on yolo: type /approval yolo yourself. This one came from ${
          origin?.kind || 'an unknown source'
        }, so the approval mode stays ${await approvalMode($)}.`
      }
      await $.store.set('approvalMode', mode)
      return `Foundry approval mode: ${mode}.`
    }
    case 'trace':
      return traceText($)
    case 'fde':
      return fdeCommand($, args, origin)
    case 'foundry': {
      const opened = await $.ui.open({ id: CONTEXT_PANE, title: 'Foundry context', focus: true, closeOnEscape: true })
      return opened.isPlaced ? 'Foundry context is open (Esc closes it).' : await treeText($)
    }
  }
}

// A run of a stored schedule or import builds the branch stored in it: read it
// first. Null when no read answered (the ladder then asks); undefined when the
// call is not such a run.
async function storedBranches($: EngineInterface, tool: string, input: Record<string, unknown>, manifest: readonly ManifestCommand[]): Promise<string[] | null | undefined> {
  if (tool !== ORTHANC_CLI) return undefined
  const resolved = resolveOrthancCommand(normalizeCommand(asString(input.command)), Array.isArray(input.args) ? input.args.map(String) : [], manifest)
  if (!STORED_BRANCH_RUNS.has(resolved.path)) return undefined
  const profile = profileArg(await currentScope($))
  let answered = false
  const found: string[] = []
  for (const argv of storedBranchReads(resolved.path, resolved.args)) {
    const envelope = await runOrthanc($, argv, profile, 60_000).catch(() => null)
    if (envelope === null || isErrorEnvelope(envelope)) continue
    answered = true
    found.push(...branchesIn(envelope.data))
  }
  return answered ? found : null
}

// The guard, then the tools this mod serves: compass check → rules files →
// git push → ladder → loop guard (off in yolo) → serve. `note` records the gate's outcome for tracing.
async function guardedCall($: EngineInterface, e: Args<'tool.call'>, next: Next<'tool.call'>, note: GateNote): Promise<EventResult<'tool.call'>> {
  const tool = String(e.tool)
  const { tool: _tool, tool_use_id: _id, agentId: _agent, requestMeta: _meta, consent: _consent, ...raw } =
    e as unknown as Record<string, unknown>
  let input: Record<string, unknown> = raw
  // One predicate with the gate: a call the trace called Foundry while the guard did
  // not would run with no ladder and no branch rule.
  note.foundry = touchesFoundryTool(tool, input)
  note.outcome = 'block'
  const rootReason = compassRootReason(tool, input)
  if (rootReason) return { deny: rootReason }
  const rulesReason = rulesWriteReason(tool, input, await sessionCwd($), await homeDir($))
  if (rulesReason) return { deny: rulesReason }
  // orthanc keeps the read_only mark in profile-settings.json: an agent that
  // rewrites it clears a mark past both this gate and orthanc's own.
  const profileStoreReason = profileStoreWriteReason(tool, input, await sessionCwd($), await homeDir($), await xdgConfigHome($))
  if (profileStoreReason) return { deny: profileStoreReason }
  if (tool === 'Bash' && typeof input.command === 'string') {
    if (gitPushNamesFoundry(input.command)) return { deny: FOUNDRY_GIT_PUSH_REASON }
    const directories = gitPushDirectories(input.command)
    const home = (await $.env.get('HOME'))?.trim() ?? ''
    for (const pushed of directories ?? []) {
      const directory = pushed.replace(/^~(?=\/|$)/, home)
      // Read the remotes in-process only; they can carry a token and are never shown.
      // A directory that is not a repository cannot push; a check that cannot run denies.
      const remotes = await $.process
        .run(['git', ...(directory ? ['-C', directory] : []), 'remote', '-v'], { timeoutMs: 10_000 })
        .catch(() => null)
      if (remotes === null) return { deny: `foundry: could not check whether ${pushed || 'this directory'} is a Foundry repository, so the push was not run.` }
      if (remotes.stdout.includes('ri.stemma.')) return { deny: FOUNDRY_GIT_PUSH_REASON }
    }
  }

  const snapshot = tool === ORTHANC_CLI || tool === 'Bash' ? await manifestSnapshot($).catch(() => null) : null
  const manifest = snapshot?.loaded.commands ?? []
  // orthanc_cli never judges a call by another binary's list: a deleted
  // binary, or a changed one whose manifest could not be read, runs nothing.
  if (tool === ORTHANC_CLI && snapshot !== null && snapshot.loaded.identity.key !== snapshot.current.key) {
    note.foundry = true
    note.outcome = 'block'
    note.reason = 'orthanc-binary-changed'
    const failed = binaryChangedFailure(snapshot.loaded, snapshot.current, normalizeCommand(asString(input.command)), 'before')
    note.envelope = failed
    note.notRun = true
    return { result: serialize(failed), context: ['orthanc_cli refused the call before it ran; read the error.'] }
  }
  const fde = tool === ORTHANC_CLI ? await fdeState($) : null
  let fdeRan: string | null = null
  if (fde !== null) {
    const gated = await fdeGate($, fde, input, manifest)
    if ('deny' in gated) return gated
    input = gated.input
    fdeRan = gated.ran
  }
  // A call over the cap, or one that fills the operator's credential store, is
  // refused here, before the ladder can ask the operator to approve a call that
  // cannot run. executeCli checks again.
  // It sits after the FDE gate on purpose: that gate can rewrite argv, and the
  // timer has to cover the call that would really run.
  if (tool === ORTHANC_CLI) {
    const resolved = resolveOrthancCommand(normalizeCommand(asString(input.command)), Array.isArray(input.args) ? input.args.map(String) : [], manifest)
    const command = manifest.find(entry => entry.path === resolved.path)
    if (command && isCredentialCommand(command)) {
      note.foundry = true
      note.command = command.path
      note.manifestKind = command.kind
      note.outcome = 'block'
      note.reason = 'credential-command-denied'
      const failed = credentialFailure(command)
      note.envelope = failed
      note.notRun = true
      return { result: serialize(failed), context: ['orthanc_cli refused the call before it ran; the credential is the operator’s to type.'] }
    }
    const wait = command ? cliWait(command, resolved.args) : null
    if (command && wait?.overCap) {
      note.foundry = true
      note.command = command.path
      note.manifestKind = command.kind
      note.outcome = 'block'
      note.reason = 'timeout-over-cap'
      const failed = overCapFailure(command, wait)
      note.envelope = failed
      note.notRun = true
      return { result: serialize(failed), context: ['orthanc_cli refused the call before it ran; read the error for a way that fits.'] }
    }
  }
  // A stack the operator marked read-only (`orthanc configure profile set <name>
  // --read-only`, v0.7.8) runs no write. The mark is read here, before the ladder
  // and before orthanc starts, so the refusal names the call and asks no one; a
  // mark that cannot be read asks instead, and the clear of the mark is the
  // operator's. What runs is what orthanc's own gate runs: reads, plans (the same
  // mutation with --apply left off) and local commands.
  if (tool === ORTHANC_CLI && manifest.length > 0) {
    const resolved = resolveOrthancCommand(normalizeCommand(asString(input.command)), Array.isArray(input.args) ? input.args.map(String) : [], manifest)
    // The clear of the mark is a local command, so wouldWriteOnStack is false for
    // it; the gate still has to see it, or a manifest without the shipped
    // operator_approval mark would clear the operator's mark unasked.
    if (resolved.path !== '' && (wouldWriteOnStack(resolved.path, resolved.args, manifest) || clearsReadOnlyMark(resolved.path, resolved.args))) {
      const gate = readOnlyStackGate(await stackMark($), resolved.path, resolved.args, manifest)
      if (gate !== null) {
        note.foundry = true
        note.command = resolved.path
        note.outcome = gate.outcome
        note.reason = gate.reason
        if (gate.outcome === 'block') return { deny: gate.reason }
        if (!(await askOperator($, gate.reason))) return { deny: `Operator declined or no one could be asked: ${gate.reason}` }
      }
    }
  }
  let failed = false
  const branch = (await $.state.get(BRANCH)).value ?? null
  const classification = classifyCall(tool, input, manifest, branch, await storedBranches($, tool, input, manifest))
  note.outcome = undefined
  // Read once. A call outside the ladder needs it only for the loop guard: a store that cannot answer leaves the guard on.
  const mode = classification ? await approvalMode($) : await approvalMode($).catch(() => DEFAULT_APPROVAL_MODE)
  note.approvalMode = mode
  note.fdeActive = fde !== null
  if (manifest.length > 0 && (tool === 'Bash' || tool === ORTHANC_CLI)) {
    note.knownPaths = new Set(manifest.map(entry => entry.path))
  }
  if (classification) {
    note.foundry = true
    note.command = classification.command ?? undefined
    // A call that already carries a refusal needs no second opinion: the ladder blocks
    // on `error` before it looks at the model, so the call would only cost a round trip.
    const verdict =
      mode === 'auto' && classification.kind === 'mutation' && !classification.error
        ? await guardVerdict($, tool, input, classification, typeof e.agentId === 'string' ? e.agentId : 'main').catch(() => null)
        : undefined
    const decision = ladderDecision(mode, classification, verdict)
    $.ui.log(`foundry: ${tool} ${classification.command ?? ''} → ${decision.outcome}: ${decision.reason}`, { to: 'debug' })
    note.outcome = decision.outcome
    note.reason = decision.reason
    if (decision.outcome === 'block') return { deny: decision.reason }
    if (decision.outcome === 'ask' && !(await askOperator($, decision.reason))) {
      return { deny: `Operator declined or no one could be asked: ${decision.reason}` }
    }
  }

  // The loop guard is off in yolo.
  let loopId: string | null = null
  if (mode !== 'yolo') {
    const poll = await isPollCall(tool, input, manifest)
    const looped = loopStep(loop, tool, input, poll)
    loop = looped.next
    loopId = loopIdentity(tool, input)
    if (looped.reason) {
      if (looped.kind === 'cap') guardStats.loop.blockedCap += 1
      else guardStats.loop.blockedStuck += 1
      note.outcome = 'block'
      note.reason = looped.kind === 'cap' ? 'loop-guard-cap' : 'loop-guard-stuck'
      return { deny: looped.reason }
    }
    // A third identical call used to be refused whatever came back; it runs now only because the result moved or the call is a poll.
    if (looped.next.streak > 2) {
      guardStats.loop.repeatsAllowed += 1
      if (poll) guardStats.loop.pollRepeatsAllowed += 1
    }
  }

  // The wait budget above belongs to orthanc_cli. Bash holds a timer of its own
  // over whatever Orthanc it runs, and the host moves a command that passes it
  // to the background, where nobody reads its answer: give the call the time its
  // own flags ask for (every Orthanc call in the line, one after another), and
  // where no Bash timeout holds that long, refuse while the answer can still
  // name the tool that fits (claude-foundry #19).
  let call: Args<'tool.call'> = e
  let raisedTo: number | null = null
  if (tool === 'Bash' && typeof input.command === 'string' && input.run_in_background !== true) {
    const timer = shellTimer(input.timeout, await $.env.get('BASH_DEFAULT_TIMEOUT_MS'), await $.env.get('BASH_MAX_TIMEOUT_MS'))
    const waits = shellOrthancCalls(input.command, manifest).map(entry => ({ wait: cliWait(entry.command, entry.args), times: entry.times, join: entry.join }))
    const cover = coverShellWaits(waits, timer)
    if (cover.kind === 'over') {
      note.foundry = true
      note.outcome = 'block'
      note.reason = 'bash-wait-over-timer'
      note.command = cover.total.longest.path
      return { deny: shellWaitDenial(cover.total, cover.timer) }
    }
    if (cover.kind === 'raise') {
      note.foundry = true
      note.outcome = 'allow'
      note.reason = 'bash-wait-raised'
      note.command = cover.total.longest.path
      raisedTo = cover.timeoutMs
      call = { ...e, timeout: cover.timeoutMs }
    }
  }
  const ran =
    tool === ORTHANC_CLI || tool === ORTHANC_HELP
      ? await serveTool($, tool, input, snapshot?.loaded).then(served => {
          failed = served.failed
          if (served.commandPath) note.command = served.commandPath
          if (served.manifestKind) note.manifestKind = served.manifestKind
          if (served.hasApplyFlag !== undefined) note.hasApplyFlag = served.hasApplyFlag
          if (served.envelope) note.envelope = served.envelope
          if (served.spilled) note.spilled = served.spilled
          if (served.notRun) note.notRun = served.notRun
          return served.out
        })
      : await next(call)
  // A timeout the model did not ask for is said, not slipped in quietly: the
  // result it reads carries the number the plugin handed the host.
  const out =
    raisedTo === null
      ? ran
      : { ...ran, context: [...(Array.isArray(ran.context) ? ran.context : []), `foundry: this Bash call ran with a ${raisedTo / 1000} s timeout, the wait its Orthanc calls ask for.`] }
  // A bound mutation that ran goes into the session's record, which the handoff reports.
  if (fdeRan !== null && !failed) {
    const command = fdeRan
    let latest: FdeSession | null = null
    await update($, fdeAtom, current => (latest = current === null ? null : recordWrite(current, command, new Date())))
    if (latest !== null) await $.store.set('fdeOpen', latest)
  }
  if (classification?.kind === 'branch-creation' && classification.command === 'global-branch create') {
    const text = typeof ran.result === 'string' ? ran.result : ''
    const rid = /ri\.branch\.[^"\s,}]+/.exec(text)?.[0]
    if (text !== '' && !text.includes('"errors": [\n')) await $.state.set(BRANCH, rid ?? classification.proposedName ?? null)
  }
  if (loopId !== null) loop = loopRecord(loop, loopId, resultDigest(out))
  return out
}

// Whether a call is a poll: an Orthanc read-only status, wait or log command, alone or as every Orthanc call in a Bash line.
async function isPollCall(tool: string, input: Record<string, unknown>, manifest: readonly ManifestCommand[]): Promise<boolean> {
  if (tool === ORTHANC_CLI) {
    const resolved = resolveOrthancCommand(normalizeCommand(asString(input.command)), Array.isArray(input.args) ? input.args.map(String) : [], manifest)
    return isPollCommand(manifest.find(entry => entry.path === resolved.path))
  }
  if (tool === 'Bash' && typeof input.command === 'string') {
    const calls = shellOrthancCalls(input.command, manifest)
    return calls.length > 0 && calls.every(call => isPollCommand(call.command))
  }
  return false
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    rulesSnapshot = undefined
    await operatorRules($)
    await $.tool.register({
      name: 'orthanc_help',
      isDeferred: false,
      description:
        'Discover the Orthanc CLI command surface (orthanc agent-manifest). Use before orthanc_cli. Orthanc is the ' +
        'preferred path for Foundry reads, diagnostics, plan-first mutations and dependency work.',
      inputSchema: {
        type: 'object',
        properties: {
          group: { type: 'string', description: "Command group to list, e.g. 'ontology', 'dataset', 'repository'." },
          command: { type: 'string', description: "Full command path to inspect, e.g. 'dataset branches list'." },
          query: { type: 'string', description: 'Keyword search across command paths.' },
        },
      },
    })
    await $.tool.register({
      name: 'orthanc_cli',
      isDeferred: false,
      description:
        'Run an Orthanc command in agent mode (orthanc --agent --non-interactive) against the active Foundry stack. ' +
        '`command` is the manifest path from orthanc_help; `args` are positionals then flags. Returns the ' +
        'foundry-agent-v1 envelope. Mutations pass the Foundry approval ladder and may wait for the operator.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: "Full command path, e.g. 'ontology object-search'." },
          args: { type: 'array', items: { type: 'string' }, description: 'Positionals first, then exact flags.' },
        },
        required: ['command'],
      },
    })
    refusedCommands.length = 0
    for (const entry of COMMAND_TABLE) {
      try {
        await $.command.register({ name: entry.name, description: entry.description, ...(entry.argumentHint ? { argumentHint: entry.argumentHint } : {}) })
      } catch {
        refusedCommands.push(`/${entry.name}`)
      }
    }
    if (refusedCommands.length > 0) $.ui.log(`foundry: commands refused: ${refusedCommands.join(', ')}`, { to: 'debug' })
    await startupScope($).catch(error => $.ui.log(`foundry: no stack selected (${String(error)})`, { to: 'debug' }))
    turnTraces.clear()
    subagentPrompts.clear()
    foundryAgents.clear()
    lastExport = null
    mainTurnAnswered = undefined
    sessionStats = { exported: 0, failed: 0, toolCalls: 0, orthancCalls: 0, orthancFailures: 0, scoresSent: 0, scoresFailed: 0 }
    guardStats = emptyGuardStats()
    activeHostPattern = null
    const startScope = await currentScope($).catch(() => null)
    if (startScope?.host) updateActiveHost(startScope.host)
    await loadTracing($, startScope ? (profileArg(startScope) ?? null) : null).catch(() => {
      tracing = null
      tracingNote = 'off: tracing setup failed'
    })
    // Wait a little for the manifest and version read, so the orthanc version
    // warning (orthanc-tie.ts) is among the session's first lines. A slow
    // orthanc does not hold the session: the read goes on in the background.
    const read = loadManifest($).then(
      () => undefined,
      () => undefined,
    )
    let waited = () => {}
    const timer = $.clock.after(STARTUP_MANIFEST_WAIT_MS, () => waited())
    try {
      await Promise.race([read, new Promise<void>(resolve => (waited = resolve))])
    } finally {
      timer.cancel()
    }
    const earlier = (await fdeState($)) === null ? await fdeFromEarlier($).catch(() => null) : null
    if (earlier) $.ui.toast(`FDE branch ${earlier.branchName} (${goalLabel(earlier.goal)}) is still open from an earlier session: /fde resume or /fde end`)
    return started
  })

  // Subagents do not get the session's prompt sections: hand the Foundry block
  // to the mod's own agents as context when they start.
  on('classic.SubagentStart', async ($, e, next) => {
    const started = await next(e)
    if (!e.agent_type.startsWith('foundry:')) return started
    foundryAgents.add(e.agent_id)
    while (foundryAgents.size > MAX_REMEMBERED_AGENTS) foundryAgents.delete(foundryAgents.values().next().value!)
    const text = contextText(await currentScope($), await approvalMode($))
    const fde = await fdeState($)
    return { ...started, additionalContext: [...(started.additionalContext ?? []), text, ...(fde ? [fdeContext(fde)] : [])] }
  }).catch(($, e, next) => next(e))

  // The task a foundry: subagent is spawned with: under full I/O, its first
  // turn's prompt even when that turn's start reaches no hook. Observe only.
  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    try {
      if (tracing !== null && tracing.fullIo && typeof spawned.agentId === 'string' && e.subagentType.startsWith('foundry:')) {
        const agentId = spawned.agentId
        foundryAgents.add(agentId)
        while (foundryAgents.size > MAX_REMEMBERED_AGENTS) foundryAgents.delete(foundryAgents.values().next().value!)
        rememberPrompt(agentId, e.prompt, await fullIoGate($))
      }
    } catch {
      // Tracing never changes a spawn.
    }
    return spawned
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const text = contextText(await currentScope($), await approvalMode($))
    const fde = await fdeState($)
    return {
      sections: [
        ...composed.sections,
        { id: 'foundry:context', text, scope: 'session' },
        ...(fde ? [{ id: 'foundry:fde', text: fdeContext(fde), scope: 'session' as const }] : []),
      ],
    }
  })

  on('tool.call', async ($, e, next) => {
    const note: GateNote = { foundry: false }
    const startMs = Date.now()
    const ran = await guardedCall($, e, next, note)
    const fullIoNow = await fullIoGate($)
      .then(gate => gate.allowed)
      .catch(() => false)
    try {
      const { tool: _tool, tool_use_id: toolUseId, agentId, requestMeta: _meta, consent: _consent, ...input } = e as unknown as Record<string, unknown>
      recordTool(
        typeof agentId === 'string' ? agentId : 'main',
        String(e.tool),
        typeof toolUseId === 'string' ? toolUseId : undefined,
        input,
        ran,
        note,
        startMs,
        Date.now(),
        fullIoNow,
      )
    } catch {
      // Tracing never changes what the call did.
    }
    return ran
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'foundry: the Foundry guard failed; the call was not run.' }))

  on('turn.start', async ($, e, next) => {
    if (tracing !== null) await noteTurnStart($, e.agentId ?? 'main', e.text, Date.now(), e.turnId).catch(() => undefined)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    if (tracing !== null) {
      const end = { answer: e.answer, usage: completed.usage ?? e.usage, reason: e.reason, endMs: Date.now(), turnId: e.turnId, durationMs: e.durationMs }
      void exportTurn($, e.agentId ?? 'main', end).catch(() => undefined)
    }
    return completed
  })

  for (const entry of COMMAND_TABLE) {
    on('command.run', { command: entry.name }, async ($, e) => ({ text: await runEntry($, entry, e.args, e.origin) })).catch(
      ($, e, next) => ({ text: `/${e.command} failed: ${next.error instanceof Error ? next.error.message : String(next.error)}` }),
    )
  }

  // The picker every list command opens.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (e.surface === 'mobile') return next(e)
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const picker = await read($, pickerAtom)
    if (picker === null) return <Text dimColor>Nothing to choose.</Text>
    const shown = picker.items.filter(item => matches(item, picker.filter))
    const finish = async (keys: readonly string[]) => {
      const text = await applyPick($, picker, keys)
      await $.state.set(PICKER, null)
      await $.ui.close({ id: PANE })
      $.ui.toast(text)
      const [following, ...rest] = picker.chain
      if (following) $.ui.toast(await runPicker($, following, '', { chain: rest }))
    }
    const press = (item: FoundryPickItem) => () =>
      picker.isMulti
        ? update($, pickerAtom, current =>
            current
              ? {
                  ...current,
                  chosen: current.chosen.includes(item.key)
                    ? current.chosen.filter(key => key !== item.key)
                    : [...current.chosen, item.key],
                }
              : null,
          )
        : finish([item.key])
    return (
      <Box flexDirection="column">
        <Input
          key="filter"
          label="Filter "
          value={picker.filter}
          autoFocus
          submitLabel={picker.isMulti ? 'done' : 'pick first'}
          onInput={value => void update($, pickerAtom, current => (current ? { ...current, filter: value } : null))}
          onSubmit={() => {
            const first = shown[0]
            if (picker.isMulti) void finish(picker.chosen)
            else if (first) void finish([first.key])
          }}
        />
        <Text dimColor>
          {shown.length} of {picker.items.length}
          {picker.isMulti ? ` · ${picker.chosen.length} chosen` : ''}
          {picker.chain.length > 0 ? ` · then ${picker.chain.join(', ')}` : ''}
        </Text>
        {shown.slice(0, VISIBLE_ROWS).map(item => (
          <Button key={`item-${item.key}`} plain onPress={press(item)}>
            {picker.isMulti ? (picker.chosen.includes(item.key) ? '[x] ' : '[ ] ') : ''}
            {item.label} <Text dimColor>{item.hint}</Text>
          </Button>
        ))}
        {picker.isMulti && (
          <Button key="done" variant="primary" label="Done" onPress={() => void finish(picker.chosen)} />
        )}
      </Box>
    )
  })

  // FDE mode band: the goal and branch stay in view while the session is bound,
  // above whatever the other plugins draw there.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const beneath = await next(e)
    const fde = await read($, fdeAtom)
    if (fde === null || e.props.hasSurvey) return beneath
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {beneath}
        <Box>
          <Text color="yellow" bold>
            FDE
          </Text>
          <Text dimColor>{` ${goalLabel(fde.goal)} · ${fde.branchName}${fde.namespace ? ` · ${fde.namespace.name}` : ''} · ${fde.applied.length} writes · /fde end hands off`}</Text>
        </Box>
      </Box>
    )
  })

  // /foundry: the Foundry resources in context, as /context shows the window.
  on('ui.render', { component: 'Pane', requestId: CONTEXT_PANE }, async ($, e, next) => {
    if (e.surface === 'mobile') return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const scope = normalizeScope(await read($, scopeAtom), 'unknown', '')
    const mode = await approvalMode($)
    const branch = (await $.state.get(BRANCH)).value ?? null
    const nodes = foundryTree(scope)
    const tokens = Math.ceil(contextText(scope, mode).length / 4)
    const widest = Math.max(1, ...nodes.map(node => node.count))
    const clear = (target: ClearTarget) => () => void clearFromTree($, target)
    return (
      <Box flexDirection="column">
        <Text bold>
          {scope.profile}
          <Text dimColor>{scope.host ? `  ${scope.host}` : ''}</Text>
        </Text>
        <Text dimColor>
          ~{tokens} tokens in the system prompt · approval {mode} · branch {branch ?? 'none'}
        </Text>
        {nodes.length === 0 && <Text dimColor>Nothing selected. /open sets the stack, ontology, namespace and projects.</Text>}
        {nodes.map(node => (
          <Box key={node.id} flexDirection="column" marginTop={1}>
            <Box flexDirection="row" justifyContent="space-between">
              <Text>
                <Text color="cyan">{'█'.repeat(Math.max(1, Math.round((node.count / widest) * 12)))}</Text>
                {' '}
                <Text bold>{node.label}</Text>
                <Text dimColor>{node.detail ? `  ${node.detail}` : `  ${node.count}`}</Text>
                <Text dimColor>{`  ${node.command}`}</Text>
              </Text>
              {node.clear && <Button key={`clear-${node.id}`} plain label="clear" onPress={clear(node.clear)} />}
            </Box>
            {node.children.slice(0, TREE_ROWS).map((child, index) => (
              <Box key={child.id} flexDirection="row" justifyContent="space-between">
                <Text>
                  <Text dimColor>{index === Math.min(node.children.length, TREE_ROWS) - 1 ? '  └─ ' : '  ├─ '}</Text>
                  {child.label}
                  <Text dimColor>{`  ${child.detail}`}</Text>
                </Text>
                {child.clear && <Button key={`x-${child.id}`} plain label="×" onPress={clear(child.clear)} />}
              </Box>
            ))}
            {node.children.length > TREE_ROWS && <Text dimColor>{`     … ${node.children.length - TREE_ROWS} more (${node.command})`}</Text>}
          </Box>
        ))}
        <Box marginTop={1}>
          <Button key="close" label="Close" onPress={() => void $.ui.close({ id: CONTEXT_PANE })} />
        </Box>
      </Box>
    )
  })
}
