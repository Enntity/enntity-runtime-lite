import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  chatEvents, iterateSse, inlineImage, imageRequest, mediaRequest, post, webRequest,
} from '../packages/runtime-core/providers.js'
import { tool, checkedArgs, describeFile, discover, collectProcess } from '../packages/runtime-core/tools.js'

test('split UTF-8, partial final lines, stream bounds and abort during a blocked read', async () => {
  const bytes = Buffer.from(': ping\r\ndata: 🌦️\r\ndata: [DONE]')
  const response = new Response(new ReadableStream({
    start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close() },
  }))
  const lines = await Array.fromAsync(iterateSse(response))
  assert.deepEqual(lines.map(e => e.data), ['🌦️', '[DONE]'])
  await assert.rejects(Array.fromAsync(iterateSse(new Response('data: never ends'), null, 10)), /large/)
  const stop = new AbortController()
  let cancelled = 0
  const slow = new Response(new ReadableStream({ cancel() { cancelled++ } }))
  const next = iterateSse(slow, stop.signal).next()
  stop.abort()
  await assert.rejects(next, { name: 'AbortError' })
  assert.equal(cancelled, 1)
  assert.equal(slow.body.locked, false)
  const cancelledEarly = new Response(new ReadableStream({ cancel() { cancelled++ } }))
  await assert.rejects(Array.fromAsync(iterateSse(cancelledEarly, stop.signal)), { name: 'AbortError' })
  assert.equal(cancelled, 2)
})

test('chat distinguishes the end marker from EOF and honours the host parsing policy', async () => {
  const data = 'data: {"choices":[{"delta":{"content":"a"}}]}'
  const read = (body, config) => Array.fromAsync(chatEvents(new Response(body), null, config))
  const [event] = await read(data)
  assert.equal(event.delta.content, 'a')
  assert(!event.done)
  const noisy = ['data: invalid', data, 'data: [DONE]', data].join('\n')
  await assert.rejects(read(noisy), SyntaxError)
  assert.deepEqual(await read(noisy, { tolerateMalformed: true }), [event, { done: true }])
})

test('gateway metadata and request headers stay scoped to each host', async () => {
  const result = await webRequest('https://gateway.invalid/web/search', { q: 'rain' }, {
    key: 'test', redirect: 'error', timeoutMs: 500, maxBytes: 2000,
    fetchFn: async (_, options) => {
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers.authorization, 'Bearer test')
      assert.deepEqual(JSON.parse(options.body), { q: 'rain' })
      return Response.json({ error: { message: 'held', retryAfterMs: 500 } }, { status: 429 })
    },
  })
  assert.equal(result.message, 'held')
  assert.equal(result.payload.error.retryAfterMs, 500)
  assert.equal(post({}).headers.authorization, undefined)
  await assert.rejects(webRequest('unused', {}, {
    timeoutMs: 200, maxBytes: 16, fetchFn: async () => new Response('x'.repeat(40)),
  }), /large/)
})

test('three reference transports, no implicit URL fetch and no blind replay', async () => {
  const data = Buffer.from('test')
  const spec = { model: 'image', prompt: 'rain', size: '512x512', references: [{ data }] }
  const form = imageRequest(spec)
  assert.equal(form.path, '/images/edits')
  assert.equal(form.body.get('image[]').size, 4)
  assert.equal(post(form.body).headers['content-type'], undefined)
  assert.equal(imageRequest({ ...spec, transport: 'inline' }).body.image, 'data:image/png;base64,dGVzdA==')
  const edit = imageRequest({ ...spec, transport: 'image_b64' })
  assert.deepEqual(inlineImage(edit.body).data, data)
  assert.equal(inlineImage({ data: [{ url: 'https://example.invalid' }] }), null)
  let count = 0
  await assert.rejects(mediaRequest('unused', post({}, { signal: AbortSignal.timeout(300) }), {
    maxBytes: 100, retryStarting: true,
    fetchFn: async () => { count++; return new Response('overloaded', { status: 503 }) },
  }), /503/)
  assert.equal(count, 1)
})

test('discovery, argument checks and file limits never widen a grant', () => {
  const list = [tool('run', 'shell', { command: { type: 'string' }, flag: { type: 'boolean' } }, ['command'])]
  const { found, alreadyActive } = discover(list, { active: ['read'], names: ['read', 'admin'], query: 'shell' })
  assert.deepEqual(found, list)
  assert.deepEqual(alreadyActive, ['read'])
  const schema = list[0].function.parameters
  for (const arg of ['null', '[]', '{"command":" "}', '{"command":"x","flag":"no"}', '{"command":"x","__proto__":0}'])
    assert.throws(() => checkedArgs(arg, schema))
  assert.equal(describeFile('a.mp4', { png: 4000 }), null)
  assert.equal(describeFile('safe/A.PNG', { png: 4000 }).maxBytes, 4000)
})

test('child output budget covers both streams and cancellation is bounded', async () => {
  for (const reason of ['overflow', 'cancelled', 'timeout']) {
    const controller = new AbortController()
    const child = spawn(process.execPath, ['-e', "process.stdout.write('hi');process.stderr.write('hi');setTimeout(()=>{},2000)"])
    const result = collectProcess(child, {
      signal: controller.signal, timeoutMs: reason === 'timeout' ? 1 : 1500,
      maxBytes: 3, stop: proc => proc.kill('SIGKILL'),
    })
    if (reason === 'cancelled') controller.abort()
    const done = await result
    assert.equal(done.stopped, reason)
    assert(done.stdout.length + done.stderr.length <= 3)
  }
})
