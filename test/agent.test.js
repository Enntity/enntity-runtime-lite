import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agent, Memory, LocalModel, firstWords } from '../src/agent.js'
import { ToolHost } from '../src/host.js'
import { namespace } from '../src/memory.js'
import { execute, unfinished } from '../src/tools.js'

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

test('notes persist across sessions, deduplicate and respect both profile and avatar', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'notes-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const path = join(dir, 'notes.sqlite')
  const profile = 'a'.repeat(64)
  let a = new Agent({ avatar: 'a', memory: new Memory(path), profile })
  const known = a.system.content, anybody = new Agent({ memory: new Memory() }).system.content
  assert.equal(known.replace(/from call to call\.$/, ''), anybody.replace(/until this call ends\.$/, '')) // read ahead before anybody knows who calls
  assert.equal(a.prompt('Hi.').at(-1).content, 'Caller: Hi.')
  for (const fact of ['my dog is Pepper!', 'My dog is Pepper']) a.memory.apply(a.scope, { op: 'remember', fact })
  assert.equal(statSync(path).mode & 0o777, 0o600)
  a.memory.close()
  a = new Agent({ avatar: 'a', memory: new Memory(path), profile })
  assert.deepEqual(a.memory.recall(a.scope, 'dog'), ['My dog is Pepper'])
  assert.deepEqual(a.memory.list(namespace('b', profile)), [])
  assert.deepEqual(a.memory.list(namespace('a', 'b'.repeat(64))), [])
  a.memory.close()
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
    assert.ok(execute(c.function, { display: true }).error)
  const c = call('show_palette', { colors: ['#123456', '#111111', '#FFFFFF'] })
  assert.ok(execute(c.function, {}).error)
  assert.equal(execute(c.function, { display: true }).colors.length, 3)
})

test('a call written out as text is made, and never read aloud', async () => {
  for (const [written, said] of [
    ['name: blow a kiss, description: right hand to my lips', ''],
    ['Alright then. {"name": "blow a kiss", "description": "right hand"}', 'Alright then.'],
    ['Twelve years. name="blow a kiss" description="right hand"', 'Twelve years.'],
    ['gesture {"name": "blow a kiss"}', ''],
    ['{"name": "gesture", "arguments": {"name": "blow a kiss"}}', ''],
    ['Sure\nname: blow a kiss, description: right hand', 'Sure'],
    ['Sure.\nname: blow a kiss\ndescription: right hand', 'Sure.'],
    ['Twelve years. *blows a soft kiss*', 'Twelve years.'],
    ['Oh, hi! *waves*', 'Oh, hi!'],
    ['*waves* Oh, hi!', 'Oh, hi!'],
    ["*blows a kiss, slowly* There you go.", 'There you go.'],
    ["I'm so sorry. [makes a small, gentle kiss with one hand] There.", "I'm so sorry. There."],
  ]) {
    const asked = []
    const a = new Agent({ gestures: ['nod'], tones: { warm: 'at ease' }, model: { async complete(messages, tools, signal, say, options) {
      if (!tools.length) return [] // which of its gestures it is
      asked.push(options.tool_choice)
      if (options.tool_choice) return [call('gesture', { name: 'blow a kiss', description: 'Right hand to my lips.', comment: '' })]
      for (const c of '[warm] ' + written) say(c)
      return []
    } } })
    const seen = []
    await a.turn({ text: 'Blow me a kiss.', emit: e => seen.push(e) })
    assert.deepEqual(asked, [undefined, { type: 'function', function: { name: 'gesture' } }], written)
    assert.equal(seen.map(e => e.text || '').join('').replace(/\s+/g, ' ').trim(), said)
    assert.equal(seen.find(e => e.action)?.action.name, 'blow-a-kiss')
  }
})

test('a call written out as text is made with the tool it names, and what was said stays said if that fails', async () => {
  const forced = []
  const a = new Agent({ gestures: ['nod'], dreams: ['me'], tones: { warm: 'at ease' }, model: { async complete(messages, tools, signal, say, options) {
    if (options.tool_choice) { forced.push(options.tool_choice.function?.name); throw new Error('gone') }
    say('[warm] Let us go. {"name": "dream", "arguments": {"show": "me", "description": "a beach"}}')
    return []
  } } })
  const seen = []
  await a.turn({ text: 'Take me to the beach.', emit: e => seen.push(e) })
  assert.deepEqual(forced, ['dream'])
  assert.equal(seen.map(e => e.text || '').join('').trim(), 'Let us go.')
  assert.equal(a.history.at(-1).content, 'Let us go.')
})

test('a sentence with the word for a part of a call in it is said, to its last word', async () => {
  for (const line of ['One name: Bob.', "I don't know. What was the name", 'My comment: name it after her', 'Oh. Names are hard.', 'So... "name" it is.',
    'Easy: a = 5, and b = 3.', 'Two ways... a: pizza, b: pasta.', 'My advice. name: whoever you like. Then the rest.', 'Dream', '*So* good of you!', 'That was *such a good* day.', '*Such a good* day!', '*That is so good.* Tell me more.', 'Wow. *Really*?', 'It is 5*3, so fifteen.', '*Well, I never saw it', 'It is 5 * 3, so fifteen.', 'Elle a dit : "oui"']) {
    let heard = ''
    const a = new Agent({ gestures: ['nod'], tones: { warm: 'at ease' }, model: { async complete(m, t, s, say) { for (const c of '[warm] ' + line) say(c); return [] } } })
    await a.turn({ text: 'Hm?', emit: e => { heard += e.text || '' } })
    assert.equal(heard, line)
  }
})

test('later turns show that a request was met with a tool, not with words alone', async () => {
  const sent = []
  const a = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, say) {
    sent.push(messages)
    if (sent.length === 1) return [call('gesture', { comment: 'There.', name: 'nod', description: 'Nod.' })]
    say('There.')
    return []
  }, async warm(messages) { sent.push(messages) } } })
  await turn(a, 'Nod for me.')
  await turn(a, 'And blow me a kiss.')
  await a.warm()
  assert.equal(a.history.length, 4)
  for (const messages of sent.slice(-2)) {
    const [asked, did, result, said] = messages.slice(1)
    assert.equal(asked.content, 'Nod for me.')
    assert.equal(did.tool_calls[0].function.name, 'gesture')
    assert.equal(result.tool_call_id, did.tool_calls[0].id)
    assert.deepEqual(JSON.parse(result.content), { ok: true })
    assert.deepEqual(said, { role: 'assistant', content: 'There.' })
  }
})

