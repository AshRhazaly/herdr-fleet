import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fleetPaths, ensureDirs } from '../src/paths.ts'
import { addItem, listItems, getItem, decide, markDone, newId, reply, revise, unsettled, type NewItem } from '../src/queue.ts'

let paths = ensureDirs(fleetPaths(mkdtempSync(join(tmpdir(), 'fleet-q-'))))
let prefs = join(paths.home, 'preferences.md')

beforeEach(() => {
  paths = ensureDirs(fleetPaths(mkdtempSync(join(tmpdir(), 'fleet-q-'))))
  prefs = join(paths.home, 'preferences.md')
})

const draft = (over: Partial<NewItem> = {}): NewItem => ({
  lead: 'build',
  kind: 'review',
  priority: 2,
  title: 'Merge #4390',
  summary: 'Stack is green, bots satisfied.',
  evidence: [{ type: 'link', ref: 'https://github.com/acme/app/pull/4390' }],
  proposed_action: 'Merge PR #4390 with squash.',
  ...over,
})

test('newId embeds lead and is sortable by time', () => {
  const id = newId('build', new Date('2026-11-09T10:11:12+08:00'))
  assert.match(id, /^20261109-101112-build-[a-z0-9]{4}$/)
})

test('addItem writes an open item and listItems returns it', () => {
  const item = addItem(paths, draft())
  assert.equal(item.status, 'open')
  assert.ok(existsSync(join(paths.queue, `${item.id}.json`)))
  const open = listItems(paths, { status: 'open' })
  assert.equal(open.length, 1)
  assert.equal(open[0].id, item.id)
})

test('listItems sorts by priority then created', () => {
  addItem(paths, draft({ priority: 3, title: 'c' }), new Date('2026-11-09T10:00:00+08:00'))
  addItem(paths, draft({ priority: 1, title: 'a' }), new Date('2026-11-09T10:00:01+08:00'))
  addItem(paths, draft({ priority: 1, title: 'b' }), new Date('2026-11-09T10:00:02+08:00'))
  assert.deepEqual(listItems(paths, { status: 'open' }).map((i) => i.title), ['a', 'b', 'c'])
})

test('listItems skips malformed files', () => {
  addItem(paths, draft())
  const bad = join(paths.queue, '20261109-000000-notes-zzzz.json')
  writeFileSync(bad, '{not json')
  assert.equal(listItems(paths, { status: 'open' }).length, 1)
})

test('approve sets status and decided_at', () => {
  const item = addItem(paths, draft())
  const out = decide(paths, item.id, { action: 'approve' }, prefs)
  assert.equal(out.status, 'approved')
  assert.ok(out.decided_at)
})

test('edit stores edited_action, approves, and appends before/after to preferences', () => {
  const item = addItem(paths, draft())
  const out = decide(paths, item.id, { action: 'edit', edited_action: 'Merge PR #4390 with rebase.' }, prefs)
  assert.equal(out.status, 'approved')
  assert.equal(out.edited_action, 'Merge PR #4390 with rebase.')
  const text = readFileSync(prefs, 'utf8')
  assert.match(text, /build\/review "Merge #4390"/)
  assert.match(text, /before: Merge PR #4390 with squash\./)
  assert.match(text, /after: Merge PR #4390 with rebase\./)
})

test('defer sets defer_until and hides until then', () => {
  const item = addItem(paths, draft())
  const until = new Date(Date.now() + 60_000).toISOString()
  decide(paths, item.id, { action: 'defer', defer_until: until }, prefs)
  assert.equal(listItems(paths, { status: 'open' }).length, 0)
  assert.equal(listItems(paths, { status: 'open', now: new Date(Date.now() + 120_000) }).length, 1)
})

test('reject requires a note and appends it to preferences', () => {
  const item = addItem(paths, draft())
  assert.throws(() => decide(paths, item.id, { action: 'reject', note: '' }, prefs), /note/)
  const out = decide(paths, item.id, { action: 'reject', note: 'Wait for Robin' }, prefs)
  assert.equal(out.status, 'rejected')
  assert.equal(out.decision_note, 'Wait for Robin')
  assert.match(readFileSync(prefs, 'utf8'), /build\/review "Merge #4390": Wait for Robin/)
})

test('decide rejects transitions from non-open items', () => {
  const item = addItem(paths, draft())
  decide(paths, item.id, { action: 'approve' }, prefs)
  assert.throws(() => decide(paths, item.id, { action: 'reject', note: 'x' }, prefs), /not open/)
})

test('markDone only from approved', () => {
  const item = addItem(paths, draft())
  assert.throws(() => markDone(paths, item.id), /not approved/)
  decide(paths, item.id, { action: 'approve' }, prefs)
  assert.equal(markDone(paths, item.id).status, 'done')
  assert.equal(getItem(paths, item.id)?.status, 'done')
})

test('reply hides the item until the agent answers; revise brings it back updated', () => {
  const it = addItem(paths, draft({ proposed_action: 'Post B1, N1, N2, N3 as PR comments.' }))
  const replied = reply(paths, it.id, 'post B1 and N1, drop N3')
  assert.equal(replied.status, 'replied')
  assert.deepEqual(replied.thread?.map((t) => [t.from, t.text]), [['you', 'post B1 and N1, drop N3']])
  assert.equal(listItems(paths, { status: 'open' }).length, 0)
  assert.throws(() => decide(paths, it.id, { action: 'approve' }, prefs), /not open \(replied\)/)

  const back = revise(paths, it.id, { by: 'build', message: 'Posted B1, N1. N3 dropped.', proposed_action: 'Post N2 as a question to Robin.' })
  assert.equal(back.status, 'open')
  assert.equal(back.proposed_action, 'Post N2 as a question to Robin.')
  assert.deepEqual(back.thread?.map((t) => t.from), ['you', 'build'])
  assert.equal(listItems(paths, { status: 'open' }).length, 1)
  assert.equal(existsSync(prefs), false, 'replies are not preferences')
})

test('a new proposed action drops an earlier edit; revise --done closes the item', () => {
  const it = addItem(paths, draft())
  decide(paths, it.id, { action: 'defer', defer_until: '2099-01-01T00:00:00Z' }, prefs)
  reply(paths, it.id, 'shorter please')
  const back = revise(paths, it.id, { by: 'build', message: 'Shortened.', proposed_action: 'Merge #4390.' })
  assert.equal(back.edited_action, undefined)
  reply(paths, it.id, 'merge it')
  assert.equal(revise(paths, it.id, { by: 'build', message: 'Merged.', done: true }).status, 'done')
  assert.throws(() => revise(paths, it.id, { by: 'build', message: 'x' }), /is done/)
})

test('reply and revise validate input', () => {
  const it = addItem(paths, draft())
  assert.throws(() => reply(paths, it.id, '  '), /empty/)
  assert.throws(() => revise(paths, it.id, { by: 'build', message: ' ' }), /message/)
})

test('unsettled lists items an agent still owes Sam', () => {
  const a = addItem(paths, draft({ lead: 'review-1' }))
  const b = addItem(paths, draft({ lead: 'review-1' }))
  decide(paths, a.id, { action: 'reject', note: 'no' }, prefs)
  assert.deepEqual(unsettled(paths, 'review-1').map((i) => i.id), [b.id])
  reply(paths, b.id, 'post B1')
  assert.equal(unsettled(paths, 'review-1').length, 1)
  revise(paths, b.id, { by: 'review-1', message: 'Posted.', done: true })
  assert.equal(unsettled(paths, 'review-1').length, 0)
})
