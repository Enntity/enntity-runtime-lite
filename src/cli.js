#!/usr/bin/env node
import { seenOn } from '../packages/runtime-core/avatar.js'
import { admit, contract, jobUpdate, loadBinding, TurnLedger } from '../packages/runtime-core/call.js'
import { createInterface } from 'node:readline'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { ToolHost } from './host.js'
import { Agent, Memory, LocalModel } from './agent.js'

process.umask(0o077)
const { version } = createRequire(import.meta.url)('../package.json')
const registration = loadBinding(process.env.ENNTITY_CALL_BINDING, 'lite')
let negotiated = false
const ledger = new TurnLedger()
const model = new LocalModel(process.env.LITE_MODEL_BASE, process.env.LITE_MODEL)
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
// What the avatar looks like to the caller right now: only the client knows.
const asked = new Map()
function look(signal) {
  const id = 'look-' + randomUUID()
  return new Promise((resolve, reject) => {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(3000)])
    stop.addEventListener('abort', () => reject(stop.reason), { once: true })
    asked.set(id, (result) => resolve(result?.ok && typeof result.jpegBase64 === 'string' ? result.jpegBase64 : undefined))
    send({ id, method: 'enntity/perception/snapshot', params: { sessionId, camera: 'self' } })
  }).finally(() => asked.delete(id))
}
let pause
function discardPause() {
  pause?.controller.abort()
  pause = undefined
}

const words = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
let presentation, sessionId, agent, boundProfile, active, lastTurn, warming, host, binding, trusted

const limit = process.argv.slice(2).find(arg => arg.startsWith('--thinking-tokens='))
if (limit && !/^--thinking-tokens=(?:[0-9]|1[0-9]|2[0-8])$/.test(limit))
  throw new RangeError('Expected --thinking-tokens=0 through --thinking-tokens=28')
const maxThinkingTokens = limit ? Number(limit.split('=')[1]) : undefined

function open(profile) {
  const path = (profile && process.env.LITE_MEMORY) || undefined
  return new Agent({ host, ...presentation, maxThinkingTokens, profile, model, memory: new Memory(path) })
}

// A call is about one caller, from the first thing that is read or said on.
function bind(profile) {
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
}

