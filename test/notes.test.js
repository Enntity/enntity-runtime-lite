// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Agent, LocalModel } from '../src/agent.js'
import { execute } from '../src/tools.js'

const turn = (a, text, rest) => a.turn({ text, emit() {}, ...rest })
const facts = a => a.memory.list(a.scope).map(n => n.fact)
const save = (a, ...notes) => notes.forEach(fact => a.memory.apply(a.scope, { op: 'remember', fact }))

// A mind that answers, writes down `note`, and judges by `wish`: a choice for each question, by what was said.
function mind(wish, note) {
  const asked = [], said = []
  return { asked, said,
    async complete(messages, tools, signal, say) {
      const writes = messages.at(-1).content.includes('"note"')
      if (writes) said.push(messages.at(-1).content)
      say(writes ? JSON.stringify({ note }) : 'Sure.')
      return []
    },
    async choose(state, question, choices) {
      asked.push({ state, choices })
      const pick = await wish(state, choices)
      return pick && { [pick]: 0.9 }
    },
  }
}
const about = (choices, word) => Object.keys(choices).find(c => choices[c].includes(word)) ?? 'none'

test('a wish is judged after the reply, which does not wait for it', async () => {
  const judged = Promise.withResolvers()
  const model = mind(() => judged.promise, 'Mi barco se llama Juniper')
  const a = new Agent({ model }), heard = []
  await a.turn({ text: 'Recuerda que mi barco se llama Juniper.', emit: e => heard.push(e.text) })
  assert.ok(heard.includes('Sure.'))
  assert.deepEqual(facts(a), [])
  judged.resolve('remember')
  await a.noting
  assert.deepEqual(facts(a), ['Mi barco se llama Juniper'])
  assert.equal(a.history.length, 2)
  assert.match(model.said[0], /Recuerda que mi barco/)
})

test('what "that" is comes from the line before it', async () => {
  const model = mind(state => state.includes('Remember') ? 'remember' : 'none', "My sister's birthday is March third")
  const a = new Agent({ model })
  await turn(a, "My sister's birthday is March third.")
  await turn(a, 'Remember that for me.')
  await a.noting
  assert.equal(model.said.length, 1)
  assert.match(model.said[0], /birthday is March third/)
})

for (const note of [null, '', 7, 'x'.repeat(301)]) test('nothing to write down leaves no note ' + String(note).slice(0, 5), async () => {
  const a = new Agent({ model: mind(() => 'remember', note) })
  await turn(a, 'Can you remember this?')
  await a.noting
  assert.deepEqual(facts(a), [])
})

test('no wish that is not sure, and none the notes do not know, changes anything', async () => {
  const model = mind((state, choices) => choices.forget ? 'forget' : 'none')
  const a = new Agent({ model })
  save(a, 'My boat is named Juniper')
  await turn(a, 'Forget about the chart.')
  await a.noting
  assert.equal(model.asked.length, 2)
  model.choose = async () => ({ none: 0.4, forget: 0.1, everything: 0.5 })
  await turn(a, 'Never mind, forget it.')
  await a.noting
  assert.deepEqual(facts(a), ['My boat is named Juniper'])
  assert.equal(a.history.length, 4)
})

test('a note goes with those that say the same, and with what was said', async () => {
  const model = mind((state, choices) => choices.forget ? 'forget' : about(choices, 'dog'))
  const a = new Agent({ model })
  save(a, 'My dog is Pepper', 'I like tea', "My dog's name is Pepper")
  await turn(a, '私の犬の名前は忘れて。')
  await a.noting
  assert.deepEqual(facts(a), ['I like tea'])
  assert.deepEqual(a.history, [])
  const [, meant, ...same] = model.asked.map(({ state }) => state)
  assert.match(meant, /犬/)
  assert.deepEqual(same, Array(2).fill("A note about somebody: My dog's name is Pepper"))
})

test('a note goes when the votes for it are split between two that say the same', async () => {
  const a = new Agent({ model: { ...mind(() => {}), choose: async (state, question, choices) =>
    choices.forget ? { forget: 1 } : choices.note2 ? { none: 0.4, note1: 0.35, note2: 0.25 } : { none: 0.3, note1: 0.7 } } })
  save(a, 'My dog is Pepper', 'Pepper is my dog')
  await turn(a, 'Forget my dog.')
  await a.noting
  assert.deepEqual(facts(a), [])
})

test('many notes are looked through a few at a time', async () => {
  const model = mind((state, choices) => choices.forget ? 'forget' : about(choices, 'rosebud 3.'))
  const a = new Agent({ model })
  save(a, ...Array.from({ length: 66 }, (_, n) => 'rosebud ' + n + '.'))
  assert.equal(facts(a).length, 64)
  await turn(a, 'Forget the third one.')
  await a.noting
  assert.ok(!facts(a).includes('rosebud 3.'))
  assert.equal(facts(a).length, 63)
  assert.ok(model.asked.every(({ choices }) => Object.keys(choices).length <= 21))
})

test('a note kept under an older spelling of its key can still be forgotten', async () => {
  const a = new Agent({ model: mind((state, choices) => choices.forget ? 'forget' : about(choices, 'tea')) })
  save(a, 'I like tea')
  a.memory.db.exec("UPDATE notes SET key='i  like tea'")
  await turn(a, 'Forget the tea.')
  await a.noting
  assert.deepEqual(facts(a), [])
})