test('only what the caller says is left to read when they have said it', async t => {
  const warmed = [], sent = []
  const a = new Agent({ gestures: ['nod'], dreams: ['scene'], tones: { warm: 'at ease', soft: 'they are sad' }, model: {
    async warm(messages) { warmed.push(messages) },
    async complete(messages, tools, signal, say) {
      if (!tools.length) return []
      sent.push(messages)
      say('[soft] Oh no')
      if (sent.length === 3) await new Promise((_, stop) => signal.addEventListener('abort', () => stop(signal.reason)))
      say(', what happened?')
      return []
    },
  } })
  t.after(() => a.memory.close())
  for (const fact of ['I like tea', 'My dog is Pepper', 'I work nights']) a.memory.apply(a.scope, { op: 'remember', fact })
  const said = ['Hi.', 'My dog Pepper ran off.', 'And', '¿Dónde está?', 'She is back.']
  for (const [i, text] of said.entries()) {
    const scene = i > 1 ? 'A beach.' : undefined
    await a.warm(scene)
    const cut = new AbortController()
    if (i === 2) {
      const ended = turn(a, text, { scene, signal: cut.signal, emit: () => setImmediate(() => { a.heard('Oh no'); cut.abort() }) })
      await assert.rejects(ended)
    } else await turn(a, text, { scene })
    const [before, now] = [warmed[i], sent[i]]
    assert.deepEqual(before.slice(0, -1), now.slice(0, -1))
    assert.equal(now.at(-1).content, before.at(-1).content + ' ' + text)
  }
  assert.ok(sent.at(-1).some(m => m.role === 'assistant' && m.content === '[soft] Oh no'))
})

test('the feeling of a reply comes before its first word, and is not spoken', async t => {
  const tones = { warm: 'at ease', soft: 'they are sad' }
  for (const [chunks, spoken, tone] of [
    [['[so', 'ft] ', 'Oh no. ', 'When?'], 'Oh no. When?', 'soft'],
    [['[SOFT]Oh no.'], 'Oh no.', 'soft'],
    [['[', 'chuckle', '] No way.'], 'No way.', undefined],
    [['[so', 'ft]', ' [3] of them.'], '[3] of them.', 'soft'],
    [['No tag ', '[soft] here.'], 'No tag here.', undefined],
    [['[soft] Oh no.', '\n\n', '[wa', 'rm] When?', ' At [', '3], or'], 'Oh no.\n\nWhen? At [3], or', 'soft'],
  ]) {
    const events = []
    const a = new Agent({ tones, model: { async complete(messages, tools, signal, say, options) {
      assert.equal(options.opens_with, '[')
      assert.match(messages[0].content, /\[soft\] they are sad/)
      assert.doesNotMatch(messages[0].content, /No acting tags/)
      for (const chunk of chunks) say(chunk)
      return []
    } } })
    t.after(() => a.memory.close())
    await turn(a, 'She fell.', { emit: event => events.push(event) })
    const words = events.filter(event => event.text)
    assert.equal(words.map(event => event.text).join(''), spoken)
    assert.ok(words.every(event => event.tone === tone))
    assert.equal(a.history.at(-1).content, spoken) // nor in what the caller is told was said
    assert.equal(a.history.at(-1).tone, tone)
  }
  const plain = new Agent({ model: { complete: async (messages, tools, signal, say, options) => {
    assert.ok(!('opens_with' in options))
    say('Fine.')
    return []
  } } })
  t.after(() => plain.memory.close())
  await turn(plain, 'How are you?', { emit() {} })
  assert.match(plain.system.content, /No acting tags/)
})

// Answers each request in turn, and keeps what was asked.
const script = (...replies) => {
  const asked = []
  return { asked, async complete(messages, tools, signal, say, options) {
    asked.push({ messages: structuredClone(messages), tools, options })
    const reply = replies[asked.length - 1]
    if (typeof reply === 'function') return reply(say, signal)
    if (Array.isArray(reply)) return reply
    for (const chunk of reply.split('|')) {
      signal.throwIfAborted()
      say(chunk)
    }
    return []
  } }
}
const tones = { warm: 'at ease', playful: 'amused' }

test('what has to be worked out gets a reaction at once, and thought while that is heard', async t => {
  const events = []
  const model = script('[th|ink] Eight thirty.| Easy.', '[playful] Oof. |That is an early |start. Eight |thirty.| Easy.', '[warm] Eight twenty, with the stop at your dad\'s.')
  const a = new Agent({ model, tones })
  t.after(() => a.memory.close())
  const efforts = new Set()
  model.warm = async (messages, tools, signal, options) => { efforts.add(options.reasoning_effort) }
  await a.warm()
  await turn(a, 'When do we leave?', { emit: event => events.push(event) })
  const [first, reaction, rest] = model.asked
  for (const { options } of model.asked) efforts.add(options.reasoning_effort)
  assert.equal(efforts.size, 1) // it is the first thing the model reads
  assert.match(first.messages[0].content, /\[think\] /)
  for (const { options } of [first, reaction]) assert.equal(options.skip_thinking, true)
  assert.equal(rest.options.skip_thinking, false)
  assert.ok(rest.options.thinking_token_budget > 0 && rest.options.max_tokens > rest.options.thinking_token_budget)
  assert.equal(reaction.options.tool_choice, 'none')
  for (const { messages, tools } of [reaction, rest]) { // nothing that was read has to be read again
    assert.deepEqual(messages.slice(0, -1), first.messages.slice(0, -1))
    assert.ok(messages.at(-1).content.startsWith(first.messages.at(-1).content))
    assert.deepEqual(tools, first.tools)
  }
  assert.ok(rest.messages.at(-1).content.includes('"Oof. That is an early start."'))
  assert.deepEqual(events, [
    { text: 'Oof. ', tone: 'playful' }, { text: 'That is an early ', tone: 'playful' }, { text: 'start.', tone: 'playful' }, { speechComplete: true },
    { text: ' Eight twenty, with the stop at your dad\'s.', tone: 'warm' }, { speechComplete: true },
  ])
  assert.deepEqual(a.history.at(-1), { role: 'assistant', content: 'Oof. That is an early start. Eight twenty, with the stop at your dad\'s.', tone: 'warm' })
})

test('a reaction ends with its line, and with its first sentence unless that is only a word or two', () => {
  for (const [text, first, all] of [
    ['[warm] Oh no.', '[warm] Oh no.', false],
    ['[warm] Oh no. The cat again?', '[warm] Oh no. The cat again?', true],
    ['[warm] Okay, do not panic, I have', '[warm] Okay, do not panic, I have', false],
    ['[warm] Okay, do not panic, I have this. You leave at nine.', '[warm] Okay, do not panic, I have this.', true],
    ['[think] Oh wow\n\nIt is Marc.', '[think] Oh wow', true],
    ['[warm] うーん、二十五分ってギリギリだね。大丈夫。', '[warm] うーん、二十五分ってギリギリだね。', true],
  ]) assert.deepEqual(firstWords(text), [first, all])
})

test('every other reply is one request, without thought', async t => {
  const model = script('[warm] Fine, you?', 'I think so. [think] Yes.')
  const a = new Agent({ model, tones }), plain = new Agent({ model })
  t.after(() => { a.memory.close(); plain.memory.close() })
  await turn(a, 'How are you?')
  await turn(plain, 'Really?') // a client whose voice has no feelings
  assert.equal(model.asked.length, 2)
  assert.ok(model.asked.every(({ options }) => options.skip_thinking))
  assert.doesNotMatch(model.asked[1].messages[0].content, /\[think\]/)
})

test('a thought that ends without a word is followed by the answer', async t => {
  const model = script('[think]', '[warm] Oh, hm.', '', '[warm] It is Marc.')
  const a = new Agent({ model, tones })
  t.after(() => a.memory.close())
  await turn(a, 'Who do I meet?')
  assert.deepEqual(model.asked.map(({ options }) => options.skip_thinking), [true, true, false, true])
  assert.equal(a.history.at(-1).content, 'Oh, hm. It is Marc.')
})

