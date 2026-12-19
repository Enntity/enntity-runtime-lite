#!/usr/bin/env node
import { admit, contract, jobUpdate, loadBinding, TurnLedger } from '../packages/runtime-core/call.js'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { ToolHost } from './host.js'
import { Agent, Memory, LocalModel } from './agent.js'

process.umask(0o077)
const registration = loadBinding(process.env.ENNTITY_CALL_BINDING, 'lite')
let negotiated = false
const ledger = new TurnLedger()
const model = new LocalModel(process.env.LITE_MODEL_BASE, process.env.LITE_MODEL)
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
let presentation, sessionId, agent, boundProfile, active, warming, host, binding, trusted

function open(profile) {
  const path = profile ? process.env.LITE_MEMORY : undefined
  return new Agent({ host, ...presentation, profile, model, memory: new Memory(path) })
}

function update(turnId, { text, tool, action, speechComplete, toolOpening }) {
  const update = {
    sessionUpdate: tool ? 'tool_call_update' : 'agent_message_chunk',
    _meta: { [contract.turn]: turnId },
  }
  if (toolOpening) update._meta['enntity/toolOpening'] = toolOpening
  if (speechComplete) update._meta[contract.speech] = true
  else if (action) update._meta[contract.action] = action
  else if (tool) {
    update.toolCallId = randomUUID()
    update.status = tool.ok ? 'completed' : 'failed'
    update._meta[negotiated ? contract.tool : 'enntity/liteTool'] = tool
  } else update.content = { type: 'text', text }
  send({ method: 'session/update', params: { sessionId, update } })
}

