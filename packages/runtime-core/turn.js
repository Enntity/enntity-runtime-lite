// SPDX-License-Identifier: Apache-2.0
// Pure, per-invocation mechanics. Host code owns context, grants and commits.
export function* rounds({ first = 0, limit = Infinity, signal, check = s => s?.throwIfAborted() } = {}) {
  for (let index = first; index < limit; ++index) {
    check(signal)
    yield index
  }
}

export function* toolSteps(calls, signal, check = s => s?.throwIfAborted()) {
  for (const entry of calls.entries()) {
    check(signal)
    yield entry
  }
}

export function jobScope(ms, parent) {
  const controller = new AbortController()
  const timeout = new AbortController()
  const expire = parent ? timeout : controller
  const timer = setTimeout(() => expire.abort(new DOMException('Job timed out', 'TimeoutError')), ms)
  timer.unref?.()
  const signal = parent ? AbortSignal.any([controller.signal, parent, timeout.signal]) : controller.signal
  const dispose = () => clearTimeout(timer)
  signal.addEventListener('abort', dispose, { once: true })
  if (signal.aborted) dispose()
  return { controller, signal, dispose }
}

export function coerceToolArgumentsFragment(value) {
  if (value == null) return { append: '', replace: null }
  if (typeof value !== 'object') return { append: String(value), replace: null }
  try { return { append: '', replace: JSON.stringify(value) } }
  catch { return { append: '', replace: null } }
}

export function applyToolArgumentsFragment(call, value) {
  const { append, replace } = coerceToolArgumentsFragment(value)
  if (replace == null) call.arguments += append
  else if (call.arguments === '{}' || replace.length >= call.arguments.length) call.arguments = replace
  return replace ?? append
}

// Some providers fragment IDs, others resend the ID in every packet.
export function mergeToolDelta(calls, delta, { fragmentIds, maxCalls, maxName, maxArgs, maxId } = {}) {
  const index = delta.index ?? 0
  if (!Number.isSafeInteger(index) || index < 0 || index >= maxCalls) throw new Error('Excess tool calls')
  const call = calls.get(index) ?? { id: fragmentIds ? '' : 'tool-' + index, name: '', arguments: '' }
  const nameDelta = delta.function?.name || ''
  if (delta.id) call.id = (fragmentIds ? call.id : '') + delta.id
  call.name += nameDelta
  const argumentsDelta = applyToolArgumentsFragment(call, delta.function?.arguments ?? delta.arguments)
  if (call.arguments.length > maxArgs || call.name.length > maxName || call.id.length > maxId)
    throw new Error('Oversized call')
  calls.set(index, call)
  return { index, id: call.id, name: call.name, nameDelta, argumentsDelta, argumentsChars: call.arguments.length }
}

export function toolMessages(calls) {
  return [...calls.values()].map(({ id, name, arguments: args }) =>
    ({ id, type: 'function', function: { name, arguments: args } }))
}
