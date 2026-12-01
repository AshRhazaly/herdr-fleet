import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inHours, nextSlot, refresh, tick } from '../src/refresh.ts'

let log = ''
const agents = (list: [string, string][]): void => {
  process.env.HC_STUB_LS = JSON.stringify({
    terminals: list.map(([name, status], i) => ({ address: `t${i}`, name, state: 'live', status })),
  })
}

beforeEach(() => {
  log = join(mkdtempSync(join(tmpdir(), 'fleet-refresh-')), 'argv.log')
  writeFileSync(log, '')
  process.env.HC_BIN = resolve('test/fixtures/hc-stub.sh')
  process.env.HC_STUB_LOG = log
  delete process.env.HC_STUB_FAIL_SEND
})

const calls = (): string[] => readFileSync(log, 'utf8').trim().split('\n')

test('inHours: Mon-Fri 09:00-18:00 local', () => {
  assert.equal(inHours(new Date('2026-11-11T08:59:00+08:00')), false) // Wed
  assert.equal(inHours(new Date('2026-11-11T09:00:00+08:00')), true)
  assert.equal(inHours(new Date('2026-11-11T17:59:00+08:00')), true)
  assert.equal(inHours(new Date('2026-11-11T18:00:00+08:00')), false)
  assert.equal(inHours(new Date('2026-11-14T10:00:00+08:00')), false) // Sat
})

test('nextSlot: on the clock from 09:00, skipping nights and weekends', () => {
  const next = (iso: string): string => new Date(nextSlot(new Date(iso), 120).getTime() + 8 * 3600_000).toISOString().slice(0, 16)
  assert.equal(next('2026-11-13T11:50:00+08:00'), '2026-11-13T13:00') // Fri
  assert.equal(next('2026-11-13T09:00:00+08:00'), '2026-11-13T11:00')
  assert.equal(next('2026-11-13T17:00:00+08:00'), '2026-11-16T09:00') // Fri 17:00 was the last: Mon
  assert.equal(next('2026-11-11T06:00:00+08:00'), '2026-11-11T09:00') // Wed before hours
  assert.equal(next('2026-11-11T20:00:00+08:00'), '2026-11-12T09:00')
})

test('refresh clears an idle lead, waits for it, then re-briefs it', async () => {
  agents([['build', 'done']])
  await refresh('build')
  assert.equal(calls()[1], 'send build /clear --wait --timeout 30')
  assert.match(calls()[2] ?? '', /^send build You are the "build" lead.*leads\/build\.md.* --wait --timeout 180$/)
  assert.equal(calls().length, 3)
})

test('refresh stops if the lead cannot be cleared', async () => {
  agents([['build', 'idle']])
  process.env.HC_STUB_FAIL_SEND = '1'
  await assert.rejects(refresh('build'), /send build \/clear/)
  assert.equal(calls().length, 2)
})

test('refresh refuses a busy lead, a missing lead and a non-lead', async () => {
  agents([['build', 'working']])
  await assert.rejects(refresh('build'), /working, not touching it/)
  await assert.rejects(refresh('ops'), /not running/)
  await assert.rejects(refresh('review-4600'), /not a lead/)
  assert.doesNotMatch(readFileSync(log, 'utf8'), /\/clear/)
})

test('tick skips outside hours and otherwise refreshes the chief before sweep-all', async () => {
  agents([['chief', 'idle']])
  assert.equal(await tick(new Date('2026-11-11T20:00:00+08:00')), 'outside hours, skipped')
  assert.equal(readFileSync(log, 'utf8'), '')
  assert.equal(await tick(new Date('2026-11-11T10:00:00+08:00')), 'chief refreshed, sweep-all sent')
  assert.equal(calls().at(-1), 'send chief fleet: sweep-all')
})
