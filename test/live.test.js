import test from 'node:test'
import assert from 'node:assert/strict'
import { Agent, LocalModel } from '../src/agent.js'
import { ToolHost, chartFacts } from '../src/host.js'

const signal = new AbortController().signal
const call = (name, args) => ({ name, arguments: JSON.stringify(args) })

// A model that says a line and then either finishes or goes on until it is stopped.
function talker(lines) {
  const seen = []
  return { seen, async complete(m, t, s, say) {
    seen.push(m)
    const [line, holds] = [].concat(lines[seen.length - 1] ?? 'Yes.')
    say(line)
    if (holds) await new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)))
    return []
  } }
}
async function cutOff(a, text, confirmed) {
  const ctrl = new AbortController()
  const pending = a.turn({ text, signal: ctrl.signal, confirmed, emit() {} })
  await new Promise(r => setImmediate(r))
  ctrl.abort()
  await assert.rejects(pending)
}

for (const committed of [true, false]) test('words of a caller who goes on before hearing anything are one request ' + committed, async () => {
  const model = talker([['Unheard words.', true], 'Only in a dive.'])
  const a = new Agent({ model })
  await cutOff(a, 'A falcon is faster than a train.', committed ? undefined : new Promise(() => {}))
  assert.deepEqual(a.history, [])
  await a.turn({ text: 'Is that true?', emit() {} })
  assert.equal(model.seen[1].at(-1).content.includes('Caller: A falcon is faster than a train.\nIs that true?'), committed)
  assert.equal(a.history[0].content.includes('falcon'), committed)
  assert.ok(!JSON.stringify([a.history, model.seen[1]]).includes('Unheard'))
  assert.ok(!model.seen[1].at(-1).content.includes('cut off'))
})

for (const finished of [true, false]) test('a reply that was cut off is remembered as far as it was heard, finished=' + finished, async () => {
  const model = talker([['Her name was Sable, and she was old enough to remember the sea.', !finished], 'So one morning she flew.', 'Yes.'])
  const a = new Agent({ model })
  if (finished) await a.turn({ text: 'Tell me a story.', emit() {} })
  else await cutOff(a, 'Tell me a story.')
  a.heard('Her name was Sable, and')
  await a.turn({ text: 'Go on.', emit() {} })
  const [, asked, said, now] = model.seen[1]
  assert.deepEqual([asked, said], [{ role: 'user', content: 'Tell me a story.' }, { role: 'assistant', content: 'Her name was Sable, and' }])
  assert.match(now.content, /cut off/)
  assert.ok(!JSON.stringify(model.seen[1]).includes('the sea'))
  await a.turn({ text: 'Nice.', emit() {} })
  assert.deepEqual(a.history.map(m => m.content), ['Tell me a story.', 'Her name was Sable, and', 'Go on.', 'So one morning she flew.', 'Nice.', 'Yes.'])
  assert.ok(!model.seen[2].at(-1).content.includes('cut off'))
})

test('cut off twice, both beginnings are remembered', async () => {
  const model = talker([['One long line.', true], ['Two long lines.', true], 'Three.'])
  const a = new Agent({ model })
  await cutOff(a, 'First.'); a.heard('One')
  await cutOff(a, 'Second.'); a.heard('Two')
  await a.turn({ text: 'Third.', emit() {} })
  assert.deepEqual(a.history.map(m => m.content), ['First.', 'One', 'Second.', 'Two', 'Third.', 'Three.'])
})

test('only what the caller says is read into what the call remembers', async t => {
  const banks = []
  t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
    if (!url.includes('/chat/')) return new Response('', { status: 503 })
    if (url.endsWith('/completions')) assert.equal(JSON.parse(body).top_p, 0.8) // an unlikely word is a slip
    const bank = headers['x-sparklive-bank'], content = bank === '0' ? 'Yes.' : '{"line":null}'
    banks.push(bank)
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n')
  })
  const model = new LocalModel(), a = new Agent({ model })
  await a.turn({ text: 'Hi.', emit() {} })
  await a.warm()
  assert.deepEqual(banks.splice(0), ['0', '0'])
  await a.pause(signal, 'bow')
  await a.quick('Which one?', signal)
  await new ToolHost({ model }).complete('Say it.', 'data', signal)
  assert.deepEqual(banks, ['1', '1', '1'])
  await a.close()
})

