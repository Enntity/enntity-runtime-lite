import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Agent } from '../src/agent.js'
import { ToolHost, artifact } from '../src/host.js'
import { precipitation, validate, research } from '../src/research.js'
import { publicUrl } from '../src/services.js'
import { Workspace } from '../src/workspace.js'

const signal = new AbortController().signal
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
const table = (name, year, n) =>
  year +
  ' ' +
  name +
  ' Precipitation Statistics |\nPrecip Total | Departure\n' +
  months
    .map((m, i) => '| [' + m + '](https://example.org/) | ' + (i === 2 ? 'Trace' : n) + ' | 0 |')
    .join('\n')
const page = {
  url: 'https://www.weather.gov/example/2022',
  text: table('Springfield', 2022, 2) + '\n' + table('Portland', 2022, 1),
}
test('reads station, year, complete months, and trace without mixing stations', () => {
  const series = precipitation(page, 'Portland', 2022)
  assert.deepEqual(series.values, [1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1])
  assert.equal(precipitation(page, 'Portland', 2021), undefined)
  assert.equal(precipitation({ ...page, text: page.text.slice(0, -45) }, 'Portland', 2022), undefined)
  assert.equal(
    precipitation({ ...page, url: 'https://weather.gov.example.org/' }, 'Portland', 2022),
    undefined,
  )
})

test('chart data must be finite, complete and correctly sourced', () => {
  const d = {
    title: 'Revenue',
    unit: 'USD',
    labels: ['A', 'B'],
    series: [{ name: 'Series', values: [1, 0], url: page.url }],
  }
  assert.equal(validate(d, [page.url]), d)
  assert.throws(() => validate(d, []))
  for (const values of [[NaN, 1], [1], [1, 2, 3], ['1', 2]])
    assert.throws(() => validate({ ...d, series: [{ ...d.series[0], values }] }, [page.url]))
  assert.throws(() => validate({ ...d, labels: ['=bad', 'B'] }, [page.url]))
})
test('rejects invented data even for a real citation', async () => {
  const services = { search: async () => [page], read: async () => page }
  const extract = async () =>
    JSON.stringify({
      title: 'Total',
      unit: 'mm',
      labels: ['A'],
      series: [{ name: 'One', values: [876.34], url: page.url }],
    })
  await assert.rejects(research({ query: 'weather', chart: true }, services, extract, signal, () => {}))
})

