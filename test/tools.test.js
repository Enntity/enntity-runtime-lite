import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Agent } from '../src/agent.js'
import { ToolHost, artifact, spoken } from '../src/host.js'
import { precipitation, validate, research, evidenceText, merged } from '../src/research.js'
import { publicUrl } from '../src/services.js'
import { aboutPage, clean } from '../src/public-web.js'
import { Workspace, run } from '../src/workspace.js'
import { setTimeout as pause } from 'node:timers/promises'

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
  const extract = async (instruction) =>
    !/JSON/.test(instruction) ? 'In words.' : JSON.stringify({
      title: 'Total',
      unit: 'mm',
      labels: ['A', 'B'],
      series: [{ name: 'One', values: [876.34, 1], source: 1 }],
    })
  const answer = await research({ query: 'weather', chart: true }, services, extract, signal, () => {})
  assert.deepEqual([answer.data, answer.message], [undefined, 'In words.'])
})
test('a chart survives the notes a model adds after its data', async () => {
  const services = { search: async () => [page], read: async () => page }
  const number = +page.text.match(/\d+(?:\.\d+)?/)[0]
  const data = { title: 'Total', unit: 'mm', labels: ['A', 'B'], series: [{ name: 'One', values: [number, 1], source: 1 }] }
  const extract = async () => '```json\n' + JSON.stringify(data) + '\n```\n**Notes:** {A} is a total.'
  const answer = await research({ query: 'weather', chart: true }, services, extract, signal, () => {})
  assert.deepEqual(answer.data, { ...data, series: [{ name: 'One', values: [number, 1], url: page.url }] })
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
        return [{ function: { name: 'research', arguments: '{"query":"example","comment":"I’ll check."}' } }]
      speak('Tell me more.')
      return []
    },
  }
  const host = new ToolHost({ model, services, notify: (e) => events.push(e) })
  const agent = new Agent({ host, model })
  await agent.turn({ text: 'look something up', emit: () => {} })
  assert.equal(events[0].stage, 'progress')
  assert.ok(!events[0].long) // what it finds is told right away, not talked over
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
test('who talks on while she writes down what to draw still gets the drawing', async () => {
  const raw = '{"comment":"Sure, drawing it.","name":"cat","description":"A ca'
  const cutOff = async (heard, name = 'draw', late) => {
    const up = [], asked = [], cut = new AbortController()
    const model = {
      complete: async (messages, tools, stop, say, options, prepare) => {
        if (prepare) {
          prepare(name, raw)
          setImmediate(() => { if (!late) agent.heard(heard); cut.abort() })
          await new Promise(resolve => stop.addEventListener('abort', resolve, { once: true }))
          stop.throwIfAborted()
        }
        asked.push(messages)
        say(asked.length === 1 ? '"Sure.","name":"cat","description":"A cat in a hat' + ' and boots'.repeat(300) + '"}' /* she runs on */ : asked.length === 2 ? '<svg></svg>' : 'That hat.')
        return []
      },
    }
    const host = new ToolHost({ model, space: {}, canvas: command => up.push(command), notify() {} })
    const agent = new Agent({ model, host, canvas: true })
    await assert.rejects(agent.turn({ text: 'Draw me a cat.', signal: cut.signal, emit() {} }))
    if (late) agent.heard(heard)
    const stage = host.job?.stage, state = agent.cut.did?.[0].ok
    await host.job?.promise
    agent.memory.close()
    return { up, asked, agent, stage, state }
  }
  const { up, asked, agent, stage, state } = await cutOff('Sure, drawing')
  assert.equal(stage, 'Drawing') // at once: what they say next finds it under way
  assert.equal(JSON.parse(asked[0].at(-2).content).begun, raw)
  assert.match(asked[1].at(-1).content, /A cat in a hat/)
  assert.deepEqual(up.at(-1), { op: 'show', id: 'cat', kind: 'html', title: 'cat', text: '<svg></svg>' })
  assert.equal(state, 'under way') // begun is not done: "here it is" would be about an empty screen
  assert.deepEqual(agent.cut.did.map(c => [c.function.name, c.ok]), [['draw', true]])
  assert.equal((await cutOff('Sure', 'draw', true)).stage, 'Drawing') // how much they heard may be known only later
  // Before they have heard a word of it, they are still asking.
  assert.deepEqual((await cutOff('')).asked, [])
  assert.deepEqual((await cutOff('Sure', 'workspace_shell')).asked, []) // and no command runs that was not written out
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
    notify: () => {},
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
test('an incomplete function can prepare speech but cannot start work on a cancelled draft', async () => {
  let started = 0
  const host = new ToolHost({ notify: () => started++, services: { search: () => started++ } })
  const model = {
    complete: async (_m, _t, _s, _say, _o, prepare) => {
      prepare('research', '{"comment":"Not done')
      assert.deepEqual(emitted, [])
      prepare('research', '{"comment":"This could be interesting.","query":')
      assert.equal(emitted[0].text, 'This could be interesting.')
      return [{ function: { name: 'research', arguments: '{"comment":"This could be interesting.","query":"public data"}' } }]
    },
  }
  const emitted = []
  const c = new AbortController()
  const a = new Agent({ model, host })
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
test('streamed live voice label is silent and does not bypass tool filtering', async () => {
  const { speechFilter } = await import('../src/agent.js')
  for (const line of ['[chuckles] Really?', 'Yes.', 'research(query)']) {
    let heard = ''
    const emit = speechFilter([{ function: { name: 'research' } }], (s) => (heard += s))
    for (const c of ' [Live voice] ' + line) emit(c)
    assert.equal(heard, line.startsWith('research') ? '' : line)
  }
})

test('bounded evidence reaches beyond a navigation-heavy page header', () => {
  const article = 'menus and links '.repeat(600) + 'Rail service runs at 280 kilometers per hour.'
  const excerpt = evidenceText(article, 'rail service speed')
  assert.match(excerpt, /280 kilometers/)
  assert.ok(excerpt.length <= 3600)
})

test('the figures of a page are read, not its menus', () => {
  const menu = 'Cities of Portugal by population | Biggest cities | Portugal population | '
  const row = (i) => `${i} | Town ${i} | ${(600 - i) * 1001} | ${i + 80}.5 |\n`
  const article = menu.repeat(12) + '\nRank | Name | Census | Area\n' + Array.from({ length: 300 }, (_, i) => row(i + 1)).join('') + menu.repeat(40)
  const read = evidenceText(article, 'biggest cities in Portugal by population', true)
  assert.ok(read.includes(row(1) + row(2) + row(3) + row(4)))
  assert.ok(!read.includes('[…]')) // a gap could leave out the third of five without a word
})

test('a chart is made from the pages with the figures, wherever they were found', async () => {
  const read = [], hits = ['forum', 'about', 'news', 'table', 'blog'].map((p) => ({ url: 'https://8.8.8.8/' + p, title: p }))
  const services = { search: async () => hits, read: async (url) => (read.push(url),
    { url, text: url.endsWith('table') ? 'City | Lisbon | 545,796 |\nCity | Porto | 231,800 |' + ' 1,024 |'.repeat(14) : 'A city page without a table.' }) }
  let evidence
  const answer = await research({ query: 'city table', chart: true }, services, async (_, text) => {
    evidence = JSON.parse(text.split('\n')[0]).evidence
    return JSON.stringify(drawn([545796, 231800], 'people', evidence.findIndex((e) => e.url.endsWith('table')) + 1))
  }, signal, () => {}, 'Chart it')
  assert.deepEqual([read.length, evidence.map((e) => e.url)], [5, ['https://8.8.8.8/table']])
  assert.deepEqual(answer.sources, [{ url: 'https://8.8.8.8/table', title: 'table' }])
})

test('the addresses behind the links of a page are not part of what it says', async () => {
  const text = '[![Image 1: Map](https://8.8.8.8/330px-1234.png)](https://8.8.8.8/File:Map_(5678).png) Volga | 3,531 km [[3]](https://8.8.8.8/w#cite-9 "a 77") in [Russia](https://8.8.8.8/Russia)'
  let seen
  await research({ query: 'volga' }, { search: async () => [{ url: page.url }], read: async (url) => ({ url, text }) },
    async (_, asked) => (seen = JSON.parse(asked.split('\n')[0]).evidence[0].text, 'It is long.'), signal, () => {})
  assert.equal(seen.replace(/\s+/g, ' ').trim(), 'Volga | 3,531 km [3] in Russia')
})

const figures = async (text, data, caller = 'Chart it', { reread, scale } = {}) => {
  const services = { search: async () => [{ url: 'https://8.8.8.8/a', title: 'A' }, { url: 'https://8.8.8.8/b', title: 'B' }],
    read: async (url) => ({ url, text: url.endsWith('b') ? text : 'Nothing here.' }) }
  return research({ query: 'q', chart: true }, services, async (instruction, asked) => /chart that was asked/.test(instruction) ? JSON.stringify(data)
    : /JSON/.test(instruction) ? JSON.stringify(reread?.(instruction, asked) ?? {}) : 'In words.', signal, () => {}, caller, '', async () => ({ [scale ?? 1]: 1 }))
}
const drawn = (values, unit = 'people', source = 2) => ({ title: 'Towns', unit, labels: values.map((_, i) => 'L' + i), series: [{ name: 'S', values, source }] })

test('a figure counts as found in the form the page gives it', async () => {
  const text = 'Lisbon 545 923, Porto 231,962. Es wuchs um 3,5 Prozent, 2022 um 11,8. In all 24,221,754 people. En total 24.231.754 personas. One tower has 678.9 m, one 829.8 m.'
  // The page that gives every figure is the one named, whichever the model thought it was.
  for (const [values, unit, source] of [[[545923, 231962]], [[3.5, 11.8], 'Prozent'], [[24221754, 24231754]], [[678.9, 830]], [[679, 829.8]], [[545923, 231962], 'people', 1], [[545923, 231962], 'people', 7]]) {
    const { data, sources } = await figures(text, drawn(values, unit, source))
    assert.deepEqual([data.series[0].values, data.series[0].url, sources.length], [values, 'https://8.8.8.8/b', 1])
  }
  for (const [values, unit, labels] of [[[545924, 231962]], [[24.2, 0.23], 'people'], [[35, 11.8]], [[231.962, 829.8]], [[678, 830]], [[545923]], [[545923, 231962], 'people', ['Lisbon', 'Lisbon']]])
    assert.equal((await figures(text, { ...drawn(values, unit), ...(labels && { labels }) })).message, 'In words.')
})

test('the host lets the scorer read what a chart counts in, once it has time', async () => {
  let asked = 0
  const host = new ToolHost({ model: { async complete(m, t, s, say) { say(JSON.stringify(drawn([24.2, 0.23], 'Millionen', 1))) }, choose: async () => ++asked > 1 ? { 1000000: 1 } : undefined },
    services: { search: async () => [{ url: 'https://8.8.8.8/a', title: 'A' }], read: async (url) => ({ url, text: 'In all 24,221,754 people, 231,962 in Porto.' }) } })
  await host.work('research', { query: 'q', chart: false }, '', signal, () => {}).catch(() => {})
  assert.equal(asked, 0)
  host.space = { shell: async () => ({ exit: 0, output: '{}' }), file: async () => Buffer.from('a') }
  await host.work('research', { query: 'q', chart: true }, '', signal, () => {}).catch(() => {})
  assert.equal(asked, 2)
})

test('a chart may count in thousands or millions, in any language', async () => {
  const text = 'In all 24,221,754 people, 231,962 of them in Porto.'
  for (const [values, scale, ok] of [[[24.2, 0.23], 1e6, true], [[24221.8, 232], 1e3, true], [[24.9, 0.23], 1e6, false], [[24.2, 0.23], 1, false]])
    assert.equal(!!(await figures(text, drawn(values, 'millones de personas'), 'Chart it', { scale })).data, ok, values + ' ' + scale)
})

test('a figure in words is read again without word of what the chart says, and only from the page', async () => {
  const text = 'Hay tres gatos, quince perros y 7 loros. En total viven 1,4 Milliarden allí.'
  const read = (words, full, drawing, options) => {
    const asked = []
    return figures(text, drawing, 'Chart it', { ...options, reread: (instruction, data) => (asked.push(instruction + data), asked.length === 1 ? words : full) }).then(answer => ({ answer, asked }))
  }
  const words = { L0: 'tres gatos', L1: 'quince perros' }
  let { answer, asked } = await read(words, { L0: 3, L1: 15 }, drawn([3, 15, 7], 'animales', 2))
  assert.deepEqual(answer.data.series[0].values, [3, 15, 7])
  assert.equal(asked.length, 2)
  assert.doesNotMatch(asked[0], /"L2"|\b15\b|"values"/) // the seven is there in digits
  assert.ok(!asked[1].includes('loros')) // and the words are read alone
  assert.ok(asked[0].endsWith('\n{"L0":"...","L1":"..."}') && asked[1].endsWith('\n{"L0":null,"L1":null}')) // the form to fill in
  ;({ answer } = await read({ L1: 'En total' }, { L1: 0 }, drawn([7, 0], 'animales', 2))) // none is a figure
  assert.deepEqual(answer.data.series[0].values, [7, 0])
  ;({ answer } = await read({ L0: '1,4 Milliarden' }, { L0: 1400000000 }, { ...drawn([1400, 7], 'Millionen', 2) }, { scale: 1e6 }))
  assert.deepEqual(answer.data.series[0].values, [1400, 7])
  for (const [said, full] of [[words, { L0: 3, L1: 50 }], [words, { L0: 3, L1: null }], [words, { L0: 3 }], [{ L0: 'tres gatos', L1: 'fifteen dogs' }, { L0: 3, L1: 15 }], [{ L0: 'tres gatos' }, { L0: 3, L1: 15 }], [{ L0: 'tres gatos', total: 'quince perros' }, { L0: 3, L1: 15 }], [{}, { L0: 3, L1: 15 }]])
    assert.equal((await read(said, full, drawn([3, 15], 'animales', 2))).answer.message, 'In words.')
})

test('pages without a single digit are read as well', async () => {
  const text = 'Hay tres gatos y quince perros. ' + 'Las puertas abren temprano y cierran tarde. '.repeat(120)
  const services = { search: async () => [{ url: 'https://8.8.8.8/a', title: 'A' }, { url: 'https://8.8.8.8/b', title: 'B' }], read: async (url) => ({ url, text }) }
  const replies = [drawn([3, 15], 'animales', 1), { L0: 'tres gatos', L1: 'quince perros' }, { L0: 3, L1: 15 }]
  const { data } = await research({ query: 'gatos y perros', chart: true }, services, async () => JSON.stringify(replies.shift()), signal, () => {})
  assert.deepEqual(data.series[0].values, [3, 15])
})

test('an answer does not wait for the slowest page, nor search twice when there is no chart in them', async () => {
  let searches = 0
  const services = { search: async () => (searches++, ['a', 'b', 'c'].map((p) => ({ url: 'https://8.8.8.8/' + p, title: p }))),
    read: (url) => url.endsWith('b') ? new Promise(() => {}) : Promise.resolve({ url, text: 'It is 22 km.' }) }
  const started = Date.now(), pages = []
  const answer = await research({ query: 'q', chart: true }, services, async (instruction) => /JSON/.test(instruction) ? '{}' : 'About 22.', signal,
    (label, count, page) => page && pages.push(page.url), 'Chart it')
  assert.equal(answer.message, 'About 22.')
  assert.deepEqual([answer.sources.map((s) => s.title), searches, pages], [['a', 'c'], 1, ['https://8.8.8.8/a']])
  assert.ok(Date.now() - started < 2000)
})

test('comparison screens both subjects in parallel, deduplicates links and refuses clipped answers', async () => {
  const calls = []
  const services = {
    search: async query => {
      calls.push(query)
      return [{ url:'https://8.8.8.8/' + query, title:query }, {url:'https://8.8.8.8/common', title:'both'}]
    },
    read: async url => ({ url, text: 'Evidence ' + url }),
  }
  const input = { query:'left', compare:'right' }
  const answer = await research(input, services, async (instructions, data) => {
    assert.match(data, /left versus right/)
    return 'Both are similar.'
  }, signal, () => {})
  assert.deepEqual(calls, ['left','right'])
  assert.deepEqual(answer.sources.map(x => x.title), ['left', 'right', 'both'])
  await assert.rejects(research({query:'left vs right'}, services, async () => 'x'.repeat(320),
    signal, () => {}), /concise/)
})

test('public searches use the submitted fields only, evidence and spoken uncertainty stay intact', async () => {
  const calls = []
  const services = {
    search: async query => { calls.push(query); return [{url:'https://8.8.8.8/' + calls.length}] },
    read: async url => ({url, text:'Data'}),
  }
  const sentence = "I couldn't verify the second measurement."
  const answer = await research({query:'lemur versus gazelle speed'}, services, async (_,data) => {
    assert.match(data, /PRIVATE/)
    return sentence
  }, signal, () => {}, 'PRIVATE wants to know if a lemur can outrun a gazelle')
  assert.deepEqual(calls, ['lemur versus gazelle speed'])
  assert.equal(answer.message, sentence)
  assert.equal(answer.sources.length, 1)
})

test('what a page shows of itself is read as text, and its picture only from the web', () => {
  const html = `<html><head><title>Fallback</title>
    <meta property="og:title" content="Mars &amp; Phobos"><meta content='A "small" moon.' name="description">
    <meta property="og:image" content="/img/phobos.jpg?a=1&amp;b=2"></head>`
  assert.deepEqual(aboutPage(html, 'https://8.8.8.8/a/b'),
    { title: 'Mars & Phobos', about: 'A "small" moon.', image: 'https://8.8.8.8/img/phobos.jpg?a=1&b=2' })
  assert.deepEqual(aboutPage('<title>Only <b>this</b></title><meta property="og:image" content="data:image/png;base64,AA">', 'https://8.8.8.8/'),
    { title: 'Only this', about: '', image: '' })
  assert.equal(aboutPage('<title>Kaua&#699;i &mdash; caf&eacute; &#x1F30A; &Uuml;ber&nbsp;uns &amp;lt; &bogus; &#99999999;</title>', 'https://8.8.8.8/').title, 'Kauaʻi — café 🌊 Über uns &lt; &bogus; &#99999999;')
  // A page can be made to be slow to read. The call goes on meanwhile, so it must not be.
  for (const trap of ['<meta ', '<title>', '<title ', '<meta property="og:title" ', '<meta name="description" content="']) {
    const began = performance.now()
    aboutPage(trap.repeat(2_600_000 / trap.length), 'https://8.8.8.8/')
    assert.ok(performance.now() - began < 1000, trap)
  }
  for (const trap of ['<script>', '<nav><footer ', '<p']) {
    const began = performance.now()
    clean(trap.repeat(2_600_000 / trap.length))
    assert.ok(performance.now() - began < 9000, trap)
  }
  assert.equal(clean('<NAV>menu</nav >One<script>x = "<p>"</script> two <style>a{}</STYLE>three<nav>left open'), 'One two three left open')
  assert.equal(clean(`<p>Cheetah</p><meta content="${'state '.repeat(2000)}"><p>104 km/h</p>`), 'Cheetah\n 104 km/h')
})

test('the page being read is on screen while the answer is written, and stays with it', async () => {
  for (const early of [true, false]) {
    const events = [], answer = Promise.withResolvers(), look = Promise.withResolvers()
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200)])
    const host = new ToolHost({
      services: { search: async () => [{ url: 'https://8.8.8.8/moon', title: 'Moon' }], read: async (url) => ({ url, text: 'It is 22 km wide.' }),
        preview: () => look.promise },
      notify: (e) => events.push(e),
    })
    host.complete = () => answer.promise
    host.start('research', { query: 'phobos' }, 'How wide is it?')
    const { promise } = host.job
    const steps = [() => look.resolve({ title: 'Phobos', about: 'A moon.', picture: jpeg }), () => answer.resolve('About 22 kilometers.')]
    for (const step of early ? steps : steps.reverse()) { step(); await new Promise((r) => setTimeout(r, 5)) }
    await promise
    const shown = events.filter((e) => e.stage === 'display')
    assert.deepEqual(events.map((e) => e.stage).filter((s) => s !== 'progress'), early ? ['display', 'done'] : ['done', 'display'])
    assert.deepEqual(shown[0].sources, [{ url: 'https://8.8.8.8/moon', title: 'Phobos', about: 'A moon.' }])
    assert.equal(shown[0].artifacts[0].mime, 'image/jpeg')
    assert.equal(new Set(events.map((e) => e.id)).size, 1)
  }
})

test('she is told what the caller sees, and that talking does not change it', () => {
  const host = new ToolHost({ notify: () => {}, services: {}, space: {}, images: true })
  host.summary = { completed: 'generate_image', message: 'Look at that light.', files: ['image.png'] }
  assert.match(host.context(), /image\.png is on screen.*generate_image.*reference image\.png/)
  host.awaiting = 'x' // she has not said a word about it yet
  assert.match(host.context(), /image\.png is on screen/)
  host.work = () => new Promise(() => {})
  host.start('research', { query: 'moon' }, 'And the moon?')
  assert.doesNotMatch(host.context(), /on screen/)
  assert.equal(host.awaiting, 'x') // what was found first is still to be said
  host.job = null
  host.awaiting = null
  host.summary = { completed: 'workspace_shell' }
  assert.doesNotMatch(host.context(), /on screen/)
})

test('a picture can be gone on from as soon as it is seen, before she has said a word about it', async () => {
  const events = [], remark = Promise.withResolvers(), filmed = []
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200)])
  const host = new ToolHost({ images: true, videos: true, notify: e => events.push(e),
    space: { file: async (action, path) => action === 'read' ? png : null },
    services: { image: async () => png, video: async (...a) => { filmed.push(a[1]); return Buffer.from('0000001866747970', 'hex') } } })
  host.complete = () => remark.promise
  host.start('generate_image', { prompt: 'a cat' }, 'Paint a cat.')
  while (!events.some(e => e.stage === 'display')) await new Promise(r => setTimeout(r, 1))
  assert.match(host.context(), /announced separately.*image\.png is on screen/)
  assert.ok(host.schemas().some(t => t.function.name === 'generate_video'))
  assert.deepEqual(await host.call({ name: 'generate_video', arguments: '{"prompt":"it bows","reference":"image.png"}' }, new AbortController().signal, 'Film it.'), { started: true, comment: '' })
  const film = host.job.promise
  remark.resolve('That belt!')
  await film
  assert.deepEqual(filmed, [png])
  assert.deepEqual(events.filter(e => e.stage === 'done').map(e => e.name), ['generate_image', 'generate_video'])
})