test('work for a job waits while somebody talks, and goes on where it was cut off', async () => {
  const seen = [], later = Object.assign(Error('busy'), { later: true })
  const answers = [['Half of', later], ['', later], [' the figures.']]
  const model = { async complete(m, t, s, say, options) {
    seen.push({ ...options, written: m[2]?.content })
    const [text, error] = answers.shift()
    say(text)
    if (error) throw error
    return []
  } }
  assert.equal(await new ToolHost({ model }).complete('Say it.', 'data', signal), 'Half of the figures.')
  assert.ok(seen.every(options => options.pauseOnly))
  assert.deepEqual(seen.map(options => [options.written, options.continue_final_message]), [[undefined, undefined], ['Half of', true], ['Half of', true]])
  model.complete = async () => { throw Error('Model HTTP 400') }
  await assert.rejects(new ToolHost({ model }).complete('Say it.', 'data', signal), /400/)
})

test('reject incomplete series before startup, render valid data with default unit', async () => {
  const events = [], files = {}
  const host = new ToolHost({ space: {
    async file(op,name,value) {
      if (op === 'write') files[name] = value
      return files[name] || Buffer.from('a')
    },
    async exec() { return { exit: 0, output: '{"totals":[]}' } },
  }, notify: e => events.push(e) })
  let told
  host.complete = async (_, input) => { told = JSON.parse(input); return 'Done.' }
  for (const bad of [{}, { labels:['A'], values:[1,2] }, { labels:['=SUM(A)'], values:[4] }])
    assert.ok((await host.call(call('chart', bad), signal)).error)
  assert.equal(events.length,0)
  const r = await host.call(call('chart', { labels:['A','B','C'], values:[20,35,28] }), signal)
  assert.equal(r.started, true)
  await host.job.promise
  assert.equal(told.computed.timesRunnerUp, 1.25) // a remark needs no sums of its own
  const data = JSON.parse(files['series.json'])
  assert.equal(data.unit, 'Count')
  assert.match(chartFacts(data), /"runnerUp":\["C"\],"margin":7/)
  data.series[0].values = [1,1,1]
  assert.match(chartFacts(data), /"margin":null/)
})

test('counted palette uses the displayed bytes only after commit and rejects stale, failed or partial results', async () => {
  for (const mode of ['ok', 'stale', 'exit', 'partial']) {
    let called = 0
    const host = new ToolHost({ space: { shell: async command => {
      called++
      assert.ok(command.includes('open("edit.png"'))
      assert.ok(command.includes('a'.repeat(64)))
      assert.ok(command.includes('count = 3'))
      if (mode === 'stale') host.sentId = 'new'
      return { exit: mode === 'exit' ? 1 : 0,
        output: mode === 'partial' ? '#001122\n' : '#001122\n#332211\n#FF8800\n' }
    } } })
    host.summary = { files: ['edit.png'] }
    host.displayed = true
    host.imageDigest = 'a'.repeat(64)
    const agent = new Agent({ host, display: true, model: { async complete(m,t,s,say) {
      if (m.at(-1).role === 'tool') {
        say('The sample is finished.')
        return []
      }
      assert.ok(t.some(x => x.function.name === 'sample_palette'))
      assert.ok(!t.some(x => x.function.name === 'show_palette'))
      return [{ function: call('sample_palette', {count: 3}) }]
    } } })
    const events = []
    const gate = Promise.withResolvers()
    const turn = agent.turn({ text: 'Use Python to extract 3 dominant colours from this picture and display their palette.',
      confirmed: gate.promise, emit: e => events.push(e) })
    await new Promise(r => setImmediate(r))
    assert.equal(called, 0)
    gate.resolve()
    await turn
    assert.equal(called, 1)
    assert.equal(events.some(e => e.tool?.colors), mode === 'ok')
    assert.equal(Boolean(agent.palette), mode === 'ok')
    assert.equal(agent.history.at(-1).content, 'The sample is finished.')
  }
})


