// Marking membership obeys the same rules as group membership.
//
// Orthanc v0.7.22 ships three commands its main added after the v0.7.21 pin:
// `admin marking member add` and `admin marking member remove` (mutations) and
// `admin marking member list` (a read), and `admin marking create` gains an
// optional repeatable `--member`. The two writes have no branch concept and
// carry the same marks as their `admin group member` siblings:
// `operator_approval` {when_all_flags: [--apply]} with scope "always", so a
// call with --apply asks in every mode, yolo included (it lands on no work
// branch), and without --apply it only prints a plan.
//
// Ways this can fail, written before the code:
//  AM1 A plan-only `admin marking member add` is treated as a write: refused,
//      or asked where its group sibling runs.
//  AM2 With --apply it runs in some mode with no ask. It must ask in all four
//      (scope "always", no work branch, so yolo asks too).
//  AM3 `admin marking member remove` is not read as destructive (the word
//      `remove`), so a mode that asks for its group sibling runs it, or the
//      yolo question does not say why it asks.
//  AM4 `admin marking member list` reaches the ladder, or its plain Bash read
//      is stopped: it must stay a read.
//  AM5 The new `--member` on `admin marking create` changes what its sibling
//      classification says: with --apply it must still ask in all four, and
//      the flag alone must not turn the plan into a run in a mode that asks.
//  AM6 Bash runs a marking write past the guard, however plainly it is
//      spelled: it must be routed to orthanc_cli.
//
// Synthetic RIDs only; kinds and flags as the v0.7.22 manifest declares them.
import { expect, test } from 'claude-code/testing'

import { classifyCall, ladderDecision, type ManifestCommand } from './policy'

const CLI = 'mcp__foundry__orthanc_cli'
const MODES = ['ask-always', 'allow-edits', 'auto', 'yolo'] as const
const approve = { action: 'approve', reason: 'ok' } as const
const MARKING = 'ri.marking.main.3f6a2b1c-1b2c-4d5e-8f90-a1b2c3d4e5f6'
const USER = 'ri.compass.main.user.7a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d'

const approval = { when_all_flags: ['--apply'] } as const

const MANIFEST: ManifestCommand[] = [
  { path: 'admin marking create', kind: 'mutation', flags: [{ flag: '--member', takesValue: true }], operatorApproval: approval, operatorApprovalScope: 'always' },
  { path: 'admin marking member add', kind: 'mutation', flags: [{ flag: '--principal', takesValue: true }], operatorApproval: approval, operatorApprovalScope: 'always' },
  { path: 'admin marking member list', kind: 'read-only' },
  { path: 'admin marking member remove', kind: 'mutation', flags: [{ flag: '--principal', takesValue: true }], operatorApproval: approval, operatorApprovalScope: 'always' },
  // The group sibling, for the same-mode comparison.
  { path: 'admin group member add', kind: 'mutation', operatorApproval: approval, operatorApprovalScope: 'always' },
]

const cli = (command: string, args: string[]) => classifyCall(CLI, { command, args }, MANIFEST, null)
const outcomes = (classification: ReturnType<typeof classifyCall>) =>
  Object.fromEntries(MODES.map(mode => [mode, ladderDecision(mode, classification!, approve).outcome]))

test('AM1: a plan-only member add runs where its group sibling runs, and asks where it asks', async () => {
  const marking = outcomes(cli('admin marking member add', [MARKING, '--principal', USER]))
  const group = outcomes(cli('admin group member add', ['group-1', USER]))
  expect(marking).toEqual(group)
  // A plan changes nothing (no --apply), so yolo and allow-edits run it and
  // ask-always asks; auto follows the guard verdict, approve runs.
  expect(marking).toEqual({ 'ask-always': 'ask', 'allow-edits': 'run', auto: 'run', yolo: 'run' })
})

test('AM2: with --apply a member add asks in every mode, yolo included', async () => {
  const perMode = MODES.map(mode => ladderDecision(mode, cli('admin marking member add', [MARKING, '--principal', USER, '--apply'])!, approve).outcome)
  expect(perMode).toEqual(['ask', 'ask', 'ask', 'ask'])
})

test('AM3: a member remove is read as destructive and asks like its group sibling', async () => {
  const remove = cli('admin marking member remove', [MARKING, '--principal', USER, '--apply'])
  expect(remove?.isDestructive).toBe(true)
  const perMode = MODES.map(mode => ladderDecision(mode, remove!, approve).outcome)
  expect(perMode).toEqual(['ask', 'ask', 'ask', 'ask'])
  // The yolo question names the mark, not only 'a mutation waits'.
  expect(ladderDecision('yolo', remove!, approve).reason).toContain('operator_approval')
})

test('AM4: the member list stays a read, and its plain Bash read passes', async () => {
  expect(cli('admin marking member list', [MARKING])).toBeNull()
  expect(cli('admin marking member list', [MARKING, '--transitive'])).toBeNull()
  const bash = classifyCall('Bash', { command: `orthanc admin marking member list ${MARKING}` }, MANIFEST, 'agent/x')
  expect(bash).toBeNull()
})

test('AM5: --member on admin marking create does not weaken the ask', async () => {
  const marked = cli('admin marking create', ['new-marking', '--category-id', 'cat-1', '--member', USER, '--apply'])
  expect(marked?.error).toBe(undefined)
  const withMember = MODES.map(mode => ladderDecision(mode, marked!, approve).outcome)
  expect(withMember).toEqual(['ask', 'ask', 'ask', 'ask'])
  // The flag alone (plan only) changes nothing: the same ladder as without it.
  const memberPlan = outcomes(cli('admin marking create', ['new-marking', '--category-id', 'cat-1', '--member', USER]))
  const plain = outcomes(cli('admin marking create', ['new-marking', '--category-id', 'cat-1']))
  expect(memberPlan).toEqual(plain)
})

test('AM6: Bash runs no marking write past the guard', async () => {
  for (const line of [
    `orthanc admin marking member add ${MARKING} --principal ${USER} --apply`,
    `orthanc admin marking member remove ${MARKING} --principal ${USER} --apply`,
    'orthanc admin marking create new-marking --category-id cat-1 --apply',
  ]) {
    const bash = classifyCall('Bash', { command: line }, MANIFEST, 'agent/x')
    expect({ line, blocked: bash !== null }).toEqual({ line, blocked: true })
  }
})
