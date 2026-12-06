// The high-scale streams write obeys the same branch rule as its siblings.
//
// Orthanc main (nightly build of #230, after the v0.7.19 pin) adds seven
// commands the pin's manifest lacks: `streams stream publish-binary`
// (mutation), and six reads (`streams stream end-offsets`, `streams stream
// records`, `checkpoints get`, `checkpoints get-batch`, `checkpoints search`,
// `observability executions`). The mutation publishes records to a stream like
// `streams stream publish` and `streams stream publish-batch`, which both need
// a work branch; measured on the guard as it shipped, a branchless
// `streams stream publish-binary` ran in allow-edits, auto and yolo with no
// branch and no ask, while its siblings were refused.
//
// Ways this can fail, written before the code:
//  HS1 A branchless `streams stream publish-binary` runs in some mode — the
//      bug. It must be refused in all four, like its siblings.
//  HS2 On it, `--branch main`, `master`, `HEAD` or `refs/heads/main` runs in
//      yolo with no ask. A write naming main asks in every mode, yolo included,
//      and runs only when approved (Y4).
//  HS3 With a work branch it is still refused, or the rule passes while the
//      call is not marked branch-scoped (so a branchless retry is not caught
//      elsewhere either).
//  HS4 Two --branch values on it are allowed through.
//  HS5 Bash runs the write past the guard, however plainly it is spelled.
//  HS6 One of the six new reads reaches the ladder, or its plain Bash read is
//      stopped: the reads must stay reads.
//
// Synthetic RIDs only; kinds and flags as the nightly manifest declares them.
import { expect, test } from 'claude-code/testing'

import { classifyCall, ladderDecision, type ManifestCommand } from './policy'

const CLI = 'mcp__foundry__orthanc_cli'
const MODES = ['ask-always', 'allow-edits', 'auto', 'yolo'] as const
const approve = { action: 'approve', reason: 'ok' } as const
const STREAM = 'ri.stream.main.stream.0f6c2a1e-1b2c-4d5e-8f90-a1b2c3d4e5f6'

const MANIFEST: ManifestCommand[] = [
  { path: 'streams stream publish', kind: 'mutation' },
  { path: 'streams stream publish-batch', kind: 'mutation' },
  { path: 'streams stream publish-binary', kind: 'mutation' },
  { path: 'streams stream end-offsets', kind: 'read-only' },
  { path: 'streams stream records', kind: 'read-only' },
  { path: 'checkpoints get', kind: 'read-only' },
  { path: 'checkpoints get-batch', kind: 'read-only' },
  { path: 'checkpoints search', kind: 'read-only' },
  { path: 'observability executions', kind: 'read-only' },
]

const blockedEverywhere = (classification: ReturnType<typeof classifyCall>) =>
  MODES.every(mode => ladderDecision(mode, classification!, approve).outcome === 'block')

test('HS1 HS2 HS4: a branchless or two-branch publish-binary is refused in every mode; naming main asks in every mode', async () => {
  const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
  expect(blockedEverywhere(cli('streams stream publish-binary', [STREAM]))).toBe(true)
  for (const branch of ['main', 'master', 'HEAD', 'refs/heads/main']) {
    const named = cli('streams stream publish-binary', [STREAM, '--branch', branch])
    for (const mode of MODES) {
      expect({ branch, mode, outcome: ladderDecision(mode, named!, approve).outcome }).toEqual({ branch, mode, outcome: 'ask' })
    }
  }
  expect(blockedEverywhere(cli('streams stream publish-binary', [STREAM, '--branch', 'agent-a', '-b', 'agent-b']))).toBe(true)
})

test('HS3: with a work branch the rule passes and the call is branch-scoped', async () => {
  const work = classifyCall(CLI, { command: 'streams stream publish-binary', args: [STREAM, '--branch', 'agent-fix-1'] }, MANIFEST, null)
  expect(work?.error).toBe(undefined)
  expect(work?.isBranchScoped).toBe(true)
  expect(ladderDecision('allow-edits', work!, approve).outcome).toBe('run')
})

test('HS5: Bash refuses the write, as it refuses its siblings', async () => {
  const bash = (command: string) => classifyCall('Bash', { command }, MANIFEST, 'agent/x')
  expect(blockedEverywhere(bash(`orthanc streams stream publish-binary ${STREAM} --branch agent-fix-1`))).toBe(true)
  expect(blockedEverywhere(bash('orthanc streams stream publish ri.s --branch agent-fix-1'))).toBe(true)
})

test('HS6: the six new reads never reach the ladder, and their Bash reads pass', async () => {
  const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
  const bash = (command: string) => classifyCall('Bash', { command }, MANIFEST, 'agent/x')
  for (const path of [
    'streams stream end-offsets',
    'streams stream records',
    'checkpoints get',
    'checkpoints get-batch',
    'checkpoints search',
    'observability executions',
  ]) {
    expect({ path, reachesLadder: cli(path, []) }).toEqual({ path, reachesLadder: null })
    expect({ path, bashRefused: bash(`orthanc ${path} ri.x`) !== null }).toEqual({ path, bashRefused: false })
  }
})