function update(turnId, { text, tone, tool, action, canvas, speechComplete, toolOpening }) {
  const update = {
    sessionUpdate: tool ? 'tool_call_update' : 'agent_message_chunk',
    _meta: { [contract.turn]: turnId },
  }
  if (toolOpening) update._meta['enntity/toolOpening'] = toolOpening
  if (tone) update._meta['enntity/voiceTone'] = tone
  if (speechComplete) update._meta[contract.speech] = true
  else if (action) update._meta[contract.action] = action
  else if (canvas) update._meta['enntity/canvas'] = canvas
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
      persona: registration && typeof avatar.persona === 'string' ? avatar.persona : '',
      manner: registration ? { like: words(avatar.manner?.like, 80), talk: words(avatar.manner?.talk, 4000) } : {},
      display: meta['enntity/presentation']?.litePalette === true,
      gestures: avatar.learnsGestures === true && Array.isArray(avatar.gestures)
        ? avatar.gestures.filter(g => typeof g === 'string' && /^[a-z0-9-]{1,40}$/.test(g)).slice(0, 48) : undefined,
      tones: registration && avatar.tones && typeof avatar.tones === 'object'
        ? Object.fromEntries(Object.entries(avatar.tones).filter(([tone, when]) => /^[a-z]{1,16}$/.test(tone) && words(when, 120)).slice(0, 12)
          .map(([tone, when]) => [tone, words(when, 120)])) : undefined,
      canvas: !!meta['enntity/presentation']?.canvas,
      look: params.clientCapabilities?.['enntity/perception/snapshot'] === 1 ? look : undefined,
      dreams: Array.isArray(avatar.dreams) ? ['me', 'scene'].filter(kind => avatar.dreams.includes(kind)) : undefined,
    }
    return reply({
      protocolVersion: 1,
      agentCapabilities: { promptCapabilities: { image: true } },
      agentInfo: { name: 'enntity-runtime-lite', version },
      _meta: {
        'enntity/entityName': presentation.name,
        'enntity/entityId': registration?.subject || presentation.avatar,
        [contract.hello]: hello,
        'enntity/runtimeRelease': `lite-${version}`,
        'enntity/clientApi': {
          version: 1,
          features: {
            avatarActions: true,
            liteDrafts: true,
            callPause: true,
            callMoments: true,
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
    const mine = active && (ledger.matches(turnId) || (!registration && turnId == null && method === 'session/cancel'))
    if (method === 'session/cancel' && typeof meta['sparklive/heard'] === 'string' && (mine || (!active && turnId && turnId === lastTurn)))
      agent.heard(meta['sparklive/heard'].slice(0, 4096))
    if (mine) {
      if (method === 'session/cancel') active.controller.abort()
      else {
        lastTurn = turnId
        active.gate.resolve()
      }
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
        presentation.dreams?.includes('scene'), // its engine films
        presentation.canvas && (canvas => update(lastTurn, { canvas })),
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
  if (method === 'session/pause') {
    if (active || (warming && !params.failed && !host?.job) || pause || host?.awaiting || !sessionId) return reply({})
    warming?.abort() // they are waiting for this word
    const attempt = pause = { controller: new AbortController(), id: randomUUID() }
    try {
      const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(params.failed || host?.job ? 4000 : 1400)])
      const proposal = await agent.pause(signal, typeof params.failed === 'string' ? params.failed.slice(0, 40) : undefined, host?.job?.stage)
      if (pause !== attempt || !proposal || signal.aborted) return reply({})
      attempt.proposal = proposal
      return reply({ id: attempt.id, line: proposal.line })
    } finally {
      if (pause === attempt && !attempt.proposal) discardPause()
    }
  }
  if (method === 'session/discard_pause' || method === 'session/pause_spoken') {
    if (!pause || (method === 'session/pause_spoken' && params.id !== pause.id)) return reply({ ok: false })
    const proposal = pause.proposal
    discardPause()
    if (method === 'session/pause_spoken' && proposal && !active && agent.history.at(-1) === proposal.last) {
      proposal.last.content += ' ' + proposal.line
      return reply({ ok: true })
    }
    return reply({ ok: false })
  }
  if (method === 'session/warm') {
    if (active) return reply({ ok: false })
    if (meta['enntity/profile']) bind(meta['enntity/profile'])
    warming?.abort()
    const reading = (warming = new AbortController())
    try {
      const there = seenOn(meta)
      await agent.warm(there.scene, there.canvas, AbortSignal.any([reading.signal, AbortSignal.timeout(60_000)])) // after the voice of the last reply
      return reply({ ok: true })
    } catch {
      return reply({ ok: false })
    } finally {
      if (warming === reading) warming = undefined
    }
  }
  if (method !== 'session/prompt' || id == null || !Array.isArray(params.prompt))
    throw new Error('Bad method')
  if (active?.controller.signal.aborted) await active.finished
  if (active) throw new Error('Busy')
  discardPause()
  warming?.abort()
  const text = params.prompt
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
    .trim()
  const picture = params.prompt.find((p) => p.type === 'image' && p.mimeType === 'image/jpeg' && typeof p.data === 'string')?.data
  bind(meta['enntity/profile'] || null)
  const draft = meta[contract.draft] === true
  if (draft && (typeof turnId !== 'string' || !turnId)) throw new Error('Missing draft id')
  const requestId = turnId ?? (registration ? null : randomUUID())
  ledger.begin(requestId)
  if (!draft) lastTurn = requestId
  const controller = new AbortController()
  const gate = Promise.withResolvers()
  if (!draft) gate.resolve()
  const turn = (active = { id: requestId, controller, gate })
  turn.finished = agent
    .turn({
      text,
      picture,
      signal: controller.signal,
      confirmed: gate.promise,
      ...seenOn(meta),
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
    if (line.length > 5200000) throw new Error() // a file or a camera picture is the longest
    request = JSON.parse(line)
  } catch {
    send({ id: null, error: { code: -32700, message: 'Invalid frame' } })
    return
  }
  if (!request?.method && asked.has(request?.id)) return asked.get(request.id)(request.result)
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
  discardPause()
  warming?.abort()
  active?.controller.abort()
  if (binding) await binding.catch(() => {})
  await Promise.all([host?.close(), Promise.resolve(active?.finished).then(() => agent?.close())])
})