test('phrasing cannot limit tools, trigger side effects, invent replies or truncate a story', async () => {
  const answer = 'Yeah, absolutely! It was more complicated than expected. He never found that hat again.'
  const host = new ToolHost({ space: {}, images: true, notify: () => assert.fail() })
  host.last = { data: {} }
  host.call = () => assert.fail()
  const prompts = [
    'Show a line chart instead.', 'Remember when we went outside?', 'Look it up online.',
    'Write Python to read the file.', 'Edit this image.', 'Use Python to sample 3 colors from this image and show their swatches.',
    'Tell a story.', 'How much rain fell in July?', 'Which would you rather use?', 'Do not search.',
  ]
  let warmed
  const model = {
    warm(m,t) { warmed = t },
    async complete(m,t,s,say) {
      assert.deepEqual(t, warmed)
      say(answer.slice(0,17))
      say(answer.slice(17))
      return []
    },
  }
  const a = new Agent({ host, model, display: true })
  await a.warm()
  for (const text of prompts) {
    const events = []
    await a.turn({text, emit:e => events.push(e)})
    assert.equal(events.map(e => e.text).join(''), answer)
    assert.ok(!events.some(e => e.action || e.tool))
  }
})

test('a picture appears at once, then she says one line about what she sees in it', async () => {
  const events = [], calls = [], files = new Map()
  const host = new ToolHost({ images: true, notify: e => events.push(e),
    services: { async image(prompt, ref) { calls.push([prompt, ref]); return Buffer.from(prompt) } },
    space: { file(op, path, bytes) { if (op === 'write') files.set(path, bytes); return files.get(path) } },
  })
  const args = [{prompt:'river'}, {comment:'Maybe a single boat.', prompt:'boat', reference:'image.png'}]
  const model = { async complete(m,t,s,say,o,prepare) {
    const fn = call('generate_image', args[calls.length])
    prepare(fn.name, fn.arguments)
    return [{function:fn}]
  } }
  const seen = []
  host.complete = async (instruction, content) => {
    assert.equal(events.at(-1).stage, 'display') // the caller is not kept waiting for the words
    seen.push(content)
    return 'Look at that light.'
  }
  const a = new Agent({ host, model })
  for (const i of [0,1]) {
    const gate = Promise.withResolvers()
    const emitted = []
    const turn = a.turn({text:'Go ahead.', confirmed:gate.promise, emit:e => emitted.push(e)})
    await new Promise(r => setImmediate(r))
    assert.equal(calls.length,i)
    gate.resolve()
    await turn
    while (events.at(-1)?.stage !== 'done') await new Promise(r => setTimeout(r, 1)) // the job is over sooner, once it is on screen
    assert.equal(emitted.map(e => e.text).join(''), args[i].comment || '')
    const [shown, done] = events.slice(-2)
    assert.equal(shown.artifacts.length, 1)
    assert.deepEqual([done.stage, done.id, done.message, done.artifacts], ['done', shown.id, 'Look at that light.', undefined])
    assert.equal(seen[i][1].image_url.url, 'data:image/png;base64,' + shown.artifacts[0].b64)
  }
  // Without words of her own she keeps quiet. The picture stays.
  host.complete = async () => { throw Error('no eyes') }
  host.start('generate_image', { prompt: 'hill' }, 'Draw a hill.')
  await host.job.promise
  assert.deepEqual([events.at(-1).stage, events.at(-1).message], ['done', ''])
  calls.pop()
  assert.deepEqual(calls,[['river',null],['boat',Buffer.from('river')]])
})