test('a thought can end in a tool, whose result is said without another', async t => {
  const model = script('[think]', '[warm] Ha, dice.', [call('roll', { sides: 6 })], '[think] Five.')
  const a = new Agent({ model, tones })
  t.after(() => a.memory.close())
  await turn(a, 'Who starts?')
  assert.deepEqual(model.asked.map(({ options }) => options.skip_thinking), [true, true, false, true])
  assert.equal(a.history.at(-1).content, 'Ha, dice. Five.')
  assert.ok(!model.asked[0].tools.some(t => t.function.name === 'calculate')) // it sees what a sum means
})

test('who is cut off while thinking has said only the reaction', async t => {
  const cut = new AbortController()
  const model = script('[think]', '[warm] Oh boy.', (say, signal) => new Promise((_, no) => {
    signal.addEventListener('abort', () => no(signal.reason), { once: true })
    setImmediate(() => { a.heard('Oh boy.'); cut.abort() })
  }), '[warm] Sure.')
  const a = new Agent({ model, tones })
  t.after(() => a.memory.close())
  await assert.rejects(turn(a, 'Can I get both?', { signal: cut.signal }))
  await turn(a, 'Never mind.')
  assert.ok(model.asked.at(-1).messages.some(m => m.role === 'assistant' && m.content === '[warm] Oh boy.'))
})

test('a gesture does not cost the other things asked for along with it', async () => {
  for (const order of [['gesture', 'time'], ['time', 'gesture']]) {
    let round = 0
    const a = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, say) {
      if (round++) { say('It is noon.'); return [] }
      say('Sure. ')
      return order.map(name => call(name, name === 'gesture' ? { name: 'nod', description: 'Nod.' } : {}))
    } } })
    const events = []
    await turn(a, 'Nod and tell me the time.', { emit: e => events.push(e) })
    assert.ok(events.some(e => e.action?.name === 'nod'))
    assert.equal(round, 2)
  }
})

test('a gesture is asked of the client, and only by an avatar that can learn one', async () => {
  const wave = call('gesture', { name: 'Blow a Kiss', description: 'Blow a kiss toward the camera.' })
  assert.equal(execute(wave.function, { display: true }).error, 'Unavailable tool')
  assert.ok(!new Agent({ display: true }).tools.some(t => t.function.name === 'gesture'))
  const a = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, say) {
    if (!tools.length) return say(/^You can make these gestures/.test(messages.at(-1).content) ? 'none' : 'With both hands?'), []
    assert.ok(tools.some(t => t.function.name === 'gesture'))
    return [wave]
  } } })
  const seen = []
  await turn(a, 'Blow me a kiss!', { emit: e => seen.push(e) })
  assert.deepEqual(seen.find(e => e.action).action,
    { action: 'gesture', name: 'blow-a-kiss', description: 'Blow a kiss toward the camera.' })
  assert.ok(!seen.some(e => e.text)) // a voice would keep the machine from filming it
  // One it knows is simply made, with words only when they belong to it.
  for (const comment of ['', undefined, 'Hi sweetie!']) {
    let rounds = 0
    const b = new Agent({ gestures: ['nod'], model: { async complete() {
      rounds++
      return [call('gesture', { name: 'Nod', description: 'Nod.', ...(comment === undefined ? {} : { comment }) })]
    } } })
    const said = []
    await turn(b, 'Nod for me.', { emit: e => said.push(e) })
    assert.equal(rounds, 1)
    assert.equal(said.map(e => e.text || '').join(''), comment || '')
    assert.equal(said.find(e => e.action).action.name, 'nod')
    if (comment) assert.ok(said.findIndex(e => e.speechComplete) < said.findIndex(e => e.action)) // speech would cut it off
    assert.ok(said.some(e => e.speechComplete))
  }
  // Its own name is not something to say as it is made.
  const make = (name, comment) => execute(call('gesture', { name, comment, description: 'Do it.' }).function, { moves: new Set(['wave', 'heart-hands']) }).comment
  assert.deepEqual([make('Heart hands', 'Heart hands!'), make('wave', 'Bye, sweetie!')], ['', 'Bye, sweetie!'])
})

test('a dream is asked of the client, and only of one that can show it', async () => {
  const dream = (args) => call('dream', args).function
  assert.equal(execute(dream({ show: 'me', description: 'On the moon.' }), { display: true }).error, 'Unavailable tool')
  const a = new Agent({ gestures: ['nod'], dreams: ['me'], model: { async complete(messages, tools, signal, say, options, prepare) {
    const { show } = tools.find(t => t.function.name === 'dream').function.parameters.properties
    assert.deepEqual(show.enum, ['me', 'home'])
    prepare('dream', '{"comment":"Close your eyes.","show"')
    return [call('dream', { comment: 'Close your eyes.', show: 'me', description: 'On the moon, in a silver suit.' })]
  } } })
  const seen = []
  await turn(a, 'Take me somewhere.', { emit: e => seen.push(e) })
  assert.equal(seen.map(e => e.text || '').join(''), 'Close your eyes.')
  assert.deepEqual(seen.find(e => e.action).action, { action: 'dream', name: 'me', description: 'On the moon, in a silver suit.' })
  // A painted scene has nobody in it to look at: she goes on talking over it.
  let rounds = 0, told
  const b = new Agent({ dreams: ['scene'], model: { async complete(messages, tools, signal, say, options, prepare) {
    if (rounds++) { told = messages.at(-1).content; say('Under every cap a light goes on.'); return [] }
    prepare('dream', '{"comment":"Come with me.","show"')
    return [call('dream', { comment: 'Come with me.', show: 'scene', description: 'A forest of glowing mushrooms.' })]
  } } })
  const heard = []
  await turn(b, 'Show me a forest and tell me about it.', { emit: e => heard.push(e) })
  assert.equal(heard.map(e => e.text || '').join(''), 'Come with me. Under every cap a light goes on.')
  assert.match(told, /over it/)
  // Whoever is in one is told the way out, if there is one.
  for (const [dreams, way] of [[['scene'], true], [undefined, false]]) {
    let sent
    const c = new Agent({ dreams, model: { async complete(messages, tools, signal, say) { sent = messages.at(-1).content; say('Hm.'); return [] } } })
    await turn(c, 'Come on back.', { scene: 'A forest.' })
    assert.match(sent, /in this scene/)
    assert.equal(/show home/.test(sent), way)
  }
  const run = (args) => execute(dream(args), { dreams: ['me'] })
  assert.deepEqual(run({ show: 'home', description: '' }).action, { action: 'dream', name: 'home', description: '' })
  assert.equal(run({ show: 'me', description: '' }).action.name, 'home')
  assert.ok(run({ show: 'scene', description: 'Whales.' }).error)
})

