// SPDX-License-Identifier: Apache-2.0
// A schema never confers permission. Hosts supply an already scoped catalog.
export function tool(name, description, properties = {}, required = [], closed = true) {
  const parameters = { type: 'object', properties, required }
  if (closed) parameters.additionalProperties = false
  return { type: 'function', function: { name, description, parameters } }
}

export function parseObject(raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('Expected object')
  return value
}

export function valid(value, rule) {
  if (rule.enum && !rule.enum.includes(value)) return false
  switch (rule.type) {
    case 'array':
      return Array.isArray(value) && !(value.length < rule.minItems || value.length > rule.maxItems) &&
        value.every(item => valid(item, rule.items))
    case 'string':
      return typeof value === 'string' && !(value.length > rule.maxLength || value.length < rule.minLength) &&
        (!rule.pattern || new RegExp(rule.pattern).test(value))
    case 'boolean': return typeof value === 'boolean'
    case 'integer':
    case 'number':
      return Number.isFinite(value) && (rule.type !== 'integer' || Number.isInteger(value)) &&
        !(value < rule.minimum || value > rule.maximum)
    default: return false
  }
}

export function checkedArgs(raw, { properties, required = [], additionalProperties }) {
  const args = parseObject(raw)
  for (const key of required) {
    if (!Object.hasOwn(args, key) || (typeof args[key] === 'string' && !args[key].trim()))
      throw Error('Missing argument ' + key)
  }
  for (const [key, value] of Object.entries(args)) {
    if (Object.hasOwn(properties, key) ? !valid(value, properties[key]) : additionalProperties === false)
      throw Error('Invalid argument ' + key)
  }
  return args
}

export function searchError({ q, num, dateRestrict }) {
  if (!valid(q, { type: 'string' }) || !q.trim())
    return "Parameter 'q' (query) is required and must be a non-empty string."
  if (num !== undefined && !valid(Number(num), { type: 'integer', minimum: 1, maximum: 10 }))
    return "Parameter 'num' must be an integer between 1 and 10."
  if (dateRestrict && !/^[dwmy]\d*$/.test(dateRestrict))
    return "Parameter 'dateRestrict' must look like d1, w1, m1, y1."
  return null
}

export function webUrl(raw) {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('Expected HTTP(S)')
  return url
}

export function discover(catalog, { names = [], query = '', keywords = {}, active = [], limit = 6 }) {
  const byName = new Map(catalog.map(t => [t.function.name.toLowerCase(), t]))
  const current = new Map([...active].map(n => [String(n).toLowerCase(), n]))
  const alreadyActive = [], chosen = new Set()
  for (const name of names) {
    const key = name.toLowerCase()
    if (byName.has(key)) chosen.add(byName.get(key))
    else if (current.has(key)) alreadyActive.push(current.get(key))
  }
  const lower = query.toLowerCase()
  const words = new Set(lower.split(/[^a-z0-9]+/).filter(w => w.length > 1))
  const candidates = []
  for (const item of catalog) {
    if (!query || chosen.has(item)) continue
    const { name, description = '' } = item.function
    const hints = (Object.hasOwn(keywords, name) ? keywords[name] : '').toLowerCase()
    const title = name.toLowerCase()
    let score = lower === title ? 10 : 0
    for (const w of words) {
      if (title.includes(w)) score += 4
      if (description.toLowerCase().includes(w)) score++
      if (hints.includes(w)) score += hints.split(/\s+/).includes(w) ? 3 : 1.5
    }
    if (score) candidates.push({ item, score })
  }
  for (const { item } of candidates.sort((a, b) => b.score - a.score)) chosen.add(item)
  const found = [...chosen].slice(0, limit)
  return { found, alreadyActive, remaining: catalog.filter(t => !found.includes(t)).map(t => t.function.name) }
}

const mime = new Map(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  wav: 'audio/wav', mp4: 'video/mp4', csv: 'text/csv', pdf: 'application/pdf', json: 'application/json',
  md: 'text/plain', txt: 'text/plain', py: 'text/plain', js: 'text/plain',
}))

// No path resolution or file access here. Each host specifies its own caps.
export function describeFile(path, limits) {
  const name = path.split('/').pop()
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  const mimeType = mime.get(ext)
  if (!name.includes('.') || !mimeType || !Object.hasOwn(limits, ext)) return null
  const type = mimeType.split('/')[0]
  return { name, type, mimeType, maxBytes: limits[ext] }
}

// The host has already authorized and spawned this child. The shared runner
// has no shell, route, file read or credential permission of its own.
export function collectProcess(child, {
  timeoutMs, signal, stop, maxBytes = Infinity, truncate, abandonMs = 3000,
}) {
  return new Promise(resolve => {
    let timer, abandon, stopped, completed = false
    const streams = { stdout: [], stderr: [] }
    const sizes = { stdout: 0, stderr: 0 }
    function finish(code, error) {
      if (completed) return
      completed = true
      clearTimeout(timer)
      clearTimeout(abandon)
      signal?.removeEventListener('abort', cancel)
      const output = key => truncate
        ? streams[key][0] || ''
        : Buffer.concat(streams[key])
      resolve({ code, error, stopped, stdout: output('stdout'), stderr: output('stderr') })
    }
    function halt(reason) {
      if (stopped || completed) return
      stopped = reason
      abandon = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        finish(null)
      }, abandonMs)
      stop(child)
    }
    const cancel = () => halt('cancelled')
    for (const key of ['stdout', 'stderr']) {
      child[key].on('data', chunk => {
        if (completed || stopped === 'overflow') return
        sizes[key] += chunk.length
        if (sizes.stdout + sizes.stderr > maxBytes) return halt('overflow')
        if (truncate) streams[key][0] = truncate((streams[key][0] || '') + chunk.toString(), sizes[key])
        else streams[key].push(chunk)
      })
    }
    child.once('error', error => finish(null, error))
    child.once('close', code => finish(code))
    timer = setTimeout(() => halt('timeout'), timeoutMs)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
  })
}