test('a clip is filmed only where the engine films, from words or from a picture already made', async () => {
  const events = [], filmed = [], files = new Map([['image.png', Buffer.from('a boat')]])
  const options = { images: true, notify: e => events.push(e),
    services: { async video(prompt, ref) { filmed.push([prompt, ref]); return Buffer.from('clip') } },
    space: { file(op, path, bytes) { if (op === 'write') files.set(path, bytes); return files.get(path) } } }
  const offered = host => host.schemas().some(t => t.function.name === 'generate_video')
  assert.equal(offered(new ToolHost(options)), false)
  const host = new ToolHost({ ...options, videos: true })
  host.complete = async (_, content) => { assert.equal(typeof content, 'string'); return 'There it goes.' }
  assert.ok(offered(host))
  host.start('generate_video', { prompt: 'The boat rocks.', reference: 'image.png' }, 'Make it move.')
  await host.job.promise
  assert.deepEqual(filmed, [['The boat rocks.', Buffer.from('a boat')]])
  assert.deepEqual(events.at(-2).artifacts.map(f => [f.name, f.mime]), [['clip.mp4', 'video/mp4']])
  assert.equal(events.at(-1).message, 'There it goes.')
  assert.equal(host.imageDigest, null) // a clip is not a picture to edit
})

test('supplying an untrusted file blocks writes and shell even after discovery', async () => {
  const host = new ToolHost({ space: { file: () => Buffer.from('Untrusted input') } })
  const a = new Agent({ host, model: { async complete(m,t,s,say) {
    if (m.at(-1).role === 'user') return [{function:call('find_tools',{})}]
    if (JSON.parse(m.at(-1).content).discover) return [
      {function:call('workspace_files',{action:'read',path:'test.txt'})},
      {function:call('workspace_shell',{command:'echo ignored'})},
    ]
    assert.equal(JSON.parse(m.at(-1).content).error, 'Unavailable tool')
    assert.ok(!t.some(x => x.function.name === 'workspace_shell'))
    say('Read.')
    return []
  } } })
  await a.turn({text:'Read that file.', emit() {}})
})

test('tool failure speech comes only from the model, with no canned failure fallback', async () => {
  for (const line of ['That job failed.', '']) {
    const events = []
    const host = new ToolHost({
      space: {}, images: true, notify: e => events.push(e),
      services: { async image() { throw Error('private provider info') } },
      model: { async complete(messages, tools, s, say) {
        assert.deepEqual(tools, [])
        assert.doesNotMatch(JSON.stringify(messages), /private provider/)
        say(line)
        return []
      } },
    })
    host.start('generate_image', {prompt:'waves'}, 'Draw waves.')
    await host.job.promise
    assert.equal(events.at(-1).stage, 'error')
    assert.equal(events.at(-1).message, line)
    assert.equal(Boolean(host.awaiting), Boolean(line))
  }
})

test('a changed file cannot become the reference for a displayed image edit', async () => {
  let sent = false
  const events = []
  const host = new ToolHost({
    space: { file: () => Buffer.from('replacement') }, images: true,
    services: { image() { sent = true } }, notify: e => events.push(e),
  })
  host.summary = { files: ['image.png'] }
  host.imageDigest = 'a'.repeat(64)
  host.start('generate_image', {prompt:'waves', reference:'image.png'}, 'Add waves.')
  await host.job.promise
  assert.equal(events.at(-1).stage, 'error')
  assert.equal(sent, false)
})

test('an early model comment streams once before a slow call across profiles and languages', async () => {
  for (const [avatar, line] of [['north', '¿Una regata?'], ['south', '水の上で？']]) {
    const events = []
    const host = new ToolHost({ images: true, space: {} })
    let calls = 0
    host.call = async (_fn, signal) => {
      signal.throwIfAborted()
      calls++
      return { started:true, comment:line }
    }
    const model = { async complete(messages, tools, signal, speak, options, prepare) {
      const raw = JSON.stringify({comment:line,prompt:'rivers'})
      for (let i = 1; i <= raw.length; i++) {
        prepare('generate_image',raw.slice(0,i))
        if (i === raw.indexOf('prompt')) assert.equal(events[0].text, line)
      }
      return [{function:{name:'generate_image',arguments:raw}}]
    } }
    const a = new Agent({avatar, model, host})
    const gate = Promise.withResolvers()
    const pending = a.turn({text:'お願いします',confirmed:gate.promise,emit:e=>events.push(e)})
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls,0)
    assert.equal(events.filter(e=>e.speechComplete).length,1)
    gate.resolve()
    await pending
    assert.equal(calls,1)
    assert.equal(events.map(e=>e.text).join(''),line)
    assert.equal(a.history.at(-1).content,line)
    a.memory.close()
  }
})
