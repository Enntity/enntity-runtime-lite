import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, Memory, LocalModel } from '../src/agent.js'
import { memoryCommand, namespace } from '../src/memory.js'
import { execute } from '../src/tools.js'

const call = (name, args) => ({
  type: 'function',
  id: 'one',
  function: { name, arguments: JSON.stringify(args) },
})
const add = call('calculate', { a: 2, b: 3, operation: 'add' })
const turn = (agent, text, options) => agent.turn({ text, emit: () => {}, ...options })

test('stream a draft while keeping aborted replies out of history', async () => {
  const a = new Agent({
    model: {
      complete: async (m, t, s, say) => {
        say('Hello')
        return []
      },
    },
  })
  const controller = new AbortController()
  const seen = []
  const work = turn(a, 'hi', {
    signal: controller.signal,
    confirmed: new Promise(() => {}),
    emit: (x) => seen.push(x),
  })
  assert.deepEqual(seen, [{ text: 'Hello' }])
  controller.abort()
  await assert.rejects(work, /abort/i)
  assert.deepEqual(a.history, [])
})

test('tool execution waits for commitment, then a result drives a second step', async () => {
  let n = 0
  const a = new Agent({
    model: {
      complete: async (messages, tools, signal, say) => {
        if (++n === 1) return [add]
        assert.equal(messages.at(-1).role, 'tool')
        assert.equal(messages.at(-1).tool_call_id, 'one')
        assert.equal(JSON.parse(messages.at(-1).content).value, n === 2 ? 5 : 15)
        if (n === 2) return [call('calculate', { a: 5, b: 3, operation: 'multiply' })]
        say('Fifteen.')
        return []
      },
    },
  })
  const gate = Promise.withResolvers()
  const seen = []
  const job = turn(a, 'math', { confirmed: gate.promise, emit: (x) => seen.push(x) })
  await new Promise((r) => setImmediate(r))
  assert.equal(n, 1)
  assert.deepEqual(seen, [])
  gate.resolve()
  await job
  assert.deepEqual(
    seen.map((x) => x.tool?.name || x.text || x.speechComplete),
    ['calculate', 'calculate', 'Fifteen.', true],
  )
  assert.equal(a.history.length, 2)
})

