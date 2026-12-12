// Compute function writes obey the work-branch rule like their siblings.
//
// Orthanc v0.7.18 added `compute functions import` and v0.7.20 added
// `compute functions refresh`. Both take an optional --branch whose default is
// master (`Branch of the compute module`), so a branchless --apply imports or
// refreshes functions on the default branch. Measured on the guard as it
// shipped, a branchless `compute functions import --apply` ran in allow-edits,
// auto and yolo with no branch and no ask, while `dataset create-from-csv` —
// the same shape, an optional --branch that lands on master when left out —
// was refused.
//
// Ways this can fail, written before the code:
//  CF1 A branchless `compute functions import` or `refresh` runs in some mode,
//      with or without --apply — the bug. It must be refused in all four, like
//      `dataset create-from-csv` (a call that names no branch is an incomplete
//      call, not a write with a default).
//  CF2 On either, `--branch main`, `master`, `HEAD` or `refs/heads/master`
//      runs in yolo with no ask. A write naming main asks in every mode, yolo
//      included, and runs only when approved.
//  CF3 With a work branch either is refused, or the rule passes while the call
//      is not marked branch-scoped.
//  CF4 Two --branch values on either are allowed through.
//  CF5 Bash runs either write past the guard, however plainly it is spelled.
//  CF6 `compute functions delete` leaves the branch rule (it names no branch
//      and the destructive ladder owns it), and the new read
//      `repository upgrade-status` never reaches the ladder while its plain
//      Bash read passes.
//
// Synthetic RIDs only; kinds and flags as the v0.7.21 manifest declares them.
import { expect, test } from 'claude-code/testing'

import { classifyCall, ladderDecision, type ManifestCommand } from './policy'

const CLI = 'mcp__foundry__orthanc_cli'
const MODES = ['ask-always', 'allow-edits', 'auto', 'yolo'] as const
const approve = { action: 'approve', reason: 'ok' } as const
const APP = 'ri.foundry.main.deployed-app.0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d'

const MANIFEST: ManifestCommand[] = [
  { path: 'compute functions import', kind: 'mutation' },
  { path: 'compute functions refresh', kind: 'mutation' },
  { path: 'compute functions delete', kind: 'mutation' },
  { path: 'dataset create-from-csv', kind: 'mutation' },
  { path: 'repository upgrade-status', kind: 'read-only' },
]

const blockedEverywhere = (classification: ReturnType<typeof classifyCall>) =>
  MODES.every(mode => ladderDecision(mode, classification!, approve).outcome === 'block')

test('CF1 CF4: a branchless or two-branch import or refresh is refused in every mode, with and without --apply', async () => {
  const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
  for (const command of ['compute functions import', 'compute functions refresh']) {
    for (const apply of [[], ['--apply'], ['--apply', '--yes']]) {
      expect({ command, apply, blocked: blockedEverywhere(cli(command, [APP, ...apply])) }).toEqual(
        { command, apply, blocked: true },
      )
    }
    expect(blockedEverywhere(cli(command, [APP, '--branch', 'agent-a', '-b', 'agent-b']))).toBe(true)
  }
})

test('CF2: import or refresh naming main asks in every mode, yolo included', async () => {
  const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
  for (const command of ['compute functions import', 'compute functions refresh']) {
    for (const branch of ['main', 'master', 'HEAD', 'refs/heads/master']) {
      const named = cli(command, [APP, '--apply', '--branch', branch])
      for (const mode of MODES) {
        expect({ command, branch, mode, outcome: ladderDecision(mode, named!, approve).outcome }).toEqual(
          { command, branch, mode, outcome: 'ask' },
        )
      }
    }
  }
})

test('CF3: with a work branch the rule passes and the call is branch-scoped', async () => {
  const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
  for (const command of ['compute functions import', 'compute functions refresh']) {
    const work = cli(command, [APP, '--apply', '--branch', 'agent-fix-1'])
    expect({ command, error: work?.error }).toEqual({ command, error: undefined })
    expect({ command, branchScoped: work?.isBranchScoped }).toEqual({ command, branchScoped: true })
    expect({ command, yolo: ladderDecision('yolo', work!, approve).outcome }).toEqual({ command, yolo: 'run' })
  }
})

test('CF5: Bash refuses a branchless import or refresh write, as it refuses dataset create-from-csv', async () => {
  const bash = (command: string) => classifyCall('Bash', { command }, MANIFEST, 'agent/x')
  expect(blockedEverywhere(bash(`orthanc compute functions import ${APP} --apply`))).toBe(true)
  expect(blockedEverywhere(bash(`orthanc compute functions refresh ${APP}`))).toBe(true)
  expect(blockedEverywhere(bash('orthanc dataset create-from-csv ri.d ./x.csv'))).toBe(true)
})

test('CF6: delete stays with the destructive ladder; upgrade-status stays a read', async () => {
  const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
  const bash = (command: string) => classifyCall('Bash', { command }, MANIFEST, 'agent/x')
  const del = cli('compute functions delete', ['ri.function-registry.main.function.0a1b'])
  expect(del?.error).toBe(undefined)
  expect(del?.isDestructive).toBe(true)
  for (const mode of ['ask-always', 'allow-edits', 'auto'] as const) {
    expect({ mode, outcome: ladderDecision(mode, del!, approve).outcome }).toEqual({ mode, outcome: 'ask' })
  }
  expect({ path: 'repository upgrade-status', reachesLadder: cli('repository upgrade-status', ['ri.stemma.main.repository.0a1b']) }).toEqual(
    { path: 'repository upgrade-status', reachesLadder: null },
  )
  expect(bash('orthanc repository upgrade-status ri.stemma.main.repository.0a1b')).toBeNull()
})
