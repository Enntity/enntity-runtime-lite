import https from 'node:https'
import { lookup } from 'node:dns/promises'
import { publicUrl } from './services.js'

export function clean(html) {
  return html
    .replace(/<(script|style|nav|header|footer|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/[\n\t\r ]+/g, ' ')
    .replace(/<\/(p|div|h[1-6]|tr|li)>|<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]{1,4096}>/g, ' ')
    .replace(
      /&(amp|lt|gt|quot|nbsp|#39|#x27);/gi,
      (_, v) =>
        ({ amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', '#39': "'", '#x27': "'" })[v.toLowerCase()],
    )
    .replace(/ +/g, ' ')
    .replace(/\n\s*\n/g, '\n')
    .trim()
}

// Resolve, validate and pin the actual destination on every hop.
async function get(value, signal, hops = 3) {
  let pinned
  const url = await publicUrl(value, async (host) => {
    const a = await lookup(host, { all: true, family: 4 })
    pinned = a[0]
    return a
  })
  if (!url.startsWith('https:')) throw Error('HTTPS required')
  const response = await new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        agent: false,
        signal,
        family: 4,
        autoSelectFamily: false,
        lookup: (_h, _o, cb) => cb(null, pinned.address, pinned.family),
        headers: {
          'User-Agent': 'EnntityLite/0.2 (research client)',
          Accept: 'text/html, text/plain, application/rss+xml',
        },
      },
      resolve,
    )
    req.on('error', reject)
  })
  if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && hops > 0) {
    response.destroy()
    return get(new URL(response.headers.location, url).href, signal, hops - 1)
  }
  if (response.statusCode !== 200) {
    response.destroy()
    throw Error('Public page unavailable')
  }
  const parts = []
  let n = 0
  for await (const chunk of response) {
    if ((n += chunk.length) > 2600000) throw Error('Page too large')
    parts.push(chunk)
  }
  return Buffer.concat(parts).toString()
}

export async function readPublic(url, signal) {
  const text = clean(await get(url, AbortSignal.any([signal, AbortSignal.timeout(12000)])))
  if (text.length < 30) throw Error('No readable text')
  return { url, text: text.slice(0, 55000) }
}
export async function searchPublic(q, signal) {
  const query = encodeURIComponent(q)
  const found = []
  try {
    const html = await get(
      'https://lite.duckduckgo.com/lite/?q=' + query,
      AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    )
    for (const m of html.matchAll(/<a\b([^>]*class=['"]result-link['"][^>]*)>(.*?)<\/a>/gis)) {
      const raw = m[1].match(/href=["']([^"']+)/i)?.[1]
      if (!raw) continue
      const redirect = new URL(raw.replaceAll('&amp;', '&'), 'https://duckduckgo.com/')
      const url = redirect.searchParams.get('uddg') || redirect.href
      if (url.startsWith('https:')) found.push({ title: clean(m[2]), url, snippet: '' })
    }
  } catch {
    signal.throwIfAborted()
  }
  if (!found.length) {
    const rss = await get(
      'https://www.bing.com/search?format=rss&q=' + query,
      AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    )
    for (const m of rss.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const field = (k) => clean(m[1].match(new RegExp('<' + k + '>(.*?)</' + k + '>', 'is'))?.[1] || '')
      const url = field('link')
      if (url.startsWith('https:'))
        found.push({ title: field('title'), url, snippet: field('description').slice(0, 350) })
    }
  }
  return found.slice(0, 7)
}