test('results of two searches take turns, and sites that let nobody read them come last', () => {
  const list = (...hosts) => hosts.map((h) => ({ url: `https://${h}/` }))
  assert.deepEqual(merged([list('www.reddit.com', 'one.example', 'both.example'), list('m.facebook.com', 'both.example', 'notreddit.com')]).map((h) => new URL(h.url).hostname),
    ['one.example', 'both.example', 'notreddit.com', 'www.reddit.com', 'm.facebook.com'])
})

test('she draws on her canvas while the talk goes on, and changes what she drew', async () => {
  const jobs = [], up = [], asked = []
  const host = new ToolHost({ canvas: command => up.push(command), notify: e => jobs.push(e) })
  host.complete = async (instruction, input) => {
    asked.push([instruction, input])
    return /SEARCH/.test(instruction) ? places : /blurt/.test(instruction) ? 'There it goes.' : '```html\n<svg>' + asked.length + '</svg>\n```'
  }
  let places = ''
  const draw = async (args) => {
    assert.deepEqual(await host.call({ name: 'draw', arguments: JSON.stringify(args) }, signal, 'Draw me a tree'), { started: true, comment: args.comment })
    await host.job.promise
  }
  await draw({ comment: 'One moment.', name: 'Family tree', description: 'A tree with three names' })
  assert.deepEqual(up, [{ op: 'show', id: 'family-tree', kind: 'html', title: 'Family tree', text: '<svg>1</svg>' }])
  assert.deepEqual(jobs.map(e => e.stage), ['progress', 'display', 'done'])
  assert.equal(jobs[0].long, true) // there is time to say something first
  assert.equal(jobs.at(-1).message, 'There it goes.')
  assert.ok(!asked[0][1].includes('svg'))
  await draw({ comment: 'Sure.', name: 'family tree', description: 'Make it blue', place: 'full' })
  assert.ok(asked[3][1].includes('<svg>1</svg>'))
  assert.deepEqual([up.at(-1).text, up.at(-1).place], ['<svg>4</svg>', 'full']) // all of it again, when no place to change came
  // Otherwise only the places that change are written.
  const place = (was, now) => '<<<<<<< SEARCH\n' + was + '\n=======\n' + now + (now && '\n') + '>>>>>>> REPLACE\n'
  const page = '<svg>\n<circle r="1"/>\n<rect/>\n</svg>'
  const change = async (said) => {
    host.drawn.set('family-tree', page)
    places = said
    await draw({ comment: 'Sure.', name: 'family tree', description: 'Make it $& blue' })
    return up.pop().text
  }
  assert.equal(await change(place('<circle r="1"/>', '<circle r="$&"/>') + place('<rect/>', '')), '<svg>\n<circle r="$&"/>\n\n</svg>')
  for (const said of [place('<path/>', 'x'), place('<', 'x'), 'Sure.']) assert.match(await change(said), /^<svg>\d+<\/svg>$/) // not there, or not clear which
  host.complete = async () => 'I would rather not.'
  await draw({ comment: 'Hm.', name: 'x', description: 'y' })
  assert.deepEqual([up.length, jobs.at(-1).stage], [2, 'error'])
  // The caller watches a new one come, as far as it can be drawn, and nothing half done stays.
  const parts = ['Here:\n```html\n<svg vie', 'wBox="0 0 9 9"><circle r="1"/><re', 'ct/></svg><script>go()</script>\n```']
  const written = (fails) => async (instruction, input, signal, temperature, most, watch) => {
    let text = ''
    for (const part of parts) watch?.(text += part)
    if (fails) throw Error('Model HTTP 400')
    return text
  }
  up.length = 0
  host.complete = written()
  await draw({ comment: 'Look.', name: 'moon', description: 'A moon', place: 'beside' })
  const show = { op: 'show', id: 'moon', kind: 'html', title: 'moon' }
  assert.deepEqual(up, [{ ...show, text: '<svg viewBox="0 0 9 9"><circle r="1"/>', place: 'beside' }, { ...show, text: '<svg viewBox="0 0 9 9"><circle r="1"/><rect/></svg><script>go()</script>' }])
  host.complete = written(true)
  await draw({ comment: 'Look.', name: 'sun', description: 'A sun' })
  assert.deepEqual(up.slice(2).map(c => [c.op, c.id]), [['show', 'sun'], ['hide', 'sun']])
  assert.ok(!new ToolHost({ notify() {} }).schemas().some(t => t.function.name === 'draw'))
})