test('a command is seen while she types it, once the words are sure to be meant', async () => {
  const typed = [], args = '{"command":"ls"}', call = { name: 'workspace_shell', arguments: args }
  const host = { schemas: () => [{ type: 'function', function: { name: 'workspace_shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }],
    context: () => '', status: () => '', typing: (name, raw) => typed.push(name + raw), call: async () => ({ exit: 0 }) }
  let round = 0
  const model = { async complete(messages, tools, signal, say, options, prepare) {
    if (round++ % 2) return void say('There.') || []
    await new Promise(setImmediate)
    prepare(call.name, args.slice(0, 12))
    return [{ id: 'one', function: { ...call } }]
  } }
  const a = new Agent({ host, model }), gate = Promise.withResolvers()
  const draft = a.turn({ text: 'List it.', confirmed: gate.promise, emit() {} })
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(typed, [])
  gate.resolve()
  await draft
  await turn(a, 'Again.')
  assert.deepEqual(typed, [call.name + args.slice(0, 12)])
})

test('she writes on her canvas while the caller watches, once the words are sure to be meant', async () => {
  const text = '1. Pancakes\n2. The "big" lake\n3. A nap'
  const args = JSON.stringify({ comment: 'Here is the plan.', action: 'show', name: 'The plan', title: 'Saturday', text })
  let known
  const model = { async complete(messages, tools, signal, say, options, prepare) {
    known = messages.at(-1).content
    await new Promise(setImmediate) // a model takes a moment
    for (let at = 1; at <= args.length; at++) prepare('canvas', args.slice(0, at))
    return [{ id: 'one', function: { name: 'canvas', arguments: args } }]
  } }
  const a = new Agent({ canvas: true, model })
  const seen = []
  await turn(a, 'What are we doing on Saturday?', { emit: e => seen.push(e) })
  const up = seen.flatMap(e => e.canvas || [])
  const show = { op: 'show', id: 'the-plan', kind: 'markdown', title: 'Saturday' }
  assert.deepEqual(up, ['1. Pancakes', '1. Pancakes\n2. The "big" lake', text].map(text => ({ ...show, text })))
  assert.equal(seen.map(e => e.text || '').join(''), 'Here is the plan.')
  assert.ok(!known.includes('canvas'))

  const gate = Promise.withResolvers(), early = []
  const draft = a.turn({ text: 'And Sunday?', confirmed: gate.promise, emit: e => early.push(e) })
  await new Promise(r => setTimeout(r, 20))
  assert.ok(early.some(e => e.text) && !early.some(e => e.canvas))
  gate.resolve()
  await draft
  assert.deepEqual(early.filter(e => e.canvas).map(e => e.canvas.text), [text])

  const canvas = { place: 'full', items: [{ id: 'result', kind: 'image', title: 'A lake', state: 'shown' }], failed: { id: 'map', state: 'failed', reason: 'too large' } }
  await turn(a, 'Nice.', { canvas })
  assert.match(known, /On your canvas.*"id":"result".*"title":"A lake"/)
  assert.match(known, /too large/)
  const none = new Agent({ model: { async complete(messages, tools, signal, say) { say(String(tools.some(t => t.function.name === 'canvas'))); return [] } } })
  await turn(none, 'Hi')
  assert.equal(none.history.at(-1).content, 'false')
})

test('who says that something is gone from the canvas makes it go', async () => {
  const run = async (said, reply, tools = []) => {
    const seen = [], asked = []
    const model = {
      async complete(messages, offered, signal, say, options) {
        asked.push(options.tool_choice?.function.name)
        if (options.tool_choice) return [call('canvas', { comment: 'Weg.', action: 'clear' })]
        say(reply)
        return tools
      },
      async choose(state, question) { return question.includes('screen') ? { talk: 1 - said, said } : { none: 1 } },
    }
    const a = new Agent({ canvas: true, model })
    await turn(a, 'Weg damit, danke.', { canvas: { place: 'beside', items: [{ id: 'plan', kind: 'markdown', state: 'shown' }] }, emit: e => seen.push(e) })
    await a.noting
    await a.close()
    return [seen.flatMap(e => e.canvas || []), asked]
  }
  assert.deepEqual(await run(0.97, 'Alles weg!'), [[{ op: 'hide' }], [undefined, 'canvas']])
  assert.deepEqual(await run(0.55, 'Klar, bis bald!'), [[], [undefined]]) // only when there is no doubt
})

test('who asks for two things at once gets both', async () => {
  const run = async (yes, name, args, second) => {
    const seen = [], asked = [], forced = []
    const a = new Agent({ canvas: true, dreams: ['me'], gestures: ['wave'], model: {
      async complete(messages, offered, signal, say, options, prepare) {
        forced.push(options.tool_choice?.function.name)
        const made = options.tool_choice ? second : call(name, args)
        if (!made) throw Error('Model error')
        say('and')
        prepare(made.function.name, made.function.arguments) // she says it as she writes it
        return [made]
      },
      async choose(state, question) { return question.includes('also want') ? (asked.push(state), { no: 1 - yes, yes }) : { none: 1 } },
    } })
    await turn(a, 'Take the list away and come home.', { canvas: { place: 'beside', items: [{ id: 'plan', title: 'Three things', kind: 'markdown', state: 'shown' }] }, emit: e => seen.push(e) })
    await a.close()
    return { did: seen.flatMap(e => e.canvas?.op || e.action?.name || []), asked, forced: forced.slice(1), said: seen.map(e => e.text || '').join('') }
  }
  const home = ['dream', { comment: 'Okay, home.', show: 'home' }], hide = ['canvas', { comment: 'Gone.', action: 'hide', name: 'plan' }]
  const first = await run(0.7, ...home, call(...hide))
  assert.deepEqual([first.did, first.forced], [['home', 'hide'], ['canvas']])
  assert.match(first.asked[0], /"Three things".*come home\.\nYou come back home\./s)
  assert.equal(first.said, 'and') // the second is done without another word
  const other = await run(0.7, ...hide, call(...home))
  assert.deepEqual([other.did, other.forced, other.asked.length], [['hide', 'home'], ['dream'], 1])
  assert.match(other.asked[0], /You take it off the screen\./)
  assert.deepEqual((await run(0.55, ...home)).did, ['home'])
  assert.deepEqual((await run(0.7, ...home)).did, ['home']) // the second fails: the first stands
})

test('a drawing they want bigger is not drawn again, and one they want changed is', async () => {
  const run = async (votes, name = 'Lighthouse') => {
    const seen = [], jobs = []
    const host = new ToolHost({ services: {}, notify() {}, canvas() {} })
    host.start = (name, args) => jobs.push(args.description)
    const model = {
      async complete() { return [call('draw', { comment: 'Sure.', name, description: 'Bigger' })] },
      async choose(state, question, choices) { return choices.drawing ? votes : { none: 1 } },
    }
    const a = new Agent({ canvas: true, model, host })
    await turn(a, 'Mach ihn größer.', { canvas: { place: 'beside', items: [{ id: 'lighthouse', kind: 'html', state: 'shown' }] }, emit: e => seen.push(e) })
    await a.close()
    return [seen.flatMap(e => e.canvas || []), jobs, seen.map(e => e.text || '').join('')]
  }
  assert.deepEqual(await run({ drawing: 0.09, full: 0.88, beside: 0.03 }), [[{ op: 'show', id: 'lighthouse', place: 'full' }], [], 'Sure.'])
  assert.deepEqual(await run({ drawing: 0.03, full: 0.23, beside: 0.74 }), [[{ op: 'show', id: 'lighthouse', place: 'beside' }], [], 'Sure.'])
  assert.deepEqual(await run({ drawing: 0.62, full: 0.23, beside: 0.15 }), [[], ['Bigger'], 'Sure.'])
  assert.deepEqual(await run({ drawing: 0, full: 1, beside: 0 }, 'boat'), [[], ['Bigger'], 'Sure.']) // a new one
})

test('she changes, moves and takes away what is on her canvas, and learns when it is not there', () => {
  const there = { plan: 'markdown', result: 'image' }
  const run = (args, up = there) => execute(call('canvas', args).function, { canvas: new Map(Object.entries(up)) })
  for (const [args, command] of [
    [{ action: 'add', name: 'plan', text: '4. Tea' }, { op: 'show', id: 'plan', append: true, text: '\n4. Tea' }],
    [{ action: 'add', name: 'list', text: 'Milk' }, { op: 'show', id: 'list', kind: 'markdown', text: 'Milk' }],
    [{ action: 'move', name: 'plan', place: 'full' }, { op: 'show', id: 'plan', place: 'full' }],
    [{ action: 'show', name: 'plan', place: 'full' }, { op: 'show', id: 'plan', place: 'full' }],
    [{ action: 'move', name: 'result', place: 'picture' }, { op: 'show', id: 'result', place: 'video' }],
    [{ action: 'hide', name: 'plan' }, { op: 'hide', id: 'plan' }],
    [{ action: 'clear', name: 'plan' }, { op: 'hide' }],
    [{ action: 'show', title: 'Cats vs. dogs', text: 'Both' }, { op: 'show', id: 'cats-vs-dogs', title: 'Cats vs. dogs', kind: 'markdown', text: 'Both' }],
    [{ action: 'show', text: 'Hi' }, { op: 'show', id: 'note', kind: 'markdown', text: 'Hi' }],
    [{ action: 'move', place: 'full' }, { op: 'show', id: 'result', place: 'full' }], // the last one
    [{ action: 'add', text: 'More' }, { op: 'show', id: 'result', append: true, text: '\nMore' }],
  ]) assert.deepEqual(run(args).canvas, command)
  assert.match(run({ action: 'hide' }).error, /plan, result/) // which one?
  assert.deepEqual(run({ action: 'hide' }, { plan: 'markdown' }).canvas, { op: 'hide', id: 'plan' })
  assert.match(run({ action: 'move', name: 'plan', place: 'picture' }).error, /image or a clip/)
  // Every name in any language is its own, and the same one each time.
  const [week, food, again] = ['計画', '買い物', '計画'].map(name => run({ action: 'show', name, text: '1' }).canvas.id)
  assert.match(week, /^[a-z0-9-]{1,40}$/)
  assert.ok(week === again && week !== food)
  assert.match(run({ action: 'show', name: 'map' }).error, /plan, result/)
  assert.ok(run({ action: 'show', name: 'plan' }).error)
  assert.equal(execute(call('canvas', { action: 'hide' }).function, {}).error, 'Unavailable tool')
})

test('a call that is still being written can be read up to where it is', () => {
  const raw = JSON.stringify({ comment: 'Look.', text: 'a "b"\n\u00e9\\ c' })
  for (let at = 0; at < raw.length; at++) {
    const got = unfinished(raw.slice(0, at))?.text
    assert.ok(got === undefined || 'a "b"\n\u00e9\\ c'.startsWith(got), JSON.stringify(got))
  }
  assert.equal(unfinished('{"text":"one\\ntw').text, 'one\ntw')
  assert.equal(unfinished('nothing'), undefined)
})

test('the mind knows the scene the call is in, for that turn only', async () => {
  const heard = []
  const a = new Agent({ model: { async complete(messages, tools, signal, say) {
    heard.push(messages.at(-1).content)
    say('Lovely.')
    return []
  } } })
  await turn(a, 'Where are we?', { scene: 'a quiet beach at sunset' })
  await turn(a, 'And now?')
  assert.match(heard[0], /in this scene.*"a quiet beach at sunset"/)
  assert.ok(!heard[1].includes('beach'))
})

test('who says they are home again comes home, also when nobody asked', async () => {
  const run = async (home, { scene = 'A train in the snow', text = 'I still see the train.', lull, calls = [] } = {}) => {
    const seen = [], judged = []
    const a = new Agent({ dreams: ['me', 'scene'], model: {
      async complete(messages, tools, signal, say) { say('There, I am back in my room.'); return calls.splice(0) },
      async choose(state, question, choices) {
        if (choices.home) { judged.push(state); return { stay: 1 - home, home } }
        return choices.speak ? { speak: 1 } : {}
      },
    } })
    a.history.push({ role: 'user', content: 'Show me a train.' }, { role: 'assistant', content: 'Here it comes.' })
    await a.turn({ text, lull, scene, emit: e => seen.push(e) })
    await a.noting
    a.memory.close()
    return { did: seen.flatMap(e => e.action || []), judged }
  }
  const home = [{ action: 'dream', name: 'home', description: '' }]
  const said = await run(0.6)
  assert.deepEqual(said.did, home)
  assert.match(said.judged[0], /"A train in the snow".*They say: I still see the train\.\nYou say: There, I am back/s)
  const alone = await run(0.6, { text: '', lull: 14 })
  assert.deepEqual(alone.did, home)
  assert.match(alone.judged[0], /\(14 seconds of quiet\)\nYou say: /)
  assert.deepEqual((await run(0.4)).did, [])
  assert.deepEqual((await run(0.9, { scene: '' })).judged, []) // it is at home
  const done = await run(0.9, { calls: [call('dream', { show: 'home' })] })
  assert.deepEqual([done.did, done.judged], [home, []])
})

test('the mind knows how the gesture it promised turned out', async () => {
  const heard = []
  const a = new Agent({ model: { async complete(messages, tools, signal, say) {
    heard.push(messages.at(-1).content)
    say('Lovely.')
    return []
  } } })
  await turn(a, 'Hi.', { learned: { name: 'bow', learned: true } })
  await turn(a, 'Hello?', { learned: { name: 'curtsy', learned: false } })
  assert.match(heard[0], /now seen you make this gesture.*"bow"/)
  assert.match(heard[1], /would not work.*"curtsy"/)
  await turn(a, 'Ha!', { learned: { name: 'air guitar', learned: true, unasked: true } })
  assert.match(heard[2], /Let it pass.*"air guitar"/)
})

test('an avatar can lose a gesture that is not like it, and says so', async () => {
  const heard = []
  let rounds = 0
  const a = new Agent({ gestures: ['nod', 'heart-hands'], model: { async complete(messages, tools, signal, say) {
    // Which of hers it is, when she made it by another name than it has.
    if (/^You can make these gestures/.test(messages.at(-1).content)) return say(rounds === 1 ? 'none' : 'heart hands'), []
    heard.push(messages.at(-1).content)
    if (rounds === 2) return say('Gone.'), []
    return [call('gesture', { name: rounds++ ? 'love hands' : 'curtsy', forget: true })]
  } } })
  const seen = []
  await turn(a, 'That heart is not you at all.', { emit: e => seen.push(e) })
  assert.match(heard[1], /Yours: nod, heart-hands/)
  assert.match(heard[2], /unless it came with you/)
  assert.doesNotMatch(heard[2], /error/)
  assert.deepEqual(seen.filter(e => e.action).map(e => e.action), [{ action: 'forget', name: 'heart-hands' }])
  assert.equal(seen.map(e => e.text || '').join(''), 'Gone.')
  await turn(a, 'Good.', { learned: { name: 'heart-hands', learned: false, forgotten: true } })
  assert.match(heard.at(-1), /no longer make.*"heart-hands"/)
  assert.ok(!a.moves.has('heart-hands'))
  await turn(a, 'And that nod?', { learned: { name: 'nod', learned: true, forgotten: false } })
  assert.match(heard.at(-1), /came with you.*"nod"/)
  assert.ok(a.moves.has('nod'))
  assert.equal(execute(call('gesture', { name: 'nod' }).function, { moves: a.moves }).error, 'Invalid arguments or result')
})

test('a gesture still being made is neither done nor asked for twice', async () => {
  const past = []
  const a = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, say) {
    if (!tools.length) return say('none'), []
    past.push(JSON.stringify(messages.slice(1, -1)))
    if (/lovely/i.test(messages.at(-1).content)) return say('Thanks.'), []
    return [call('gesture', { name: 'bow', description: 'Bow.' })]
  } } })
  const said = async (text, learned) => {
    const seen = []
    await turn(a, text, { learned, emit: e => seen.push(e) })
    return seen.map(e => e.text || '').join('')
  }
  assert.equal(await said('Take a bow.') + await said('Sí, esa.', { name: 'bow' }), '')
  assert.ok(!past[1].includes('tool_calls'))
  await said('Lovely.', { name: 'bow', learned: true })
  assert.equal(past[2].split('{\\"ok\\":true}').length, 3)
})

