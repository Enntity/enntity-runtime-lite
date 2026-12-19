// SPDX-License-Identifier: Apache-2.0
import { createHmac, timingSafeEqual } from 'node:crypto'
import { openSync, closeSync, fstatSync, readFileSync, constants } from 'node:fs'
import contract from './contract.json' with { type: 'json' }
export { contract }

function requireValid(ok) {
  if (!ok) throw new Error('Call identity mismatch')
}

// Read only the launcher's record. Never accept credentials or a path from ACP.
export function loadBinding(path, expected, subject) {
  if (!path) return null
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    requireValid(stat.isFile() && stat.size < 8192 && !(stat.mode & 0o077))
    const b = JSON.parse(readFileSync(fd, 'utf8'))
    requireValid(b.version === 1 && b.kind === expected && (!subject || b.subject === subject)
      && [b.subject, b.pack].every(v => typeof v === 'string' && /^[a-zA-Z0-9_.@-]{1,128}$/.test(v))
      && typeof b.key === 'string' && /^[a-f0-9]{64}$/.test(b.key))
    return Object.freeze(b)
  } finally { closeSync(fd) }
}

const recent = new Map()
function mac(binding, role, nonce, issued) {
  const message = [contract.version, role, binding.kind, binding.subject, binding.pack, nonce, issued]
  return createHmac('sha256', Buffer.from(binding.key, 'hex')).update(JSON.stringify(message)).digest('hex')
}

// Verify on initialize, before adopting a human or opening a caller notebook.
// Repeat every connection. A configured call cannot fall back to unsigned ACP.
export function admit(binding, meta, expected, subject, options = {}) {
  const offer = meta[contract.hello]
  const pack = meta['enntity/presentation']?.avatar?.packId
  const kind = expected
  requireValid(['full', 'lite'].includes(kind))
  const policy = contract.policy[kind === 'full' ? 'persistent' : 'session']
  const hello = { version: contract.version, ...policy, ...options }
  if (!binding) {
    requireValid(offer === undefined)
    return hello
  }
  requireValid(binding.kind === kind && binding.subject === subject && binding.pack === pack)
  requireValid(offer?.version === contract.version && offer.kind === kind &&
    offer.pack === pack && offer.subject === subject && Number.isSafeInteger(offer.issued)
    && typeof offer.nonce === 'string' && /^[a-f0-9]{64}$/.test(offer.nonce)
    && typeof offer.proof === 'string' && /^[a-f0-9]{64}$/.test(offer.proof))
  const now = Date.now()
  const { nonce, issued } = offer
  requireValid(Math.abs(now - issued) <= 60000 && !recent.has(nonce))
  requireValid(timingSafeEqual(Buffer.from(offer.proof), Buffer.from(mac(binding, 'bridge', nonce, issued))))
  for (const [id, until] of recent) if (now > until) recent.delete(id)
  requireValid(recent.size < 8192)
  recent.set(nonce, issued + 60000)
  return { ...hello, kind, subject, pack, nonce, proof: mac(binding, 'runtime', nonce, issued) }
}

// One ledger per authenticated connection. Keep consumed IDs even after a
// cancellation: an uncertain operation must never be executed a second time.
export class TurnLedger {
  #seen = new Set()
  #current = null
  begin(id) {
    if (this.#current || typeof id !== 'string' || !id || id.length > 128 ||
        this.#seen.has(id) || this.#seen.size >= 4096) throw new Error('Unknown or repeated turn')
    this.#seen.add(id)
    this.#current = id
  }
  matches(id) { return !!this.#current && this.#current === id }
  end(id) { if (this.matches(id)) this.#current = null }
}

export function jobUpdate({ id, stage, name, ...fields }) {
  requireValid(typeof id === 'string' && id.length > 0 && typeof stage === 'string')
  return { sessionUpdate: 'tool_call_update', toolCallId: id,
    status: ({ done: 'completed', error: 'failed', cancelled: 'failed' })[stage] || 'in_progress',
    _meta: { [contract.job]: { ...fields, id, stage, name } } }
}