test('the page they see meanwhile is the one that says most about it', async () => {
  const texts = { a: 'Manta rays are fish. '.repeat(20), b: 'Maui has 1.4 million visitors, Kauai has fewer. '.repeat(20) }
  const services = { search: async () => ['a', 'b'].map(p => ({ url: 'https://example.com/' + p, title: p })), read: async url => ({ url, text: texts[url.at(-1)] }) }
  const read = []
  await research({ query: 'Maui Kauai visitors' }, services, async () => 'Kauai.', signal, (label, count, page) => page && read.push(page.title))
  assert.deepEqual(read, ['b'])
})

test('what they ask to see is written first, and then she says one thing about it', async () => {
  const events = [], services = { search: async () => ['http://example.org/b', 'https://example.com/a'].map(url => ({ url, title: 'A' })), read: async url => ({ url, text: 'Maui is busy. Kauai is quiet.' }) }
  const host = new ToolHost({ services, canvas: c => events.push(c), notify: e => events.push(e) })
  const asked = []
  host.complete = async (instruction, input, _signal, _temperature, _most, watch) => {
    asked.push(input)
    if (!/Write down/.test(instruction)) return /blurt/.test(instruction) ? 'Kauai, easily.' : 'Kauai is the quiet one.'
    watch('# Islands\n| Mau')
    if (broken) throw Error('Model HTTP 400')
    return '# Islands\n| Maui | Kauai |'
  }
  let broken = false
  const ask = async (args) => {
    events.length = 0
    await host.call({ name: 'research', arguments: JSON.stringify({ comment: 'One sec.', query: 'Maui Kauai', chart: false, ...args }) }, signal, 'Compare them')
    await host.job.promise
    return events.filter(e => e.op || e.stage === 'done').map(e => e.message || e.text || e.op)
  }
  assert.deepEqual(await ask({ written: true }), ['# Islands', '# Islands\n| Maui | Kauai |', 'Kauai, easily.'])
  assert.match(asked.at(-1), /"made":"# Islands/)
  // The pages it comes from stand under it. A card for them would cover it.
  // What the canvas would refuse is left out, or the table would not go up either.
  assert.ok(events.filter(e => e.op).every(e => e.links.length === 1 && e.links[0].url === 'https://example.com/a'))
  assert.ok(!events.some(e => e.sources))
  assert.match(host.summary.shown, /Maui \| Kauai/) // for what they ask about it next
  broken = true
  assert.deepEqual(await ask({ written: true }), ['# Islands', 'hide', 'Kauai is the quiet one.'])
  assert.deepEqual(await ask({ written: false }), ['Kauai is the quiet one.'])
  const offered = host => host.schemas().find(t => t.function.name === 'research').function.parameters
  assert.ok(offered(host).required.includes('written'))
  assert.ok(!('written' in offered(new ToolHost({ services, notify() {} })).properties))
})

// What the caller's page has after the commands it was sent, and how often all of it was sent.
const page_ = commands => commands.reduce((up, { op, id, kind, append, text }) => {
  assert.ok(op === 'show' && id === 'terminal' && (append ? up.text !== undefined : kind === 'text'))
  return { text: append ? up.text + text : text, whole: up.whole + !append }
}, { whole: 0 })
test('the caller watches the terminal while she types and while it runs', async () => {
  const up = [], events = []
  let print, end
  const host = new ToolHost({ canvas: c => up.push(c), notify: e => events.push(e), space: { close() {}, shell: (command, signal, seen) => {
    print = seen
    return new Promise(resolve => { end = resolve })
  } } })
  const args = JSON.stringify({ command: 'python a.py' })
  host.displayed = true
  for (let at = 1; at <= args.length; at++) host.typing('workspace_shell', args.slice(0, at))
  await pause(130)
  assert.equal(page_(up).text, '$ python a.py')
  const done = host.call({ name: 'workspace_shell', arguments: args }, signal)
  print('one\n')
  await pause(130)
  assert.equal(page_(up).text, '$ python a.py\none\n') // as it comes, not when it is over
  for (let n = 0; n < 500; n++) print('.')
  print('\r\x1b[32mdone\x1b[0m\n')
  end({ exit: 0, output: 'all of it' })
  assert.equal((await done).output, 'all of it')
  await pause(130)
  assert.equal(page_(up).text, '$ python a.py\none\ndone\n')
  assert.ok(up.length < 8, `${up.length} commands`)
  assert.deepEqual(events.map(e => e.stage), ['progress', 'done'])
  assert.ok(host.displayed) // a picture that is up stays

  // the next one goes below it, and comes back even when somebody has put the terminal away
  const next = up.length
  const second = host.call({ name: 'workspace_shell', arguments: '{"command":"ls"}' }, signal)
  end({ exit: 0, output: '' })
  await second
  await pause(130)
  assert.equal(page_(up.slice(next)).text, '$ python a.py\none\ndone\n$ ls\n')
  await host.close()
})
test('files are written and read in the same terminal, and one that is no text is not printed', async () => {
  const up = []
  const host = new ToolHost({ canvas: c => up.push(c), notify() {}, space: { file: async (action, path) => Buffer.from(path === 'a.png' ? 'PNG\0' : action === 'read' ? 'print(1)' : '') } })
  for (const args of [{ action: 'write', path: 'a.py', content: 'print(1)' }, { action: 'read', path: 'a.py' }, { action: 'read', path: 'a.png' }, { action: 'list', path: '.' }])
    await host.call({ name: 'workspace_files', arguments: JSON.stringify(args) }, signal)
  await pause(130)
  assert.equal(page_(up).text, '$ cat > a.py\nprint(1)\n$ cat a.py\nprint(1)\n$ cat a.png\n$ ls .\n')
})
test('a flood of output stays small, and a page without a canvas is sent nothing', async () => {
  const up = [], space = { shell: async (command, signal, seen) => {
    for (let n = 0; n < 300; n++) seen('x'.repeat(1000) + n + '\n')
    return { exit: 0, output: '' }
  } }
  const host = new ToolHost({ canvas: c => up.push(c), notify() {}, space })
  for (let n = 0; n < 3; n++) await host.call({ name: 'workspace_shell', arguments: '{"command":"cat big"}' }, signal)
  await pause(130)
  assert.match(page_(up).text, /x299\n$/)
  assert.ok(page_(up).text.length < 40000)
  const bare = new ToolHost({ notify() {}, space: { shell: async (command, signal, seen) => ({ exit: 0, output: String(typeof seen) }) } })
  bare.typing('workspace_shell', '{"command":"ls"')
  assert.equal((await bare.call({ name: 'workspace_shell', arguments: '{"command":"ls"}' }, signal)).exit, 0)
})
test('the caller can stop a command, and what a program prints comes as it is printed, never half a letter', async () => {
  const host = new ToolHost({ notify() {}, space: { shell: (command, signal) => new Promise((_, no) => signal.addEventListener('abort', () => no(Error('stopped')))) } })
  assert.equal(host.cancel(), false)
  const running = host.call({ name: 'workspace_shell', arguments: '{"command":"sleep 9"}' }, signal)
  assert.equal(host.cancel(), true)
  assert.equal((await running).error, 'Stopped')
  assert.equal(host.cancel(), false)
  const parts = []
  const code = "const b = Buffer.from('né'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 60); setTimeout(() => console.error('oh'), 120)"
  const { output } = await run(process.execPath, ['-e', code], { seen: t => parts.push(t) })
  assert.equal(output.toString(), 'né')
  assert.deepEqual(parts.filter(Boolean), ['n', 'é', 'oh\n'])
})

test('a chart the caller asked for is drawn, or answered in words when the pages hold no figures', async () => {
  const number = +page.text.match(/\d+(?:\.\d+)?/)[0]
  const data = JSON.stringify({ title: 'Total', unit: 'mm', labels: ['A', 'B'], series: [{ name: 'One', values: [number, 1], source: 1 }] })
  for (const [wanted, reply, drawn, space = true] of [[true, data, true], [true, '{}', false], [false, data, false], [undefined, data, false], [true, data, false, false]]) {
    const asked = []
    const host = new ToolHost({ space: space && { shell: async () => ({ output: '{"totals":[1]}' }), file: async () => Buffer.from('png') },
      services: { search: async () => [page], read: async () => page }, notify: () => {} })
    host.complete = async (instruction) => {
      asked.push(/JSON/.test(instruction))
      return asked.at(-1) ? reply : 'It was some.'
    }
    const work = host.work('research', { query: 'rain', chart: wanted }, 'And the rain?', signal, () => {})
    if (drawn) await work.catch(() => {}) // the drawing itself is tested with a workspace
    else assert.equal((await work).message, 'It was some.')
    assert.equal(asked[0], !!wanted && space)
  }
})

test('a line about a chart is words, never its data', () => {
  const data = '```json\n{ "title": "Height", "series": [] }\n```'
  assert.equal(spoken('One is 330 meters, the other 829.8. Here is the chart: ' + data), 'One is 330 meters, the other 829.8.')
  assert.equal(spoken('Much taller! {"title":"Height"}'), 'Much taller!')
  assert.equal(spoken('One thing: it is twice as tall.'), 'One thing: it is twice as tall.')
  assert.equal(spoken(data), '')
})

test('a picture can be made and changed where there is no workspace', async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex'), asked = [], events = []
  const host = new ToolHost({
    images: true, videos: true, notify: e => events.push(e), model: { complete: async (...a) => a[3]('Look at that.') },
    services: { image: async (prompt, ref) => (asked.push([prompt, ref]), png), video: async () => Buffer.from('film') },
  })
  const names = host.schemas(true).map(t => t.function.name)
  assert.ok(names.includes('generate_image') && names.includes('generate_video'))
  assert.ok(!names.includes('workspace_shell') && !names.includes('chart'))
  const make = async args => {
    assert.ok((await host.call({ name: 'generate_image', arguments: JSON.stringify(args) }, AbortSignal.timeout(2000), 'Paint it.')).started)
    await host.job.promise
  }
  await make({ comment: 'Sure.', prompt: 'a hill' })
  await make({ comment: 'Sure.', prompt: 'a red hill', reference: 'image.png' })
  assert.deepEqual(asked, [['a hill', null], ['a red hill', png]])
  assert.deepEqual(events.filter(e => e.stage === 'display').map(e => e.artifacts[0].b64), Array(2).fill(png.toString('base64')))
  await make({ comment: 'Sure.', prompt: 'x', reference: '../../etc/passwd' })
  assert.equal(events.at(-1).stage, 'error')
})