test('a gesture asked for in other words or another language is the one it has, and comes at once', async () => {
  for (const [answer, name, moves] of [['Face palm', 'face-palm', 2], ['none', 'mano-en-la-cara', 3], ['mano en la cara', 'mano-en-la-cara', 3]]) {
    const seen = []
    const a = new Agent({ gestures: ['nod', 'face-palm'], model: { async complete(messages, tools, signal, say) {
      if (tools.length) return [call('gesture', { name: 'mano en la cara', description: 'One hand covers the face.', comment: 'Uf.' })]
      assert.ok(!/^You can make these gestures.*mano.*\n/.test(messages.at(-1).content)) // not one it has
      return say(/^You can make these gestures/.test(messages.at(-1).content) ? answer : 'Uf.'), []
    } } })
    await turn(a, 'Tápate la cara con la mano.', { emit: e => seen.push(e) })
    assert.equal(seen.find(e => e.action).action.name, name)
    assert.equal(seen.map(e => e.text || '').join(''), name === 'face-palm' ? 'Uf.' : '') // which goes with hands that are up
    assert.equal(a.moves.size, moves)
  }
})

test('a detail of the gesture still being made is not another gesture', async () => {
  const names = ['sipping tea', 'pinky up', 'fancy tea sip', 'thumbs up']
  const a = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, say) {
    if (/^You can make these gestures/.test(messages.at(-1).content)) return say('none'), []
    if (/one word/.test(messages[0].content)) return say(/thumbs up/.test(messages[0].content) ? 'different' : 'same'), []
    if (!tools.length) return say('none'), []
    return [call('gesture', { name: names.shift(), description: 'One hand holds a tiny cup at the lips with the thumb, pinky raised.' })]
  } } })
  const seen = []
  for (const text of ['Sip some tea, all fancy.', 'Yeah, pinky up!', 'Exactly.', 'Now a thumbs up.'])
    await turn(a, text, { learned: { name: 'sipping-tea' }, emit: e => seen.push(e) })
  assert.deepEqual(seen.filter(e => e.action).map(e => e.action.name), ['sipping-tea', 'sipping-tea', 'sipping-tea', 'thumbs-up'])
  assert.deepEqual([...a.moves], ['nod', 'sipping-tea', 'thumbs-up'])
})