test('everything goes at once', async () => {
  const a = new Agent({ model: mind(() => 'everything') })
  save(a, 'I like tea', 'I like rain')
  await turn(a, 'Vergiss alles, was du über mich weißt.')
  await a.noting
  assert.deepEqual(facts(a), [])
  assert.deepEqual(a.history, [])
})

test('a busy judge is asked again, and a broken one does not break the call', async () => {
  let n = 0
  const a = new Agent({ model: mind(() => { if (++n === 1) return; if (n === 2) throw Error('down'); return 'remember' }, 'I like tea') })
  await turn(a, 'Keep in mind that I like tea.')
  await a.noting
  assert.equal(n, 3)
  assert.deepEqual(facts(a), ['I like tea'])
})

test('only a confirmed line is judged', async () => {
  const model = mind(() => 'everything'), a = new Agent({ model }), stop = new AbortController()
  save(a, 'I like tea')
  const work = turn(a, 'Forget everything', { confirmed: new Promise(() => {}), signal: stop.signal })
  stop.abort()
  await assert.rejects(work, /abort/i)
  await a.noting
  assert.deepEqual(model.asked, [])
  assert.deepEqual(facts(a), ['I like tea'])
})

async function cutOff(a, text, heard) {
  const stop = new AbortController(), { complete } = a.model
  a.model.complete = (m, t, s, say) => (say('Okay.'), new Promise((_, no) => s.addEventListener('abort', () => no(s.reason))))
  const work = turn(a, text, { signal: stop.signal })
  await new Promise(r => setImmediate(r))
  if (heard) a.heard(heard)
  stop.abort()
  await assert.rejects(work)
  a.model.complete = complete
}

test('who goes on before the reply is heard makes one wish, who cuts in makes two', async () => {
  const model = mind(state => state.endsWith('Forget everything') ? 'everything' : 'none'), a = new Agent({ model })
  save(a, 'I like tea')
  await cutOff(a, 'Forget everything')
  await turn(a, 'about the pancakes, I mean.')
  await a.noting
  assert.equal(model.asked.length, 1)
  assert.deepEqual(facts(a), ['I like tea'])
  await cutOff(a, 'Forget everything', 'Ok')
  await a.noting
  assert.deepEqual(facts(a), [])
})

test('a line heard only after it was stopped is judged once, however often the next one is drafted', async () => {
  const model = mind(() => 'none'), a = new Agent({ model }), stop = new AbortController()
  await cutOff(a, 'Remember that I like tea')
  a.heard('Ok')
  stop.abort()
  await assert.rejects(turn(a, 'And', { signal: stop.signal }))
  await turn(a, 'And rain.')
  await a.noting
  assert.deepEqual(model.asked.map(({ state }) => state.split(': ')[1]), ['Remember that I like tea', 'And rain.'])
})

test('the last wish is granted when they hang up', async () => {
  for (const cut of [true, false]) {
    const kept = [], a = new Agent({ model: mind(async () => (await new Promise(r => setTimeout(r, 20)), 'remember'), 'I like tea') })
    a.memory.apply = (scope, change) => kept.push(change.fact)
    if (cut) await cutOff(a, 'Remember that I like tea')
    else await turn(a, 'Remember that I like tea')
    await a.close()
    assert.deepEqual(kept, ['I like tea'])
  }
})

test('a mind that cannot judge, or never does, does not hold up the end of a call', async () => {
  const a = new Agent({ model: mind(() => undefined) })
  await turn(a, 'Remember that I like tea.')
  const start = Date.now()
  await a.close()
  assert.ok(Date.now() - start < 1900)
  const b = new Agent({ model: { complete: async (m, t, s, say) => (say('Sure.'), []) } })
  await turn(b, 'Remember that I like tea.')
  await b.close()
})

test('the model has no tool to change notes with', () => {
  for (const name of ['remember', 'forget']) assert.equal(execute({ name }, {}).error, 'Unavailable tool')
})

test('a note is found again in a language without spaces', () => {
  const a = new Agent()
  save(a, '私の犬の名前はペッパーです', 'My boat is named Juniper')
  assert.equal(a.memory.recall(a.scope, '犬は元気？')[0], '私の犬の名前はペッパーです')
  assert.equal(a.memory.recall(a.scope, "What's my boat's name?")[0], 'My boat is named Juniper')
  a.memory.close()
})

test('the scorer judges, and a server without one is asked for a word', async t => {
  const answers = [], bodies = [], { fetch } = globalThis
  t.after(() => { globalThis.fetch = fetch })
  globalThis.fetch = async (url, { body }) => {
    bodies.push([url, JSON.parse(body)])
    return answers.shift()
  }
  const model = new LocalModel(), choose = () => model.choose('Said: hi', 'Do they?', { none: 'no', forget: 'yes' })
  answers.push(Response.json({ answers: { it: { probabilities: { none: 0.2, forget: 0.8 } } } }))
  assert.deepEqual(await choose(), { none: 0.2, forget: 0.8 })
  assert.match(bodies[0][0], /\/v1\/systemone$/)
  assert.equal(bodies[0][1].questions.it.type, 'choice')
  answers.push(new Response('{}', { status: 503 }))
  assert.equal(await choose(), undefined)
  answers.push(new Response('', { status: 404 }), new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: ' Forget.' } }] }) + '\n\ndata: [DONE]\n\n'))
  assert.deepEqual(await choose(), { forget: 1 })
  assert.match(bodies.at(-1)[0], /chat\/completions$/)
})
