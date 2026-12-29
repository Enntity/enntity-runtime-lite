import { chatEvents, post } from '../packages/runtime-core/providers.js'
import { mergeToolDelta, toolMessages } from '../packages/runtime-core/turn.js'
import { setTimeout as pause } from 'node:timers/promises'

// Asks something small until there is an answer, or it no longer matters. The engine turns it away while
// there is more urgent work.
export async function patiently(ask, signal) {
  while (!signal.aborted) {
    const answer = await ask(AbortSignal.any([signal, AbortSignal.timeout(5000)])).catch(() => {})
    if (answer) return answer
    await pause(200)
  }
}

const unseen = messages => messages.map(m => Array.isArray(m.content)
  ? { ...m, content: m.content.map(part => part.text ?? 'The picture did not come through: you cannot see it.').join('\n') } : m)

// OpenAI-compatible streaming endpoint. The host chooses the loopback server at startup.
export class LocalModel {
  constructor(base = 'http://127.0.0.1:8791/v1', model = 'default') {
    const url = new URL(base)
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Expected a loopback model URL')
    this.base = url.href.replace(/\/$/, '')
    this.model = model
  }

  async post(route, messages, tools, signal, options) {
    if (this.blind) messages = unseen(messages)
    const { pauseOnly, ...sampling } = options || {}
    const bank = String(sampling.kv_bank ?? 1) // the call has one to itself: whatever else is read there replaces it
    const response = await fetch(this.base + '/chat/' + route, post({
      model: this.model,
      messages,
      ...(tools.length ? { tools } : {}),
      reasoning_effort: 'off',
      skip_thinking: true,
      ...sampling,
    }, {
      signal, redirect: 'error',
      headers: { 'x-lloom-request-class': pauseOnly ? 'background' : 'foreground', 'x-sparklive-bank': bank },
    }))
    if (!response.ok) {
      await response.body?.cancel()
      // A model without eyes answers the words.
      if ([400, 415, 422].includes(response.status) && !this.blind && messages.some(m => Array.isArray(m.content))) {
        const answered = await this.post(route, unseen(messages), tools, signal, options)
        this.blind = true
        return answered
      }
      throw Object.assign(new Error('Model HTTP ' + response.status), { later: response.status === 503 })
    }
    return response
  }

  async warm(messages, tools, signal, options) {
    const r = await this.post('warm', messages, tools, signal, { ...options, kv_bank: 0, continue_final_message: true })
    await r.body?.cancel()
  }

  // How well each choice fits. Nothing while the engine has more urgent work: ask again. A server without
  // a scorer is asked for one word.
  async choose(state, question, choices, signal) {
    const r = await fetch(this.base + '/systemone', post({
      priority: 'background', model: 'qwen4-bank2', remember: false, state,
      questions: { it: { type: 'choice', instructions: question, criteria: choices } },
    }, { signal, redirect: 'error' }))
    if (r.ok) return (await r.json()).answers.it.probabilities
    await r.body?.cancel()
    if (r.status !== 404) return
    let word = ''
    await this.complete([{ role: 'user', content: [state, question,
      ...Object.entries(choices).map(([name, means]) => name + ': ' + means),
      'Answer with one of these words: ' + Object.keys(choices).join(', ') + '.'].join('\n') }],
    [], signal, chunk => { word += chunk }, { pauseOnly: true, max_tokens: 8, temperature: 0 })
    word = word.trim().replace(/\.$/, '').toLowerCase()
    return Object.hasOwn(choices, word) ? { [word]: 1 } : {}
  }

  async complete(messages, tools, signal, speak, options = {}, onFunction) {
    const r = await this.post('completions', messages, tools, signal, {
      stream: true,
      temperature: 0.78,
      top_p: 0.8, // further down there are only slips, such as "what was her like"
      max_tokens: 240,
      ...options,
    })
    const calls = new Map()
    for await (const { done, payload, delta } of chatEvents(r, signal, { maxChars: 512000 })) {
      if (done) return toolMessages(calls)
      if (payload.error) throw Object.assign(new Error('Model error'), { later: payload.error.status === 503 })
      if (typeof delta?.content === 'string' && !calls.size) speak(delta.content)
      for (const part of delta?.tool_calls || []) {
        const event = mergeToolDelta(calls, part, {
          fragmentIds: true, maxCalls: 4, maxArgs: 8192, maxName: 80, maxId: 128,
        })
        if (event.index === 0 && event.argumentsDelta) onFunction?.(event.name, calls.get(0).arguments)
      }
    }
    throw Object.assign(new Error('Incomplete model response'), { later: true })
  }
}
