import https from 'node:https'
import { lookup } from 'node:dns/promises'
import { publicUrl } from './services.js'

// Leaves out what is no text to read. In one pass: a page can be made so that a pattern takes minutes.
function visible(html) {
  const opens = /<(script|style|nav|header|footer|noscript)\b/gi, unclosed = new Set()
  let kept = '', from = 0
  for (let open; (open = opens.exec(html));) {
    const name = open[1].toLowerCase()
    if (unclosed.has(name)) continue
    const closes = new RegExp(`</${name}[^<>]*>`, 'gi')
    closes.lastIndex = opens.lastIndex
    if (!closes.exec(html)) { unclosed.add(name); continue }
    kept += html.slice(from, open.index) + ' '
    from = opens.lastIndex = closes.lastIndex
  }
  return kept + html.slice(from)
}

const SIGNS = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', szlig: 'ß', deg: '°', times: '×', euro: '€', pound: '£', middot: '·', bull: '•' }
const ACCENTS = { acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308', tilde: '\u0303', cedil: '\u0327', ring: '\u030a' }

export function clean(html) {
  return visible(html).slice(0, 800_000)
    .replace(/[\n\t\r ]+/g, ' ')
    .replace(/<\/(p|div|h[1-6]|tr|li)>|<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]{1,4096}>/g, ' ')
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z])(acute|grave|circ|uml|tilde|cedil|ring)|([a-z]{2,6}));/gi, (all, code, hex, letter, accent, name) => {
      if (letter) return (letter + ACCENTS[accent.toLowerCase()]).normalize('NFC')
      if (name) return SIGNS[name.toLowerCase()] ?? all
      const point = code ? +code : parseInt(hex, 16)
      return point && point <= 0x10ffff ? String.fromCodePoint(point) : all
    })
    .replace(/ +/g, ' ')
    .replace(/\n\s*\n/g, '\n')
    .trim()
}

// Resolve, validate and pin the actual destination on every hop.
async function get(value, signal, accept = 'text/html, text/plain, application/rss+xml', hops = 3) {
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
          Accept: accept,
        },
      },
      resolve,
    )
    req.on('error', reject)
  })
  if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && hops > 0) {
    response.destroy()
    return get(new URL(response.headers.location, url).href, signal, accept, hops - 1)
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
  return Buffer.concat(parts)
}

// What a page shows of itself elsewhere: its name, a line about it and a picture.
export function aboutPage(html, url) {
  // Tag by tag: one pattern over a whole page can take minutes on a page made to be slow.
  const tags = html.match(/<meta\b[^<>]*>/gi) || []
  const meta = (name) => clean(
    tags.find(tag => new RegExp(`(?:property|name)=["']${name}["']`, 'i').test(tag))
      ?.match(/\bcontent=(["'])(.*?)\1/is)?.[2] || '')
  const image = meta('og:image') && new URL(meta('og:image'), url).href
  return {
    title: (meta('og:title') || clean(html.split(/<title\b[^<>]*>/i, 2)[1]?.slice(0, 600).split(/<\/title/i)[0] || '')).slice(0, 120),
    about: (meta('og:description') || meta('description')).slice(0, 240),
    image: image.startsWith('https:') ? image : '',
  }
}

export async function previewPublic(url, signal) {
  const soon = AbortSignal.any([signal, AbortSignal.timeout(6000)])
  const { image, ...page } = aboutPage((await get(url, soon)).toString(), url)
  return { ...page, picture: image && await get(image, soon, 'image/jpeg, image/png, image/webp').catch(() => null) }
}

export async function readPublic(url, signal) {
  const text = clean((await get(url, AbortSignal.any([signal, AbortSignal.timeout(12000)]))).toString())
  if (text.length < 30) throw Error('No readable text')
  return { url, text: text.slice(0, 55000) }
}
export async function searchPublic(q, signal) {
  const query = encodeURIComponent(q)
  const found = []
  try {
    const html = (await get(
      'https://lite.duckduckgo.com/lite/?q=' + query,
      AbortSignal.any([signal, AbortSignal.timeout(7000)]),
    )).toString()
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
    const rss = (await get(
      'https://www.bing.com/search?format=rss&q=' + query,
      AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    )).toString()
    for (const m of rss.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const field = (k) => clean(m[1].match(new RegExp('<' + k + '>(.*?)</' + k + '>', 'is'))?.[1] || '')
      const url = field('link')
      if (url.startsWith('https:'))
        found.push({ title: field('title'), url, snippet: field('description').slice(0, 350) })
    }
  }
  return found.slice(0, 7)
}
