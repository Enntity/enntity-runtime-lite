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
    const response = await fetch(this.base + '/chat/' + route, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-lloom-request-class': 'foreground',
        'x-sparklive-bank': '0',
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        ...(tools.length ? { tools } : {}),
        reasoning_effort: 'off',
        skip_thinking: true,
        ...options,
      }),
    })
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
    let buffer = '',
      size = 0
    for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
      if ((size += chunk.length) > 512000) throw new Error('Response too large')
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') return [...calls.values()]
        const packet = JSON.parse(data)
        if (packet.error) throw new Error('Model error')
        const delta = packet.choices?.[0]?.delta
        if (typeof delta?.content === 'string' && !calls.size) speak(delta.content)
        for (const part of delta?.tool_calls || []) {
          const index = part.index ?? 0
          if (!Number.isInteger(index) || index < 0 || index >= 4) throw new Error('Excess tool calls')
          const call = calls.get(index) ?? {
            id: '',
            type: 'function',
            function: { name: '', arguments: '' },
          }
          call.id += part.id ?? ''
          call.function.name += part.function?.name ?? ''
          call.function.arguments += part.function?.arguments ?? ''
          if (
            call.function.arguments.length > 8192 ||
            call.function.name.length > 80 ||
            call.id.length > 128
          )
            throw new Error('Oversized call')
          if (index === 0 && part.function?.name) onFunction?.(call.function.name)
          calls.set(index, call)
        }
      }
    }
    throw new Error('Incomplete model response')
  }
}
