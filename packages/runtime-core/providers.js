// SPDX-License-Identifier: Apache-2.0
// No routes, credentials, caches or side effects at module load.
import { setTimeout as sleep } from 'node:timers/promises'

export function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

export function post(body, { signal, key, headers = {}, redirect } = {}) {
  const form = body instanceof FormData
  return {
    method: 'POST',
    headers: {
      ...headers,
      ...(key ? { authorization: 'Bearer ' + key } : {}),
      ...(!form ? { 'content-type': 'application/json' } : {}),
    },
    signal,
    ...(redirect ? { redirect } : {}),
    body: form ? body : JSON.stringify(body),
  }
}

export async function readBytes(response, maxBytes, message = 'Response too large') {
  const chunks = []
  let size = 0
  for await (const part of response.body ?? []) {
    if ((size += part.byteLength) > maxBytes) throw Error(message)
    chunks.push(part)
  }
  return Buffer.concat(chunks, size)
}

// Keep retry hints and non-JSON errors available to the owning host.
export async function webRequest(endpoint, args, { timeoutMs, maxBytes, fetchFn = fetch, ...options }) {
  const response = await fetchFn(endpoint, post(args, {
    ...options, signal: deadline(options.signal, timeoutMs),
  }))
  const text = maxBytes == null ? await response.text() : (await readBytes(response, maxBytes)).toString()
  let payload = null
  try { payload = JSON.parse(text) } catch (error) { if (response.ok) throw error }
  const message = response.ok ? '' : String(payload?.error?.message || payload?.error ||
    payload?.message || text.trim() || 'Web service request failed')
  return { response, payload, message }
}

// Only an explicit refusal before admission is retryable. Never replay a
// generation after a lost connection, a timeout or a malformed success.
export async function mediaRequest(url, options, {
  maxBytes, fetchFn = fetch, retryStarting = false, failure, tooLarge,
}) {
  for (;;) {
    const response = await fetchFn(url, options)
    const data = await readBytes(response, maxBytes, tooLarge)
    if (response.ok) return { response, data }
    let error
    try { error = JSON.parse(data.toString()).error } catch { /* may be plaintext */ }
    if (retryStarting && options.signal && [429, 503].includes(response.status) &&
        String(error?.code).toUpperCase() === 'RUNTIME_STARTING') {
      const seconds = Number(response.headers.get('retry-after') ?? NaN)
      const wait = Number.isFinite(seconds) ? seconds * 1000 : 3000
      await sleep(Math.min(30000, Math.max(1000, wait)), undefined, { signal: options.signal })
      continue
    }
    if (failure) throw failure(response, String(error?.message || data.toString()).slice(0, 1000))
    throw Error('Provider returned ' + response.status)
  }
}

export function imageRequest({ model, prompt, size, references = [], transport, format = 'b64_json', count }) {
  const inline = transport === 'inline' && references.length
  const path = references.length && !inline ? '/images/edits' : '/images/generations'
  const values = { model, prompt, size, response_format: format }
  if (count != null) values.n = count
  if (!references.length) return { path, body: values }
  if (inline || transport === 'image_b64') {
    if (references.length !== 1) throw Error('The configured inline image editor accepts exactly one reference image')
    const { data, mimeType = 'image/png' } = references[0]
    const bytes = Buffer.from(data)
    if (inline) {
      if (!['image/png', 'image/jpeg'].includes(mimeType))
        throw Error('The configured inline image editor accepts PNG or JPEG references')
      if (bytes.length > 8 * 1024 * 1024)
        throw Error('The configured inline image editor accepts references of at most 8 MiB')
      delete values.size
      values.image = 'data:' + mimeType + ';base64,' + bytes.toString('base64')
    } else {
      values.image_b64 = bytes.toString('base64')
    }
    return { path, body: values }
  }
  const body = new FormData()
  for (const [field, value] of Object.entries(values)) body.append(field, value)
  for (const [i, ref] of references.entries()) {
    body.append('image[]', new Blob([ref.data], { type: ref.mimeType || 'image/png' }),
      ref.filename || 'reference-' + (i + 1) + '.png')
  }
  return { path, body }
}

export function inlineImage(payload) {
  const image = payload?.data?.[0]
  const encoded = image?.b64_json ?? payload?.image_b64
  if (!encoded || typeof encoded !== 'string') return null
  return { data: Buffer.from(encoded, 'base64'), mimeType: image?.mime_type || image?.mimeType || 'image/png',
    revisedPrompt: image?.revised_prompt || null, source: 'base64' }
}

// OpenAI-compatible streams send one JSON value per data line. Preserve
// partial UTF-8 sequences and bound the stream even before a newline arrives.
export async function* iterateLines(response, signal, maxChars = Infinity) {
  if (!response.body) {
    signal?.throwIfAborted()
    const value = await response.text()
    signal?.throwIfAborted()
    if (value.length > maxChars) throw Error('Response too large')
    yield* value.split('\n')
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}) }
  const check = () => {
    if (signal?.aborted) {
      const error = new Error('Turn aborted', { cause: signal.reason })
      error.name = 'AbortError'
      throw error
    }
  }
  signal?.addEventListener('abort', abort, { once: true })
  let pending = '', length = 0, ended = false
  try {
    check()
    while (!ended) {
      const { done, value } = await reader.read()
      check()
      ended = done
      const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true })
      if ((length += chunk.length) > maxChars) throw Error('Response too large')
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      for (const line of lines) {
        check()
        yield line
      }
    }
    if (pending) yield pending
  } finally {
    signal?.removeEventListener('abort', abort)
    if (!ended) void reader.cancel(signal?.reason).catch(() => {})
    reader.releaseLock()
  }
}

export async function* iterateSse(response, signal, maxChars) {
  for await (const raw of iterateLines(response, signal, maxChars)) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('data:')) yield { event: '', data: line.slice(5).trimStart() }
    else if (line.startsWith('event:')) yield { event: line.slice(6).trim(), data: '' }
  }
}

// Parse once for both hosts. The completion marker is distinct from EOF.
// The host decides whether a finish_reason alone permits a successful turn.
export async function* chatEvents(response, signal, { maxChars, tolerateMalformed = false } = {}) {
  for await (const { data } of iterateSse(response, signal, maxChars)) {
    if (!data) continue
    if (data === '[DONE]') {
      yield { done: true }
      return
    }
    let payload
    try { payload = JSON.parse(data) } catch (error) {
      if (tolerateMalformed) continue
      throw error
    }
    const choice = payload?.choices?.[0]
    yield { payload, choice, delta: choice?.delta || {} }
  }
}
