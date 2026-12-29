// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Agent, Memory } from '../src/agent.js'
import { CallContext } from '../src/conversation.js'

const run = (a, text, rest) => a.turn({ text, emit: () => {}, ...rest })
const pair = (text, response) => [{ role: 'user', content: text }, { role: 'assistant', content: response }]

test('same bounded budget for any wording without a preliminary model request', async t => {
  const requests = []
  const agent = new Agent({ maxThinkingTokens: 6, model: {
    async warm(m, tools, signal, options) { requests.push(options) },
    async complete(messages, tools, signal, speak, options) {
      requests.push(options)
      speak('I would try a smaller version first.')
      return []
    },
  } })
  t.after(() => agent.memory.close())
  await agent.warm()
  for (const s of ['Guess what happened!', 'Which would you choose?', 'How could we do that without a car?'])
    await run(agent, s)
  assert.equal(requests.length, 4)
  assert.ok(requests.every(r => r.reasoning_effort === 'low'))
  assert.deepEqual(requests.map(r => r.thinking_token_budget), [0, 6, 6, 6])
  assert.throws(() => new Agent({ maxThinkingTokens: 500 }), RangeError)
})

test('a draft starts before commit and cancellation leaves no recall or note', async t => {
  const started = Promise.withResolvers()
  const controller = new AbortController()
  const a = new Agent({ model: { async complete(m, tools, signal, say) {
    started.resolve()
    say('A tentative answer.')
    return []
  } } })
  t.after(() => a.memory.close())
  const work = run(a, 'Which bluebird?', {
    confirmed: new Promise(() => {}), signal: controller.signal,
  })
  await started.promise
  controller.abort()
  await assert.rejects(work, /abort/i)
  assert.deepEqual(a.history, [])
  assert.deepEqual(a.context.recall('bluebird'), [])
  assert.deepEqual(a.memory.list(a.scope), [])
})

test('retired pairs are bounded, relevant and remain in their original roles', () => {
  const context = new CallContext()
  context.retain(pair('Superseded detail', 'Sure'))
  for (let i = 0; i < 36; i++) context.retain(pair('Travel ' + i, 'Option ' + i))
  assert.deepEqual(context.recall('Superseded'), [])
  assert.deepEqual(context.recall('What was the first thing?'), [])
  assert.deepEqual(context.recall('Travel'), []) // what is in all of them says nothing about any
  assert.deepEqual(context.recall('Travel 34 or 35'), [...pair('Travel 34', 'Option 34'), ...pair('Travel 35', 'Option 35')])
  context.retain(pair('A'.repeat(4096), 'Detail'))
  assert.deepEqual(context.recall('Detail'), [])
})

test('the words that keep coming up say nothing, whatever the language', () => {
  for (const [filler, telling, question] of [['las cosas de la casa', 'las nueces me dan alergia', '¿qué tal las nueces?'],
    ['the things in the house', 'the nuts make me ill', 'what about the nuts?'], ['家の話です', '木の実のアレルギーです', '木の実は？']]) {
    const context = new CallContext()
    context.retain(pair(telling, 'ok'))
    for (let i = 0; i < 12; i++) context.retain(pair(filler + ' ' + 'abcdefghijkl'[i].repeat(4), 'ok'))
    assert.deepEqual(context.recall(question, pair(filler, 'ok')), pair(telling, 'ok'))
    assert.deepEqual(context.recall(filler, pair(filler, 'ok')), [])
  }
})

test('a call can use an older constraint, but a fresh call on the same notebook cannot', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'lite-scope-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  let seen
  function open() {
    return new Agent({
      profile: 'a'.repeat(64), avatar: 'sample', memory: new Memory(join(folder, 'notes.db')),
      model: { async complete(messages, tools, signal, speak) {
        seen = messages
        speak('Tell me more.')
        return []
      } },
    })
  }
  const a = open()
  await run(a, 'The greenhouse closes at noon.', { delivery: 'Transient cue.' })
  for (let i = 0; i < 13; i++) await run(a, 'Next stop ' + i)
  assert.ok(!JSON.stringify(a.history).includes('noon'))
  await run(a, 'When does the greenhouse close?')
  // It does not move what was read already, so the reply is not held up.
  assert.equal(seen[1].content, 'Next stop ' + (13 - a.history.length / 2 + 1))
  assert.ok(seen.at(-1).content.includes('Said earlier in this call (data): ' + JSON.stringify(pair('The greenhouse closes at noon.', 'Tell me more.'))))
  assert.doesNotMatch(JSON.stringify(seen), /Transient cue/)
  assert.deepEqual(a.memory.list(a.scope), [])
  const b = open()
  await run(b, 'When does the greenhouse close?')
  assert.doesNotMatch(JSON.stringify(seen), /noon/)
  b.memory.close()
  a.model.choose = async () => ({ everything: 1 })
  await run(a, 'Forget everything.')
  await a.noting
  assert.deepEqual(a.context.recall('greenhouse'), [])
  assert.deepEqual(a.history, [])
  a.memory.close()
})

test('tool rounds keep the real result and do not repeat deliberation', async t => {
  const steps = []
  const a = new Agent({ maxThinkingTokens: 6, model: { async complete(messages, tools, signal, say, options) {
    steps.push(options.thinking_token_budget)
    if (steps.length === 1) return [{ type: 'function', id: 'a', function: {
      name: 'calculate', arguments: JSON.stringify({ operation: 'multiply', a: 6, b: 9 }),
    } }]
    assert.equal(messages.at(-1).role, 'tool')
    assert.equal(JSON.parse(messages.at(-1).content).value, 54)
    say('Fifty-four.')
    return []
  } } })
  t.after(() => a.memory.close())
  await run(a, 'How could we seat six groups of nine?')
  assert.deepEqual(steps, [6, 0])
  assert.equal(a.history.at(-1).content, 'Fifty-four.')
})

test('a reply starts without silent thinking', async t => {
  const a = new Agent({ model: {
    async complete(messages, tools, signal, say, options) {
      assert.equal(options.skip_thinking, true)
      assert.equal(messages.at(-1).content, 'Caller: Which route would you pick?')
      say('I would take the train for the view.')
      return []
    },
  } })
  t.after(() => a.memory.close())
  await run(a, 'Which route would you pick?')
})

test('a tool continuation cannot repeat its streamed opening or drop a new sentence', async t => {
  const opening = 'I have an idea.'
  for (const [chunks, expected] of [
    [[' I have', ' an idea.'], opening],
    [['I have an idea. So ', 'does she.'], opening + ' So does she.'],
    [['I have', ' another idea.'], opening + ' I have another idea.'],
    [['I have'], opening + ' I have'],
  ]) {
    let heard = ''
    const a = new Agent({ model: { async complete(messages, tools, signal, say) {
      if (messages.at(-1).role === 'tool') {
        for (const s of chunks) say(s)
        return []
      }
      say(opening)
      assert.equal(heard, opening)
      return [{ type: 'function', id: 'a', function: {
        name: 'calculate', arguments: JSON.stringify({ operation: 'multiply', a: 6, b: 9 }),
      } }]
    } } })
    t.after(() => a.memory.close())
    await run(a, 'What do you think?', { emit: e => { heard += e.text || '' } })
    assert.equal(heard, expected)
    assert.equal(a.history.at(-1).content, expected)
  }
})
