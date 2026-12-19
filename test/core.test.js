import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, createHash, randomBytes } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Memory } from '../src/memory.js'
import { admit, contract, jobUpdate, loadBinding, TurnLedger } from '../packages/runtime-core/call.js'
import { jobScope, mergeToolDelta, rounds, toolMessages, toolSteps } from '../packages/runtime-core/turn.js'

test('release pins every shared module', () => {
  const bytes = name => readFileSync(new URL('../packages/runtime-core/' + name, import.meta.url))
  const lock = JSON.parse(bytes('core.lock.json'))
  const hash = input => createHash('sha256').update(input).digest('hex')
  for (const [name, digest] of Object.entries(lock.files)) assert.equal(hash(bytes(name)), digest)
  assert.equal(hash(JSON.stringify(lock.files)), lock.sha256)
})

test('both peers prove possession, reject replay, expired and foreign offers before a turn', t => {
  const root = mkdtempSync(join(tmpdir(), 'binding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const kind of ['lite', 'full']) {
    const other = kind === 'lite' ? 'full' : 'lite'
    const path = join(root, kind)
    const key = randomBytes(32)
    const b = { version:1, kind, subject:'subject-' + kind, pack:'pack-' + kind, key:key.toString('hex') }
    writeFileSync(path, JSON.stringify(b), {mode:0o600})
    assert.throws(() => loadBinding(path, other))
    assert.throws(() => loadBinding(path, kind, 'stranger'))
    const binding = loadBinding(path, kind, b.subject)
    const sign = (role, nonce, issued) => createHmac('sha256', key)
      .update(JSON.stringify([1, role, kind, b.subject, b.pack, nonce, issued])).digest('hex')
    const offer = (issued = Date.now()) => {
      const nonce = randomBytes(32).toString('hex')
      return {version:1, kind, subject:b.subject, pack:b.pack, nonce, issued, proof:sign('bridge', nonce, issued)}
    }
    const invoke = (data, packId=b.pack, product=kind) => admit(binding, {
      [contract.hello]: data, 'enntity/presentation': {avatar:{packId}},
    }, product, b.subject)
    const good = offer()
    for (const bad of [null, {}, offer(1), {...good, kind:other}, {...good, proof:'0'.repeat(64)}, {...good, version:2}])
      assert.throws(() => invoke(bad))
    assert.throws(() => invoke(good, 'foreign'))
    assert.throws(() => invoke(good, b.pack, other))
    assert.equal(invoke(good).proof, sign('runtime', good.nonce, good.issued))
    assert.throws(() => invoke(good))
    assert.equal(invoke(offer()).subject, b.subject)
  }
})

test('copied private databases stay unopened for writing', t => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const path = join(root,'store.db')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE private_data (id INTEGER)')
  db.close()
  const before = readFileSync(path)
  assert.throws(() => new Memory(path), /Invalid caller notebook/)
  assert.deepEqual(readFileSync(path), before)
})

test('turn replay, stale cancel and background receipts', () => {
  const turns = new TurnLedger()
  turns.begin('a')
  assert.throws(() => turns.begin('b'))
  turns.end('a')
  assert.throws(() => turns.begin('a'))
  turns.begin('b')
  turns.end('a')
  assert.ok(turns.matches('b'))
  assert.equal(jobUpdate({ id:'job', stage:'done', name:'chart' }).status,'completed')
})

test('fragmented calls, object snapshots and interrupted tool sequences', () => {
  const calls = new Map()
  mergeToolDelta(calls,{id:'one', function:{name:'find',arguments:'{"q":'}})
  mergeToolDelta(calls,{function:{arguments:'1}'}})
  mergeToolDelta(calls,{function:{arguments:{}}})
  assert.equal(toolMessages(calls)[0].function.arguments,'{"q":1}')
  assert.throws(() => mergeToolDelta(calls,{index:-1}))
  assert.throws(() => mergeToolDelta(calls,{index:4},{maxCalls:4}))
  assert.throws(() => mergeToolDelta(calls,{function:{name:'extra'}},{maxName:5}))
  assert.deepEqual([...rounds({first:3,limit:5})],[3,4])
  const parent = new AbortController()
  const job = jobScope(1000, parent.signal)
  const steps = toolSteps([1,2],job.signal)
  assert.deepEqual(steps.next().value,[0,1])
  parent.abort()
  assert.throws(() => steps.next(),/aborted/)
  job.dispose()
})
