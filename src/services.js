import { webUrl, searchError } from '../packages/runtime-core/tools.js'
import { deadline, imageRequest, inlineImage, mediaRequest, post, webRequest } from '../packages/runtime-core/providers.js'
import { setTimeout as pause } from 'node:timers/promises'
import { previewPublic, readPublic, searchPublic } from './public-web.js'
import { readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP, BlockList } from 'node:net'

const blocked = new BlockList()
for (const [ip, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['192.0.0.0', 24],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['2002::', 16],
])
  blocked.addSubnet(ip, bits, isIP(ip) === 6 ? 'ipv6' : 'ipv4')

export async function publicUrl(value, resolve = lookup) {
  const url = webUrl(value)
  if (
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.includes('.') ||
    url.href.length > 2048
  )
    throw Error('Expected a public link')
  const addrs = await resolve(url.hostname, { all: true, verbatim: true })
  if (!addrs.length || addrs.some((x) => blocked.check(x.address, x.family === 6 ? 'ipv6' : 'ipv4')))
    throw Error('Private network access denied')
  return url.href
}

async function gateway(endpoint, body, signal, key, timeoutMs) {
  const { response, payload } = await webRequest(endpoint, body, {
    key, signal, timeoutMs, maxBytes: 1500000, redirect: 'error',
  })
  if (!response.ok) throw Error('Provider returned ' + response.status)
  return payload
}

export class Services {
  constructor({ base, keyFile, engine }) {
    if (base) {
      const url = new URL(base)
      if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1')
        throw Error('Use HTTPS for the web gateway')
      this.web = url.href.replace(/\/$/, '')
      this.key = keyFile ? readFileSync(keyFile, 'utf8').trim() : ''
    }
    this.engine = engine
  }
  async search(query, signal) {
    const invalid = searchError({ q: query })
    if (invalid) throw Error(invalid)
    if (!this.web) return searchPublic(query, signal)
    const result = await gateway(
      this.web + '/web/search',
      { q: query.slice(0, 350), num: 6, safe: 'active' },
      signal,
      this.key,
      8500,
    ).catch(() => null)
    if (!result?.value?.length) throw Error('Search unavailable')
    return (result.value || [])
      .filter((x) => /^https?:\/\//.test(x.url) && URL.canParse(x.url))
      .map((x) => ({ title: x.title?.slice(0, 170), url: x.url, snippet: x.snippet?.slice(0, 350) }))
  }
  async read(url, signal) {
    if (!this.web) return readPublic(url, signal)
    const checked = await publicUrl(url)
    // A long reader tail must not block the speaking lane. Race an independent
    // HTTPS read only for slow public pages. Neither route forwards gateway keys.
    const local = new AbortController()
    const lane = AbortSignal.any([signal, local.signal])
    const provider = gateway(this.web + '/web/read', { url: checked }, lane, this.key, 9500).then(
      (r) => {
        const text = r.value?.[0]?.content
        if (!text?.trim()) throw Error('Page unavailable')
        return { url: checked, text: text.slice(0, 40000) }
      },
    )
    try {
      return await Promise.any([
        provider,
        pause(1200, null, { signal: lane }).then(() => readPublic(checked, lane)),
      ])
    } finally {
      local.abort()
    }
  }
  preview(url, signal) {
    return previewPublic(url, signal)
  }
  async image(prompt, reference, signal) {
    const { path, body } = imageRequest({
      model: 'qwen-image-2.1-turbo', prompt, size: '512x512', count: 1,
      references: reference ? [{ data: reference }] : [], transport: 'image_b64',
    })
    const { response, data } = await mediaRequest(this.engine + path, post(body, {
      redirect: 'error', signal: deadline(signal, 90000),
    }), { maxBytes: 12000000 })
    const bytes = response.headers.get('content-type')?.startsWith('image/')
      ? data : inlineImage(JSON.parse(data.toString()))?.data
    if (!bytes || bytes.length < 100) throw Error('No generated image')
    return bytes
  }
  async video(prompt, reference, signal) {
    const { data } = await mediaRequest(this.engine + '/videos/generations', post({
      prompt, duration: 4, steps: 4, no_ref: !reference, response_format: 'b64_json', // they are waiting for it
      ...(reference ? { image_b64: reference.toString('base64') } : {}),
    }, { redirect: 'error', signal: deadline(signal, 90000) }), { maxBytes: 12000000 })
    const film = JSON.parse(data.toString()).data?.[0]?.b64_json
    if (!film) throw Error('No clip')
    return Buffer.from(film, 'base64')
  }
}