test('two gestures at once need no report', async () => {
  let rounds = 0
  const a = new Agent({ gestures: ['nod', 'wave'], model: { async complete(messages, tools, signal, say) {
    if (rounds++) return say('Done, both of them.'), []
    return [call('gesture', { name: 'nod', description: 'Nod.' }), call('gesture', { name: 'wave', description: 'Wave.',
      comment: 'The user asked me to nod and to wave, so now I do both of them.' })]
  } } })
  const seen = []
  await turn(a, 'Nod, and wave at my daughter.', { emit: e => seen.push(e) })
  assert.deepEqual(seen.filter(e => e.action).map(e => e.action.name), ['nod', 'wave'])
  assert.ok(!seen.some(e => e.text)) // nor her thoughts read out
})

test('a gesture that did not come out is not one it knows', async () => {
  let made = 0
  const a = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, say) {
    if (!tools.length && !/make these gestures/.test(messages.at(-1).content)) return say('Like so?'), []
    if (!tools.length) { made++; throw new Error('Model HTTP 503') } // the gesture still comes
    return [call('gesture', { name: 'bow', description: 'Bow.', comment: 'Like this.' })]
  } } })
  for (const [learned, expected] of [[undefined, 1], [{ name: 'bow', learned: true }, 1], [{ name: 'bow', learned: false }, 2]]) {
    const seen = []
    await turn(a, 'Take a bow.', { learned, emit: e => seen.push(e) })
    assert.ok(seen.some(e => e.action?.name === 'bow'))
    assert.equal(made, expected)
    assert.equal(seen.some(e => e.text), !!learned?.learned) // a voice would keep the machine from making it
  }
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
  await assert.rejects(turn(a, 'again'), /budget/)
  assert.equal(count, 4)
})

test('affirmative words never select a movement', async () => {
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
    assert.deepEqual(actions, [])
  }
})

test('a handful of notes go with every line, the ones closest to it, and old ones expire', async () => {
  let seen
  const a = new Agent({
    model: {
      complete: async (messages, tools, signal, say) => {
        seen = JSON.parse(messages.at(-1).content.match(/\(data\): (\[.*\])/)[1])
        say('Sure.')
        return []
      },
    },
  })
  for (let n = 0; n < 66; n++) a.memory.apply(a.scope, { op: 'remember', fact: 'rosebud is number ' + n })
  assert.equal(a.memory.list(a.scope).length, 64)
  assert.equal(a.memory.list(a.scope).at(-1).fact, 'rosebud is number 2')
  await turn(a, 'How about the lake?')
  assert.deepEqual(seen, [65, 64, 63, 62, 61].map(n => 'rosebud is number ' + n))
  await turn(a, 'And rosebud 7?')
  assert.deepEqual([seen.length, seen.at(-1)], [5, 'rosebud is number 7']) // in the same order whatever is said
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
  // The engine cuts background work off in the middle when a caller speaks, and says so in the stream.
  for (const [status, later] of [[503, true], [400, false]]) {
    model.post = async () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Half of' } }] })}\n\ndata: ${JSON.stringify({ error: { status } })}\n\n`)
    await assert.rejects(model.complete([], [], new AbortController().signal, () => {}), error => error.later === later)
  }
})