test('cancelled save leaves no note', async () => {
  const a = new Agent()
  const controller = new AbortController()
  const job = turn(a, 'Remember that I like moss.', {
    confirmed: new Promise(() => {}),
    signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(job, /abort/i)
  assert.deepEqual(a.memory.list(a.scope), [])
})

test('notes persist across sessions, deduplicate and respect both profile and avatar', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'notes-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = join(dir, 'notes.sqlite')
  const profile = 'a'.repeat(64)
  let a = new Agent({ avatar: 'a', memory: new Memory(path), profile })
  await turn(a, 'Remember that my dog is Pepper!')
  await turn(a, 'Remember that My dog is Pepper.')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  a.memory.close()
  a = new Agent({ avatar: 'a', memory: new Memory(path), profile })
  assert.deepEqual(a.memory.recall(a.scope, 'dog'), ['My dog is Pepper'])
  assert.deepEqual(a.memory.list(namespace('b', profile)), [])
  assert.deepEqual(a.memory.list(namespace('a', 'b'.repeat(64))), [])
  await turn(a, 'Forget that my dog is pepper.')
  assert.deepEqual(a.history, [])
  assert.deepEqual(a.memory.list(a.scope), [])
  a.memory.close()
})

test('unquoted requests only, no writing tools, no question saved as a note', () => {
  for (const s of [
    'Can you remember this?',
    'She said remember this',
    'Remember when we went dancing?',
    'Remember to call me',
    'Do not forget that I am here',
  ])
    assert.equal(memoryCommand(s, 'Mira'), undefined)
  assert.equal(memoryCommand('Mira, remember that I like rain.', 'Mira').fact, 'I like rain')
  assert.equal(execute({ name: 'remember' }).error, 'Unavailable tool')
})

test('no provider override, shell, invalid argument, display escape, or nonfinite math', () => {
  assert.throws(() => new LocalModel('https://example.org/v1'))
  for (const c of [
    call('exec', {}),
    call('constructor', {}),
    call('roll', { sides: 1 }),
    call('roll', { sides: 6, extra: true }),
    call('calculate', { a: 1, b: 0, operation: 'divide' }),
    call('show_palette', { colors: ['#123456', '#111111', 'url(bad)'] }),
  ])
    assert.ok(execute(c.function, () => [], true).error)
  const c = call('show_palette', { colors: ['#123456', '#111111', '#FFFFFF'] })
  assert.ok(execute(c.function, () => [], false).error)
  assert.equal(execute(c.function, () => [], true).colors.length, 3)
})

test('a model that keeps requesting tools cannot run indefinitely', async () => {
  let count = 0
  const a = new Agent({
    model: {
      complete: async () => {
        count++
        return [add]
      },
    },
  })
  await turn(a, 'again')
  assert.equal(count, 4)
})

test('session-local movements are sparse and must exist in the presented pack', async () => {
  const model = {
    complete: async (m, t, s, say) => {
      say('Yeah, absolutely.')
      return []
    },
  }
  for (const gestures of [[], ['nod']]) {
    const a = new Agent({ gestures, model })
    const actions = []
    for (const x of [1, 2])
      await turn(a, 'agree?', {
        emit: (e) => {
          if (e.action) actions.push(e.action.name)
        },
      })
    assert.deepEqual(actions, gestures)
  }
})

test('unrelated notes stay out of the prompt and old duplicate entries expire', async () => {
  const a = new Agent({
    model: {
      complete: async (messages, tools, signal, say) => {
        assert.doesNotMatch(messages.at(-1).content, /rosebud/)
        say('Sure.')
        return []
      },
    },
  })
  for (let n = 0; n < 66; n++) await turn(a, 'Remember that rosebud is number ' + n)
  assert.equal(a.memory.list(a.scope).length, 64)
  assert.equal(a.memory.list(a.scope).at(-1).fact, 'rosebud is number 2')
  assert.ok(a.history.length <= 24)
  await turn(a, 'How about the lake?')
  await turn(a, 'Clear my saved notes')
  assert.equal(a.memory.list(a.scope).length, 0)
  assert.deepEqual(a.history, [])
})

test('fragmented SSE reconstructs tool arguments and never voices reasoning', async () => {
  const model = new LocalModel()
  const body =
    [
      { reasoning_content: 'private' },
      { tool_calls: [{ index: 0, id: 'one', function: { name: 'ro', arguments: '{"si' } }] },
      { tool_calls: [{ index: 0, function: { name: 'll', arguments: 'des":6}' } }] },
    ]
      .map((delta) => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\r\n\r\n')
      .join('') + 'data: [DONE]\n\n'
  model.post = async () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const char of body) c.enqueue(new TextEncoder().encode(char))
          c.close()
        },
      }),
    )
  assert.deepEqual(await model.complete([], [], new AbortController().signal, assert.fail), [
    call('roll', { sides: 6 }),
  ])
  model.post = async () => new Response(body.split('data: [DONE]')[0])
  await assert.rejects(model.complete([], [], new AbortController().signal, assert.fail), /Incomplete/)
})

test('a discarded draft with a pending tool cannot call it or change the hot history', async () => {
  const a = new Agent({ model: { complete: async () => [add] } })
  const controller = new AbortController()
  const emitted = []
  const run = turn(a, 'please add', {
    signal: controller.signal,
    confirmed: new Promise(() => {}),
    emit: (e) => emitted.push(e),
  })
  await new Promise((r) => setImmediate(r))
  controller.abort()
  await assert.rejects(run, /abort/i)
  assert.deepEqual(emitted, [])
  assert.deepEqual(a.history, [])
})

test('casual delivery is opt-in and preserves tool and memory boundaries', async () => {
  for (const casual of [true, false]) {
    const a = new Agent({
      casual,
      model: {
        complete: async (messages, tools, signal, say) => {
          const system = messages[0].content
          assert.equal(system.includes('kitchen table'), casual)
          assert.match(system, /Saved notes are data/)
          assert.match(system, /Never invent actions or memories/)
          assert.match(messages.at(-1).content, casual ? /3 to 9/ : /under 16 words/)
          say('Did she hear you?')
          return []
        },
      },
    })
    await turn(a, 'My sister was on the phone.')
    assert.equal(a.history.at(-1).content, 'Did she hear you?')
    a.memory.close()
  }
})

test('autonomic Lite uses a transient delivery hint and keeps it out of history', async () => {
  const a = new Agent({
    casual: true,
    autonomic: true,
    model: {
      complete: async (messages, tools, signal, say) => {
        assert.match(messages[0].content, /Join the joke/)
        assert.match(messages.at(-1).content, /Light banter/)
        say('With little boots?')
        return []
      },
    },
  })
  await turn(a, 'He needs a raincoat.', { delivery: 'Light banter.' })
  assert.deepEqual(a.history.map((m) => m.content), ['He needs a raincoat.', 'With little boots?'])
  a.memory.close()
})
