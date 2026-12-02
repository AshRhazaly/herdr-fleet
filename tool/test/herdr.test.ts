import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { hc, listAgents, promptAgent, startAgent, waitAgent, closeAgent, HerdrError } from '../src/herdr.ts'

const stub = resolve('test/fixtures/hc-stub.sh')
let log = ''

beforeEach(() => {
  log = join(mkdtempSync(join(tmpdir(), 'hc-')), 'argv.log')
  process.env.HC_BIN = stub
  process.env.HERDR_APP_BIN = stub
  process.env.HC_STUB_LOG = log
  process.env.SHELL = '/bin/zsh'
  delete process.env.HC_STUB_FAIL_SEND
})

const calls = (): string[] => readFileSync(log, 'utf8').trim().split('\n')

test('hc runs the binary and parses JSON', async () => {
  const out = await hc(['ls', '--json'])
  assert.ok(typeof out === 'object')
  assert.deepEqual(calls(), ['ls --json'])
})

test('listAgents keeps live terminals and reads both status shapes', async () => {
  assert.deepEqual(await listAgents(), [
    { name: 'notes', state: 'idle', address: 't1' },
    { name: 'build', state: 'working', address: 't2' },
    { name: '', state: 'unknown', address: 't3' },
  ])
})

test('promptAgent sends text; wait adds a timeout in seconds', async () => {
  await promptAgent('build', 'fleet: execute abc')
  await promptAgent('build', 'fleet: execute abc', { wait: true, timeoutMs: 5000 })
  assert.deepEqual(calls(), ['send build fleet: execute abc', 'send build fleet: execute abc --wait --timeout 5'])
})

test('promptAgent typed: hc is not told which terminal sent it, so a slash command arrives bare', async () => {
  const from = `${log}.from`
  process.env.HC_STUB_FROM_LOG = from
  process.env.HC_TERMINAL_ID = 't8'
  try {
    await promptAgent('build', 'fleet: sweep')
    await promptAgent('build', '/clear', { typed: true })
    assert.deepEqual(readFileSync(from, 'utf8').trim().split('\n'), ['t8', 'nobody'])
    assert.equal(process.env.HC_TERMINAL_ID, 't8')
  } finally {
    delete process.env.HC_STUB_FROM_LOG
    delete process.env.HC_TERMINAL_ID
  }
})

test('a failed send carries what hc said', async () => {
  process.env.HC_STUB_FAIL_SEND = '1'
  await assert.rejects(promptAgent('gone', 'x'), (err: unknown) => err instanceof HerdrError && /not_found/.test(err.message))
})

test('startAgent runs the program through the login shell in its own named space', async () => {
  const started = await startAgent({ name: 'notes', cwd: '/tmp', argv: ['claude', 'read your brief'] })
  assert.deepEqual(started, { address: 't9', space: 'fleet-notes' })
  assert.deepEqual(calls(), [
    'run --bg --json --keep --no-parent --name notes --cwd /tmp --label herdr.space=fleet-notes -- env DISABLE_AUTO_UPDATE=true /bin/zsh -lic exec "$@" fleet claude read your brief',
    'do space.rename --id fleet-notes --name notes',
  ])
})

test('startAgent without argv starts a plain shell', async () => {
  await startAgent({ name: 'wildcard', cwd: '/tmp' })
  assert.equal(calls()[0], 'run --bg --json --keep --no-parent --name wildcard --cwd /tmp --label herdr.space=fleet-wildcard')
})

test('waitAgent and closeAgent', async () => {
  await waitAgent('notes', 90_000)
  await closeAgent('notes')
  assert.deepEqual(calls(), ['wait notes --timeout 90', 'kill notes', 'rm notes'])
})