test('public DNS fails closed on mixed, private and mapped addresses', async () => {
  const good = { address: '8.8.8.8', family: 4 }
  assert.equal(await publicUrl(page.url, async () => [good]), page.url)
  for (const address of [
    '10.0.0.3',
    '100.72.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '::ffff:10.0.0.3',
    '::1',
    'fd00::1',
  ]) {
    await assert.rejects(
      publicUrl(page.url, async () => [good, { address, family: address.includes(':') ? 6 : 4 }]),
    )
  }
  for (const url of [
    'http://localhost',
    'file:///etc/passwd',
    'http://user@host.example',
    'http://foo.example:8020',
  ])
    await assert.rejects(publicUrl(url, async () => [good]))
})
test('no host fallback, file traversal or active browser content', async () => {
  const space = new Workspace('test')
  await assert.rejects(space.file('read', '../escape', null, signal))
  await assert.rejects(space.file('read', '/file', null, signal))
  assert.throws(() => artifact('evil.html', Buffer.from('')))
  assert.throws(() => artifact('evil.svg', Buffer.from('')))
  await space.close()
  await assert.rejects(space.shell('true', signal))
  const h = new ToolHost({ notify: () => {}, services: {} })
  for (const name of ['workspace_shell', 'workspace_files', 'generate_image', 'chart'])
    assert.ok((await h.call({ name }, signal)).error)
})
test('discarded drafts cannot execute commands or schedule research', async () => {
  for (const name of ['research', 'workspace_shell']) {
    let count = 0
    const host = new ToolHost({
      notify: () => count++,
      services: { search: () => count++ },
      space: { shell: () => count++ },
    })
    const model = {
      complete: async () => [
        { function: { name, arguments: JSON.stringify({ query: 'news', command: 'id' }) } },
      ],
    }
    const a = new Agent({ model, host })
    const controller = new AbortController()
    const pending = a.turn({
      text: 'run a command',
      confirmed: new Promise(() => {}),
      signal: controller.signal,
      emit: () => {},
    })
    await new Promise((r) => setImmediate(r))
    controller.abort()
    await assert.rejects(pending)
    assert.equal(count, 0)
    assert.equal(a.history.length, 0)
  }
})
test('conversational lane remains live, abort discards late results', async () => {
  const events = []
  const gate = Promise.withResolvers()
  const services = { search: () => gate.promise }
  let i = 0
  const model = {
    complete: async (m, t, s, speak) => {
      if (!i++)
        return [{ function: { name: 'research', arguments: '{"query":"example","say":"I’ll check."}' } }]
      speak('Tell me more.')
      return []
    },
  }
  const host = new ToolHost({ model, services, notify: (e) => events.push(e) })
  const agent = new Agent({ host, model })
  await agent.turn({ text: 'look something up', emit: () => {} })
  assert.equal(events[0].stage, 'progress')
  await agent.turn({ text: 'guess why', emit: () => {} })
  assert.equal(agent.history.at(-1).content, 'Tell me more.')
  assert.equal(host.cancel(), true)
  gate.resolve([])
  await host.close()
  assert.deepEqual(
    events.map((e) => e.stage),
    ['progress', 'cancelled'],
  )
})
test('inspect original long output and status without rerunning', async () => {
  let ran = 0
  const host = new ToolHost({
    space: {
      shell: async () => {
        ran++
        return { exit: 3, output: 'a'.repeat(2400) + '\nthe end' }
      },
    },
  })
  const result = await host.call({ name: 'workspace_shell', arguments: '{"command":"test"}' }, signal)
  assert.equal(result.exit, 3)
  assert.ok(result.excerpt.length < 2000)
  const log = await host.call(
    { name: 'inspect_result', arguments: JSON.stringify({ id: result.id, offset: 2370 }) },
    signal,
  )
  assert.match(log.excerpt, /the end/)
  assert.equal(ran, 1)
})
test('voice filter suppresses split pseudo-calls and preserves real speech cues', async () => {
  const { speechFilter } = await import('../src/agent.js')
  for (const line of [
    'workspace_shell(command="foo")',
    'restyle_chart (style="line")',
    '{"name":"research"}',
    '<tool_call>foo',
  ]) {
    const host = new ToolHost({ space: {} })
    let heard = ''
    const emit = speechFilter(host.catalog, (s) => (heard += s))
    for (const x of line) emit(x)
    assert.equal(heard, '')
  }
  let heard = ''
  const emit = speechFilter([], (s) => (heard += s))
  for (const x of '[softly] Oh, wow.') emit(x)
  assert.equal(heard, '[softly] Oh, wow.')
})
test('redraw uses the existing rows, without taking action for a negative request', async () => {
  const host = new ToolHost({ space: {} })
  assert.equal(host.redraw('Switch to a line chart'), undefined)
  host.last = { data: {} }
  assert.equal(JSON.parse(host.redraw('Can we see that as a line chart instead?').arguments).style, 'line')
  assert.equal(host.redraw("Don't switch to a bar chart"), undefined)
})
test('annual totals must reconcile to the month table', () => {
  assert.equal(
    precipitation(
      { ...page, text: 'Portland Statistics\n| 2022 |\n| Rain | 99.00 |\n' + page.text },
      'Portland',
      2022,
    ),
    undefined,
  )
})
test('an interrupted result stays pending until a committed answer actually covers it', () => {
  const events = []
  const host = new ToolHost({ notify: (x) => events.push(x) })
  host.awaiting = 'a'
  host.summary = { winner: '2022', message: '2022 was wetter.' }
  host.acknowledge('old', '2022 was wetter')
  host.acknowledge('a', 'That makes sense.')
  assert.equal(host.awaiting, 'a')
  host.acknowledge('a', 'It rained more in 2022.')
  assert.equal(host.awaiting, null)
  assert.deepEqual(events, [{ id: 'a', stage: 'answered' }])
})
test('an incomplete function can prepare speech but cannot start work on a cancelled draft', async () => {
  let started = 0
  const host = new ToolHost({ notify: () => started++, services: { search: () => started++ } })
  const model = {
    complete: async (_m, _t, _s, _say, _o, prepare) => {
      prepare('research')
      return [{ function: { name: 'research', arguments: '{"query":"public data"}' } }]
    },
  }
  const emitted = []
  const c = new AbortController()
  const a = new Agent({ model, host, casual: true, autonomic: true })
  const pending = a.turn({
    text: 'look that up',
    signal: c.signal,
    confirmed: new Promise(() => {}),
    emit: (e) => emitted.push(e),
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(emitted[0]?.toolOpening, 'research')
  assert.equal(emitted[1]?.speechComplete, true)
  c.abort()
  await assert.rejects(pending)
  assert.equal(started, 0)
  assert.equal(a.history.length, 0)
})
test('a spoken month lookup preserves traces, exact figures and only verified rankings', async () => {
  const { monthlyFact } = await import('../src/research.js')
  const text = table('Springfield', 2022, 0.17)
    .replace('Departure', 'Departure | Rank (1=Wettest)')
    .replaceAll('| 0 |', '| 0 | 5th |')
  const series = precipitation({ ...page, text }, 'Springfield', 2022)
  const data = { additive: true, series: [series] }
  assert.equal(
    monthlyFact(data, 'How much fell in February alone?'),
    'February brought zero point one seven inches in 2022.',
  )
  assert.match(monthlyFact(data, 'How much rain did we get in March?'), /trace/)
  assert.match(monthlyFact(data, 'Was March 2022 the wettest on record?'), /5th/)
  assert.equal(monthlyFact(data, 'Was March 2023 the wettest on record?'), undefined)
  assert.equal(monthlyFact(data, 'What percent fell in March?'), undefined)
})

test('spoken years acknowledge a pending result once, even when spelled out', () => {
  for (const year of ['2025', 'twenty twenty-five', 'Twenty twenty five', 'two thousand and twenty-five']) {
    const events = []
    const host = new ToolHost({ notify: (x) => events.push(x) })
    host.awaiting = 'j'
    host.summary = { winner: '2025', message: '2025 was wetter.' }
    host.acknowledge('old', year + ' was wetter.')
    host.acknowledge('j', 'Twenty twenty-four was wet.')
    host.acknowledge('j', 'In 12025 we saw rain.')
    host.acknowledge('j', 'Twenty five inches of rain.')
    host.acknowledge('j', 'I remember ' + year)
    assert.equal(host.awaiting, 'j')
    host.acknowledge('j', year + ' was wetter.')
    host.acknowledge('j', year + ' was wetter.')
    assert.deepEqual(events, [{ id: 'j', stage: 'answered' }])
  }
})

test('streamed live voice label is silent and does not bypass tool filtering', async () => {
  const { speechFilter } = await import('../src/agent.js')
  for (const line of ['[chuckles] Really?', 'Yes.', 'research(query)']) {
    let heard = ''
    const emit = speechFilter([{ function: { name: 'research' } }], (s) => (heard += s))
    for (const c of ' [Live voice] ' + line) emit(c)
    assert.equal(heard, line.startsWith('research') ? '' : line)
  }
})

test('an image edit needs a structured call, the displayed reference and confirmation', async () => {
  for (const mode of ['promise', 'missing', 'valid', 'retry']) {
    const host = new ToolHost({ images: true, space: {} })
    host.summary = { files: ['image.png'] }
    host.displayed = true
    let started = false
    host.start = () => { started = true }
    let rounds = 0
    let called = false
    const events = []
    const model = {
      complete: async (messages, tools, signal, say, options, prepare) => {
        rounds++
        assert.deepEqual(tools.map(t => t.function.name), ['generate_image'])
        assert.deepEqual(tools[0].function.parameters.required, ['prompt', 'reference'])
        assert.deepEqual(tools[0].function.parameters.properties.reference.enum, ['image.png'])
        say('On it.')
        if (mode === 'retry' && rounds === 1) return []
        if (called || mode === 'promise') return []
        called = true
        prepare('generate_image')
        const args = { prompt: 'Add a hat.', reference: mode === 'missing' ? undefined : 'image.png' }
        return [{ function: { name: 'generate_image', arguments: JSON.stringify(args) } }]
      },
    }
    const agent = new Agent({ host, display: true, model, casual: true, autonomic: true })
    let confirm
    const confirmed = new Promise(resolve => { confirm = resolve })
    const pending = agent.turn({ text: 'Could you edit that poster and add a hat?', confirmed, emit: e => events.push(e) })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(started, false)
    confirm()
    await pending
    assert.equal(started, mode === 'valid' || mode === 'retry')
    assert.equal(rounds, mode === 'valid' ? 1 : 2)
    assert.deepEqual(host.schemas('draw').find(t => t.function.name === 'generate_image').function.parameters.required, ['prompt'])
    const words = events.map(e => e.text || '').join('')
    assert.doesNotMatch(words, /On it/)
    assert.equal(words.includes('couldn’t start'), !started)
    if (started) assert.equal(events[0].toolOpening, 'generate_image')
    agent.memory.close()
  }
})

test('an unavailable edit cannot silently fall back to sampling the original image', async () => {
  for (const [file, displayed, job] of [['image.png', true], ['edit.png', false], ['edit.png', true, {}]]) {
    const host = new ToolHost({ images: true, space: {} })
    host.summary = { files: [file] }
    host.displayed = displayed
    host.job = job
    const agent = new Agent({ host, display: true, model: { complete: () => assert.fail('stale sample') } })
    const text = 'Use Python to sample the edited picture and show the palette.'
    const events = []
    await agent.turn({ text, emit: e => events.push(e) })
    assert.match(events[0].text, /don’t have the edited image/)
    assert.equal(agent.history.length, 2)
    assert.equal(events.some(e => e.tool), false)
    agent.memory.close()
  }
})

test('sampled palettes use only command output and suppress intermediate tool narration', async () => {
  for (const mode of ['valid', 'wrong', 'no-display', 'failed', 'restricted', 'echo', 'spoken']) {
    const delivered = ['valid', 'echo', 'spoken'].includes(mode)
    const list = 'Here are the swatches:\n' + ['#332211', '#abcdef', '#123456'].join('\n')
    const hex = ['#332211', '#abcdef', '#123456']
    const events = []
    const host = new ToolHost({
      notify: () => {},
      images: true,
      space: {
        shell: async () => ({ exit: mode === 'failed' ? 1 : 0, output: hex.join(' '),
          ...(mode === 'failed' ? { error: 'Command failed' } : {}) }),
        file: async () => Buffer.from('untrusted data'),
      },
    })
    host.summary = { files: ['edit.png'] }
    host.displayed = true
    let step = 0
    const model = {
      complete: async (messages, tools, signal, say, options, prepare) => {
        assert.ok(tools.every(t => t.function.name !== 'generate_image'))
        const call = (name, args) => [{ function: { name, arguments: JSON.stringify(args) } }]
        if (!step++) {
          assert.match(messages.at(-1).content, /Use the displayed file "edit.png"/)
          assert.match(messages.at(-1).content, /one short Python command.*actual pixel.*Print all matches together/)
          prepare('workspace_shell')
          say('Extracting now.')
          return call('workspace_shell', { command: 'python colors.py' })
        }
        if (step === 2 && mode === 'restricted')
          return call('workspace_files', { action: 'read', path: 'other.txt' })
        if (step === 2 && mode !== 'no-display') {
          say('Found it.')
          return call('show_palette', { colors: mode === 'wrong' ? [...hex.slice(1), '#ffffff'] : hex })
        }
        if (mode === 'restricted')
          assert.ok(tools.every((t) => ['inspect_result', 'calculate'].includes(t.function.name)))
        say(mode === 'echo' || mode === 'spoken' ? list : 'Here they are.')
        return []
      },
    }
    const agent = new Agent({ host, display: true, model, casual: true, autonomic: true })
    const text = mode === 'valid'
      ? 'Use Python to sample walnut, pale blue and navy from that image and show the swatches.'
      : 'Use Python on that image and show the palette.'
    await agent.turn({ text: mode === 'spoken' ? text + ' Read the codes aloud.' : text, emit: (e) => events.push(e) })
    assert.deepEqual(events.filter(e => e.text).map(e => e.toolOpening), ['workspace_shell', undefined])
    const speech = events.map((e) => e.text || '').join('')
    const replies = { valid: 'Here they are.', echo: 'There you go.', spoken: list }
    assert.equal(speech, 'Let me try that. ' + (replies[mode] || 'I couldn’t get the palette on screen.'))
    assert.deepEqual(events.find((e) => e.tool?.colors)?.tool.colors, delivered ? hex : undefined)
    assert.equal(events.filter((e) => e.speechComplete).length, 2)
    agent.memory.close()
  }
})