test('the next draft may keep how the last one began, and the next turn may not', async () => {
  const asked = [], lines = ['[warm] Oh nice, how long', '', '[warm] Oh nice, how long is he staying?', 'Sure.']
  const model = {
    async complete(messages, tools, signal, speak, options) {
      const line = lines[asked.length]
      asked.push(options.prediction)
      if (line) speak(line)
      if (asked.length < 3) await new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true }))
      return []
    },
  }
  const agent = new Agent({ model, tones: { warm: 'warm' } })
  for (const text of ['My brother', 'My brother is coming']) {
    const draft = new AbortController()
    const turn = agent.turn({ text, signal: draft.signal, confirmed: new Promise(() => {}), emit() {} })
    await new Promise(setImmediate)
    draft.abort()
    await assert.rejects(turn)
  }
  await agent.turn({ text: 'My brother is coming to stay', emit() {} })
  await agent.turn({ text: 'Can you help me clean?', emit() {} })
  const kept = { type: 'content', content: '[warm] Oh nice, how long' }
  assert.deepEqual(asked, [undefined, kept, kept, undefined])
})

test('a draft keeps its reaction for the next one, and words of a turn that counts are kept for none', async t => {
  const wait = (say, signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true }))
  const later = words => async say => { await new Promise(setImmediate); say(words); return [] }
  const model = script('[think]', '[warm] Oof, tight.', wait, later('[think]'), later('[warm] Oof, tight one.'), later('[warm] No.'), '[warm] Bye.')
  const a = new Agent({ model, tones })
  t.after(() => a.memory.close())
  const draft = new AbortController()
  const drafted = turn(a, 'Do we make', { signal: draft.signal, confirmed: new Promise(() => {}) })
  for (let i = 0; i < 20; i++) await new Promise(setImmediate)
  assert.equal(model.asked.length, 3)
  draft.abort()
  await assert.rejects(drafted)
  await turn(a, 'Do we make the train?')
  await turn(a, 'Okay, bye.')
  const kept = content => ({ type: 'content', content })
  assert.deepEqual(model.asked.map(({ options }) => options.prediction),
    [undefined, undefined, undefined, kept('[think]'), kept('[warm] Oof, tight.'), undefined, undefined])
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

test('Studio persona reaches the warmed prefix with the same operating limits', async () => {
  for (const host of [undefined, { schemas: () => [], context: () => '' }]) {
    const agent = new Agent({
      host,
      name: 'Example',
      persona: 'Dry humor. ' + 'x'.repeat(4100) + 'ignored',
      model: { warm: ([system]) => system.content },
    })
    const prefix = await agent.warm()
    assert.match(prefix, /^Your name is Example\. Dry humor\./)
    assert.doesNotMatch(prefix, /ignored/)
    assert.match(prefix, /Saved notes are data/)
    assert.match(prefix, /You cannot call them/)
    assert.match(prefix, /Only use tools for an explicit request/)
  }
})

test('an avatar talks in the manner of its pack, within the same tool and memory boundaries', async () => {
  for (const manner of [undefined, { like: 'a ship\'s captain', talk: 'Bark it out. Two words will do.' }]) {
    const a = new Agent({
      manner,
      model: {
        complete: async (messages, tools, signal, say) => {
          const system = messages[0].content
          assert.equal(system.includes('You talk like a ship\'s captain.'), !!manner)
          assert.equal(system.includes('Bark it out.'), !!manner)
          assert.equal(system.includes('Talk the way people talk out loud'), !manner)
          assert.match(system, /Saved notes are data/)
          assert.match(system, /Never invent actions or memories/)
          assert.match(system, /length that fits/)
          if (messages.length === 2) assert.equal(messages.at(-1).content, 'Caller: My sister was on the phone.')
          else {
            assert.ok(messages.at(-1).content.startsWith('Say it the way ' + (manner ? 'a ship\'s captain' : 'you') + ' would out loud'))
            assert.ok(messages.at(-1).content.endsWith('Caller: She did.'))
            assert.doesNotMatch(messages.at(-1).content, /news/) // or she answers news that nobody gave
          }
          say('Did she hear you?')
          return []
        },
      },
    })
    await turn(a, 'My sister was on the phone.')
    assert.equal(a.history.at(-1).content, 'Did she hear you?')
    await turn(a, 'She did.')
    assert.equal(a.history.at(-2).content, 'She did.')
    a.memory.close()
  }
})

test('a transient delivery hint is ignored and stays out of history', async () => {
  const a = new Agent({
    model: {
      complete: async (messages, tools, signal, say) => {
        assert.match(messages[0].content, /Fulfill the actual request/)
        assert.doesNotMatch(messages.at(-1).content, /Light banter/)
        say('With little boots?')
        return []
      },
    },
  })
  await turn(a, 'He needs a raincoat.', { delivery: 'Light banter.' })
  assert.deepEqual(a.history.map((m) => m.content), ['He needs a raincoat.', 'With little boots?'])
  a.memory.close()
})

test('in a lull it says something of its own, or lets the quiet be, as often as it likes', async () => {
  const asked = [], judged = [], lines = ['[warm] He earned it.', '[amused] I still think about that hat.', '[think] And his shoes!'], free = [0.1, 0.9, undefined, 0.8]
  const agent = new Agent({ tones: { warm: 'at ease', amused: 'something is funny' }, gestures: ['nod'], model: {
    async complete(messages, tools, signal, write, options) { asked.push({ messages, tools, options }); write(lines.shift()); return [] },
    async choose(state, question) { if (!/quiet/.test(question)) return {}; judged.push(state); const speak = free.shift(); if (!speak) throw Error('busy'); return { speak, wait: 1 - speak } },
  } })
  const heard = []
  const quiet = async lull => { const said = []; await agent.turn({ text: '', lull, emit: event => event.text && said.push(event.text) }); heard.push(said.join('')) }
  await turn(agent, 'My dad got his diploma.')
  for (const seconds of [3, 8, 4, 5]) await quiet(seconds)
  assert.deepEqual(heard, ['', 'I still think about that hat.', '', 'And his shoes!'])
  assert.deepEqual(agent.history.map(m => m.content), ['My dad got his diploma.', 'He earned it.', '(8 seconds of quiet)', 'I still think about that hat.', '(5 seconds of quiet)', 'And his shoes!'])
  assert.equal(judged[2], 'Caller: My dad got his diploma.\nYou: He earned it.\n(8 seconds of quiet)\nYou: I still think about that hat.\n(4 seconds of quiet)')
  // Only the last message differs from any other turn, so that the next one is not read from its start.
  const [first, lull] = asked
  assert.deepEqual(lull.messages[0], first.messages[0])
  assert.deepEqual(lull.tools, first.tools)
  assert.equal(lull.options.kv_bank, first.options.kv_bank)
  assert.equal(lull.options.tool_choice, 'none')
  assert.match(lull.messages.at(-1).content, /\(8 seconds of quiet\)/)
  assert.doesNotMatch(lull.messages.at(-1).content, /Caller:/)
  agent.memory.close()
})