async function handle({ id, method, params = {} }) {
  const reply = (result) => {
    if (id != null) send({ id, result })
  }
  const meta = params._meta || {}
  if (method === 'initialize' && !presentation) {
    const avatar = meta['enntity/presentation']?.avatar || {}
    if (!registration && (params.clientInfo?.name === 'sparklive' || params.clientCapabilities?.[contract.hello]))
      throw new Error('SparkLive requires a trusted registration')
    const hello = admit(registration, meta, 'lite', registration?.subject)
    negotiated = !!registration || params.clientCapabilities?.['enntity/call'] === 1
    presentation = {
      name: String(avatar.displayName || 'Assistant')
        .replace(/[\r\n]/g, ' ')
        .slice(0, 64),
      avatar: String(avatar.packId || 'default').slice(0, 128),
      gestures: Array.isArray(avatar.gestures) ? avatar.gestures : [],
      autonomic: meta['enntity/presentation']?.liteAutonomic === true,
      casual: meta['enntity/presentation']?.liteDelivery === 'casual',
      display: meta['enntity/presentation']?.litePalette === true,
    }
    return reply({
      protocolVersion: 1,
      agentInfo: { name: 'enntity-runtime-lite', version: '0.5.0-rc.1' },
      _meta: {
        'enntity/entityName': presentation.name,
        'enntity/entityId': registration?.subject || presentation.avatar,
        [contract.hello]: hello,
        'enntity/runtimeRelease': 'lite-0.5.0-rc.1',
        'enntity/clientApi': {
          version: 1,
          features: {
            avatarActions: true,
            liteDrafts: true,
            voiceTransport: true,
            continuousPresence: false,
          },
        },
      },
    })
  }
  if (method === 'session/new' && presentation && !sessionId) {
    sessionId = randomUUID()
    agent = open()
    return reply({ sessionId })
  }
  if (!sessionId || params.sessionId !== sessionId) throw new Error('Invalid session')
  const turnId = meta[contract.turn]
  if (method === 'session/cancel' || method === 'session/commit') {
    if (active && (ledger.matches(turnId) || (!registration && turnId == null && method === 'session/cancel'))) {
      if (method === 'session/cancel') active.controller.abort()
      else active.gate.resolve()
    }
    return reply({})
  }
  if (method === 'session/authorize' && trusted === undefined && !active) {
    trusted = process.env.LITE_TOOLS === '1' && meta['enntity/tools'] === true
    if (trusted) {
      binding = ToolHost.open(model, (job) =>
        send({
          method: 'session/update',
          params: { sessionId, update: negotiated ? jobUpdate(job) : { sessionUpdate: 'lite_job', job } },
        }),
      )
      host = await binding
      agent.memory.close()
      agent = open(boundProfile)
    }
    return reply({ enabled: !!host })
  }
  if (host && method === 'session/cancel_job') return reply({ ok: host.cancel() })
  if (host && method === 'session/spoken') {
    if (!host.awaiting || host.awaiting !== params.data?.id) return reply({ ok: false })
    {
      host.awaiting = null
      const last = agent.history.at(-1)
      if (last?.role === 'assistant') last.content += ' ' + host.summary.message
    }
    return reply({ ok: true })
  }
  if (host && method === 'session/displayed') {
    const ok = !!host.sentId && host.sentId === params.data.id
    if (ok) host.displayed = true
    return reply({ ok })
  }
  if (host && method === 'session/upload') {
    const { name, b64 } = params.data
    if (
      !host.space ||
      host.job ||
      active ||
      typeof name !== 'string' ||
      !/^[-a-z0-9_ ]{1,72}\.(txt|csv|js|py|json|md|png|jpe?g|pdf)$/i.test(name) ||
      typeof b64 !== 'string' ||
      b64.length > 5000000
    )
      return reply({ ok: false })
    const path = 'uploads/' + name
    await host.space.file('write', path, Buffer.from(b64, 'base64'), host.controller.signal)
    host.uploaded = path
    return reply({ ok: true, path })
  }
  if (method === 'session/warm') {
    if (active || warming) return reply({ ok: false })
    warming = new AbortController()
    try {
      await agent.warm(AbortSignal.any([warming.signal, AbortSignal.timeout(2500)]))
      return reply({ ok: true })
    } catch {
      return reply({ ok: false })
    } finally {
      warming = undefined
    }
  }
  if (method !== 'session/prompt' || id == null || !Array.isArray(params.prompt))
    throw new Error('Bad method')
  if (active?.controller.signal.aborted) await active.finished
  if (active) throw new Error('Busy')
  warming?.abort()
  const text = params.prompt
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .trim()
  const profile = meta['enntity/profile'] || null
  if (boundProfile === undefined) {
    if (profile) {
      if (typeof profile !== 'string' || !/^[a-f0-9]{64}$/.test(profile)) throw new Error('Bad profile')
      const replacement = open(profile)
      agent.memory.close()
      agent = replacement
    }
    boundProfile = profile
  }
  if (boundProfile !== profile) throw new Error('Profile changed')
  const draft = meta[contract.draft] === true
  if (draft && (typeof turnId !== 'string' || !turnId)) throw new Error('Missing draft id')
  const requestId = turnId ?? (registration ? null : randomUUID())
  ledger.begin(requestId)
  const controller = new AbortController()
  const gate = Promise.withResolvers()
  if (!draft) gate.resolve()
  const turn = (active = { id: requestId, controller, gate })
  turn.finished = agent
    .turn({
      text,
      delivery: meta['sparklive/delivery'],
      signal: controller.signal,
      confirmed: gate.promise,
      emit: (event) => update(turn.id, event),
    })
    .then(
      () => reply({ stopReason: 'end_turn' }),
      (err) => {
        if (controller.signal.aborted) return reply({ stopReason: 'cancelled' })
        send({
          id,
          error: {
            code: -32000,
            message: err.name === 'TimeoutError' ? 'Turn timeout' : 'Local inference failed',
          },
        })
      },
    )
    .finally(() => {
      ledger.end(requestId)
      active = undefined
    })
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', (line) => {
  let request
  try {
    if (line.length > (host ? 5200000 : 65536)) throw new Error()
    request = JSON.parse(line)
  } catch {
    send({ id: null, error: { code: -32700, message: 'Invalid frame' } })
    return
  }
  handle(request).catch(() => {
    if (request?.id != null)
      send({ id: request.id, error: { code: -32602, message: 'Invalid request or busy session' } })
  })
})
process.on('SIGTERM', () => {
  input.close()
  process.stdin.destroy()
})
input.on('close', async () => {
  warming?.abort()
  active?.controller.abort()
  if (binding) await binding.catch(() => {})
  await host?.close()
  await active?.finished
  agent?.memory.close()
})
