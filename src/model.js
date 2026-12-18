import { chatEvents, post } from '../packages/runtime-core/providers.js'
import { mergeToolDelta, toolMessages } from '../packages/runtime-core/turn.js'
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
    const response = await fetch(this.base + '/chat/' + route, post({
      model: this.model,
      messages,
      ...(tools.length ? { tools } : {}),
      reasoning_effort: 'off',
      skip_thinking: true,
      ...options,
    }, {
      signal, redirect: 'error',
      headers: { 'x-lloom-request-class': 'foreground', 'x-sparklive-bank': '0' },
    }))
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Model HTTP ' + response.status)
    }
    return response
  }

  async warm(messages, tools, signal) {
    const r = await this.post('warm', messages, tools, signal, { kv_bank: 0 })
    await r.body?.cancel()
  }

  async complete(messages, tools, signal, speak, options = {}, onFunction) {
    const r = await this.post('completions', messages, tools, signal, {
      stream: true,
      temperature: 0.78,
      max_tokens: 240,
      ...options,
    })
    const calls = new Map()
    for await (const { done, payload, delta } of chatEvents(r, signal, { maxChars: 512000 })) {
      if (done) return toolMessages(calls)
      if (payload.error) throw new Error('Model error')
      if (typeof delta?.content === 'string' && !calls.size) speak(delta.content)
      for (const part of delta?.tool_calls || []) {
        const event = mergeToolDelta(calls, part, {
          fragmentIds: true, maxCalls: 4, maxArgs: 8192, maxName: 80, maxId: 128,
        })
        if (event.index === 0 && event.nameDelta) onFunction?.(event.name)
      }
    }
    throw new Error('Incomplete model response')
  }
}