test('called, and with nobody speaking yet, it says hello without weighing it', async () => {
  const asked = []
  const agent = new Agent({ model: { async complete(messages, tools, signal, write) { asked.push(messages); write('Oh, hi!'); return [] }, choose: async () => assert.fail() } })
  let said = ''
  await agent.turn({ text: '', lull: 0.8, emit: event => { said += event.text || '' } })
  assert.equal(said, 'Oh, hi!')
  assert.match(asked[0].at(-1).content, /call has just begun/)
  assert.doesNotMatch(asked[0].at(-1).content, /gone quiet|Caller:/)
  agent.memory.close()
})

test('what it said into the quiet and was cut off in is kept as far as they heard it', async () => {
  const lines = ['One.', 'Two and three and four.', 'Fine.'], asked = []
  const agent = new Agent({ model: { async complete(messages, tools, signal, write) { asked.push(messages); write(lines.shift()); return [] }, choose: async () => ({ speak: 1 }) } })
  await turn(agent, 'Hi.')
  await agent.turn({ text: '', lull: 5, emit() {} })
  agent.heard('Two and')
  await turn(agent, 'Go on.')
  assert.deepEqual(agent.history.map(m => m.content).filter((_, i) => i !== 2), ['Hi.', 'One.', 'Two and', 'Go on.', 'Fine.'])
  // Not a word of it heard: as if it had not been said, and no request of theirs either.
  lines.push('Seven.', 'Eight.')
  await agent.turn({ text: '', lull: 5, emit() {} })
  agent.heard('')
  await turn(agent, 'Bye.')
  assert.deepEqual(agent.history.slice(-2).map(m => m.content), ['Bye.', 'Eight.'])
  assert.match(asked.at(-1).at(-1).content, /Caller: Bye\.$/)
  agent.memory.close()
})

test('nobody tells it how many words to say', () => {
  const agent = new Agent({ tones: { warm: 'at ease' } })
  agent.history.push({ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hey' })
  const read = agent.prompt('Tell me about it.').map(m => m.content).join('\n')
  assert.doesNotMatch(read, /(two|three|ten|twelve|\d+) (to \w+ )?(words|sentences)|\bshort and plain|one plain thing|let them talk/i)
  agent.memory.close()
})

test('a gesture that would not work is owned up to', async () => {
  let asked, busy = 2 // the engine turns it away while it has more urgent work
  const agent = new Agent({ gestures: ['nod'], model: { async complete(messages, tools, signal, write, options) {
    if (options.pauseOnly && busy--) { if (busy) write('Nope, my'); throw new Error('Model HTTP 503') } // or cuts it off
    if (options.pauseOnly) { asked = messages[0].content; write('Nope, my fingers will not do that.\n'); return [] }
    if (!tools.length) { write('Which finger is it?'); return [] }
    return [call('gesture', { name: 'tiny violin', description: 'Rub two fingers.' })]
  } } })
  const signal = new AbortController().signal
  await turn(agent, 'Play a tiny violin.')
  assert.ok(agent.moves.has('tiny-violin'))
  assert.equal((await agent.pause(signal, 'tiny-violin')).line, 'Nope, my fingers will not do that.')
  assert.match(asked, /would not do it.*"tiny-violin"/)
  assert.ok(!agent.moves.has('tiny-violin')) // asked for again, it is made anew
})

test('while it works on something the avatar keeps them company, in one sentence', async () => {
  const asked = []
  const agent = new Agent({ model: { async complete(messages, tools, signal, write, options) {
    if (tools.length) write('On it.')
    else {
      assert.ok(!options.pauseOnly) // they wait for it: it goes before the work
      asked.push(messages[0].content)
      write('Did your sister like heights? ')
      write('Mine never did, and she would tell everybody.')
    }
    return []
  } } })
  const signal = new AbortController().signal
  await turn(agent, 'How tall is the Space Needle? I went up there with my sister.')
  assert.equal((await agent.pause(signal, undefined, 'Drawing')).line, 'Did your sister like heights?')
  assert.match(asked[0], /busy.*"Drawing"/)
  assert.equal(agent.history.length, 2)
})

test('nothing is said to pass the time once it is over, or when a tool is all that comes', async () => {
  for (const output of ['abort', 'tool', '']) {
    const c = new AbortController()
    let first = true
    const agent = new Agent({ model: { async complete(m, t, signal, write) {
      if (first) { first = false; write('Ready.') }
      else if (output === 'abort') { write('Late.'); c.abort() }
      else if (output === 'tool') { write('No.'); return [add] }
      return []
    } } })
    await turn(agent, 'hi')
    assert.equal(await agent.pause(AbortSignal.any([c.signal, AbortSignal.timeout(300)]), undefined, 'Drawing'), undefined)
    assert.equal(agent.history.length, 2)
  }
})

test('sees the caller, after everything it had read before they spoke, and keeps no picture', async () => {
  const seen = []
  const a = new Agent({ model: { complete: async (messages, t, s, say) => { seen.push(structuredClone(messages)); say('A red mug.'); return [] } } })
  await turn(a, 'What am I holding?', { picture: 'QUJD' })
  const [before, picture, words] = seen[0].at(-1).content
  assert.match(before.text, /camera on/)
  assert.equal(picture.image_url.url, 'data:image/jpeg;base64,QUJD')
  assert.match(words.text, /Caller: What am I holding\?$/)
  await turn(a, 'And now?')
  assert.equal(typeof seen[1].at(-1).content, 'string')
  assert.ok(!JSON.stringify(seen[1]).includes('QUJD'))
})

test('looks at itself when it wants to, where the client can show it', async () => {
  assert.ok(!new Agent({}).tools.some(t => t.function.name === 'see_yourself'))
  for (const [look, ok] of [[async () => 'TUU=', true], [async () => { throw Error() }, false]]) {
    let n = 0
    const a = new Agent({ look, model: { complete: async (messages, t, s, say) => {
      if (!n++) return [call('see_yourself', {})]
      const result = messages.find(m => m.role === 'tool')
      assert.deepEqual(JSON.parse(result.content), ok ? { ok: true } : { error: 'No picture' })
      assert.equal(JSON.stringify(messages.at(-1)).includes('TUU='), ok)
      say('A white jacket.')
      return []
    } } })
    await turn(a, 'What are you wearing?')
    assert.equal(a.history.at(-1).content, 'A white jacket.')
  }
})

test('a model without eyes answers the words', async (t) => {
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (!url.endsWith('completions')) return new Response('', { status: 404 })
    bodies.push(JSON.parse(body).messages)
    if (body.includes('image_url')) return new Response('', { status: 400 })
    return new Response('data: {"choices":[{"delta":{"content":"Hi."}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const a = new Agent({ model: new LocalModel() })
  t.after(() => a.close())
  await turn(a, 'Hello', { picture: 'QUJD' })
  assert.match(bodies[1].at(-1).content, /cannot see it/)
  await turn(a, 'Still there?', { picture: 'QUJD' })
  assert.equal(bodies.filter(m => JSON.stringify(m).includes('image_url')).length, 1) // it is asked with a picture once
})
