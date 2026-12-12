/**
 * Host-half harness: exercises the real plugin module against mock DSH services.
 * This is a development test, not shipped runtime code.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const originalDshHome = process.env.DSH_HOME
const testDshHome = mkdtempSync(join(tmpdir(), 'dsh-link-test-'))
process.env.DSH_HOME = testDshHome
test.after(() => {
  rmSync(testDshHome, { recursive: true, force: true })
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
})

const {
  apply,
  encodePairingCode,
  __testing: { LinkHost, handleApiRoute, handleStreamRoute },
} = await import('../index.js')

const TOKEN = 'ab'.repeat(32)
const PAIRING = encodePairingCode('wss://example.test:8443', TOKEN)

const rawEvents = [
  { type: 'session/title', seq: 1, time: 1, data: { title: '测试会话' } },
  { type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: '你好' }] } },
  { type: 'assistant/message', seq: 3, time: 3, data: { message: { content: [{ type: 'text', text: '你好！' }] } } },
  { type: 'tool/call', seq: 4, time: 4, data: { callId: 't1', name: 'bash', arguments: '{"command":"ls"}' } },
  { type: 'tool/result', seq: 5, time: 5, data: { message: { toolCallId: 't1', content: [{ type: 'text', text: 'ok' }] } } },
  { type: 'turn/end', seq: 6, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
]
const records = () => rawEvents.map((event) => ({ type: 'event', event }))

function makeCredentialStore() {
  const records = new Map()
  return {
    async readRecord(key) {
      return records.get(key)
    },
    async describeRecord(key) {
      return { configured: records.has(key) }
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
    entries: records,
  }
}

function makeWav(seconds = 0.3) {
  const sampleRate = 16000
  const samples = Math.floor(sampleRate * seconds)
  const buffer = Buffer.alloc(44 + samples * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + samples * 2, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(Math.sin((index / sampleRate) * 440 * Math.PI * 2) * 8000)
    buffer.writeInt16LE(value, 44 + index * 2)
  }
  return buffer
}

function makeFakeSession(id) {
  const events = []
  let seq = 0
  return {
    id,
    events,
    get seq() {
      return seq
    },
    snapshotEvents() {
      return events
    },
    append(type, data, options) {
      const event = { type, seq: ++seq, time: seq, data, ...(options?.surfaceOp === undefined ? {} : { surfaceOp: options.surfaceOp }), ...(options?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: options.sourceEventSeqs }) }
      events.push(event)
      return event
    },
  }
}

function makeServices() {
  const credentials = makeCredentialStore()
  const liveSessions = new Map()
  const sessionController = {
    async list() {
      return {
        items: [
          {
            sessionId: 'session-a',
            updatedAt: 9,
            running: false,
            agentAvailable: true,
            blank: false,
            cwd: '/tmp/project',
            projections: { kind: 'cached', asOfSeq: 6, values: { title: '测试会话' } },
          },
        ],
      }
    },
    async events(_request, _signal) {
      return { records: records(), cursor: 6, hasMore: false }
    },
    async state() {
      return { active: false, running: false, queue: [], pendingInput: [] }
    },
    async *follow() {
      yield { type: 'snapshot', header: { id: 'session-a' }, cursor: 5, records: records().slice(0, 3), projections: {} }
      for (const record of records().slice(3)) yield { type: 'event', event: record.event }
    },
    async prompt(request) {
      this.lastPrompt = request
      return { accepted: true }
    },
    async cancel() {
      return { accepted: true }
    },
    async rename(request) {
      return { title: request.title }
    },
    async create(request) {
      this.lastCreate = request
      return { sessionId: 'session-new' }
    },
    selectModelCalls: [],
    async selectModel(request) {
      this.selectModelCalls.push(request)
      if (request === null || typeof request !== 'object' || typeof request.provider !== 'string' || typeof request.model !== 'string') {
        throw new Error('session/model-unavailable: provider and model are required')
      }
      return {
        selected: {
          provider: request.provider,
          model: request.model,
          ...(typeof request.reasoningEffort === 'string' && request.reasoningEffort.length > 0 ? { reasoningEffort: request.reasoningEffort } : {}),
        },
      }
    },
  }
  const speechToText = {
    snapshot() {
      return {
        providers: [
          {
            id: 'sensevoice-local',
            name: 'SenseVoiceSmall',
            languages: ['auto', 'zh', 'en'],
            preparation: { phase: 'standby' },
          },
        ],
        selection: { providerId: 'sensevoice-local', language: 'zh' },
      }
    },
    prepare() {},
    resolve(request) {
      return { ...request, provider: { id: 'sensevoice-local' } }
    },
    async transcribe(spec) {
      return { text: '识别结果', audioSeconds: spec.audio.byteLength / 32000, inferenceSeconds: 0.2 }
    },
  }
  const workspaceRegistry = {
    list() {
      return [{ id: 'ws-1', title: '项目', path: '/tmp/project' }]
    },
  }
  return { credentials, sessionController, speechToText, workspaceRegistry, sessions: { get: (id) => liveSessions.get(id) }, liveSessions }
}

function makeContext(services) {
  const tools = new Map()
  const routes = new Map()
  const sections = []
  const emitted = []
  const ctx = {
    credentials: services.credentials,
    emit(name, payload) {
      emitted.push({ name, payload })
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    get(key) {
      return services[key]
    },
    effect(callback) {
      return callback()
    },
    on(_event, _listener) {
      return () => {}
    },
    inject(_names, callback) {
      callback(ctx)
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, tools, routes, sections, emitted }
}

test('apply registers tools, prompt section, and both API routes', () => {
  const services = makeServices()
  const { ctx, tools, routes, sections } = makeContext(services)
  apply(ctx)
  assert.equal(sections.length, 1)
  assert.equal(routes.size, 2)
  assert.deepEqual([...tools.keys()].sort(), [
    'link_cancel', 'link_create', 'link_debug', 'link_devices',
    'link_prompt', 'link_read', 'link_sessions', 'link_status',
  ])
})

function makeHost(services) {
  const { ctx, emitted } = makeContext(services)
  const host = new LinkHost(ctx)
  host.emitted = emitted
  host.config = {
    version: 1,
    deviceId: 'dev_test',
    deviceName: '测试主机',
    relayUrl: 'wss://example.test:8443',
    language: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  host.token = TOKEN
  host.state = 'connected'
  host.peers = [{ id: 'dev_peer', name: '出差笔记本', platform: 'windows' }]
  return host
}

test('local methods map sessions, history, state, and workspaces', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const info = await host.invokeLocal('device.info')
  assert.equal(info.deviceId, 'dev_test')
  assert.equal(info.speech.available, true)
  assert.equal(info.workspaceDefault, '/tmp/project')

  const list = await host.invokeLocal('session.list')
  assert.equal(list.items[0].title, '测试会话')
  assert.equal(list.items[0].cwd, '/tmp/project')

  const workspaces = await host.invokeLocal('workspace.list')
  assert.equal(workspaces.items[0].workspaceId, 'ws-1')

  const history = await host.invokeLocal('session.history', { sessionId: 'session-a' })
  assert.equal(history.cursor, 6)
  assert.equal(history.title, '测试会话')
  assert.deepEqual(history.records.map((record) => record.kind), ['user', 'assistant', 'tool-call', 'tool-result', 'turn-end'])
  assert.equal(history.records.find((record) => record.kind === 'user').text, '你好')

  const created = await host.invokeLocal('session.create', { cwd: '/tmp/project' })
  assert.equal(created.sessionId, 'session-new')
  const prompt = await host.invokeLocal('session.prompt', { sessionId: 'session-a', text: '继续' })
  assert.deepEqual(prompt, { accepted: true })
  assert.equal(services.sessionController.lastPrompt.content[0].text, '继续')

  const speech = await host.invokeLocal('speech.transcribe', {
    audioBase64: makeWav().toString('base64'),
    language: 'zh',
  })
  assert.equal(speech.text, '识别结果')
})

test('follow streams a snapshot, records, and state frames', async () => {
  const host = makeHost(makeServices())
  const frames = []
  for await (const frame of host.followSession('session-a', new AbortController().signal)) frames.push(frame)
  assert.equal(frames[0].t, 'ready')
  const snapshot = frames.find((frame) => frame.t === 'snapshot')
  // The remote title is a Session-level fact here, not a record: a mirrored
  // title event would cite remote seqs this log does not have.
  assert.equal(snapshot.records.length, 2)
  assert.equal(snapshot.cursor, 5)
  const kinds = frames.filter((frame) => frame.t === 'record').map((frame) => frame.record.kind)
  assert.deepEqual(kinds, ['tool-call', 'tool-result', 'turn-end'])
  assert.ok(frames.some((frame) => frame.t === 'state'))
})

test('HTTP status/save/forget use the credential store and config file', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const call = async (body) => {
    const response = await handleApiRoute(new Request('http://localhost/api/dsh-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), host)
    return { status: response.status, body: await response.json() }
  }
  const initial = await call({ op: 'status' })
  assert.equal(initial.status, 200)
  assert.equal(initial.body.status.configured, true)
  assert.equal(initial.body.status.peers.length, 1)

  const saved = await call({ op: 'save', pairingCode: PAIRING, deviceName: '新名字' })
  assert.equal(saved.body.status.device.name, '新名字')
  assert.equal(saved.body.status.device.id, 'dev_test')
  assert.ok(saved.body.status.pairingCode.startsWith('dshlink1.'))
  assert.ok(existsSync(join(process.env.DSH_HOME, 'dsh-link', 'config.json')))
  assert.ok(services.credentials.entries.has('dsh-link/token'))

  const forgotten = await call({ op: 'forget' })
  assert.equal(forgotten.body.status.configured, false)
  assert.equal(services.credentials.entries.has('dsh-link/token'), false)
  assert.equal(existsSync(join(process.env.DSH_HOME, 'dsh-link', 'config.json')), false)
})

test('HTTP stream route forwards follow frames as NDJSON', async () => {
  const host = makeHost(makeServices())
  host.remoteSubscribe = (_device, _method, _params, handlers) => {
    setTimeout(async () => {
      handlers.onEvent({ t: 'ready', sessionId: 'session-a' })
      handlers.onEvent({ t: 'snapshot', records: [], cursor: -1, state: { running: false } })
      handlers.onEnd()
    }, 0)
    return { cancel() {} }
  }
  const response = await handleStreamRoute(new Request('http://localhost/api/dsh-link/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'follow', deviceId: 'dev_peer', sessionId: 'session-a' }),
  }), host)
  assert.equal(response.status, 200)
  const text = await response.text()
  const lines = text.trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(lines.some((line) => line.type === 'opened'))
  assert.ok(lines.some((line) => line.type === 'snapshot'))
  assert.ok(lines.some((line) => line.type === 'end'))
})

test('pairing import file is consumed once', async () => {
  const services = makeServices()
  const host = makeHost(services)
  host.config = undefined
  host.token = undefined
  writeFileSync(join(process.env.DSH_HOME, 'dsh-link', 'pairing.txt'), `${PAIRING}\n`, { mode: 0o600 })
  await host.importPairingFile()
  assert.equal(host.config.relayUrl, 'wss://example.test:8443')
  assert.equal(services.credentials.entries.get('dsh-link/token').key, TOKEN)
  assert.equal(existsSync(join(process.env.DSH_HOME, 'dsh-link', 'pairing.txt')), false)
  // 0600 on the config document
  const stat = readFileSync(join(process.env.DSH_HOME, 'dsh-link', 'config.json'), 'utf8')
  assert.ok(stat.includes('dev_'))
})

test('cleanup', () => {
  rmSync(process.env.DSH_HOME, { recursive: true, force: true })
})

test('one remote response keeps its narration and tool calls in one assistant message', async () => {
  const { mapWireEvent } = await import('../index.js')
  // The remote log holds one message per model response: narration text and the
  // response's tool calls are sibling blocks, not separate messages.
  const record = mapWireEvent({
    type: 'assistant/message',
    seq: 7,
    time: 7,
    data: {
      turn: 2,
      step: 4,
      message: {
        id: 'm1',
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [
          { type: 'reasoning', text: '想一下' },
          { type: 'text', text: '我先看一下仓库结构。' },
          { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' },
        ],
      },
    },
  })
  assert.equal(record.kind, 'assistant')
  assert.equal(record.text, '我先看一下仓库结构。')
  assert.equal(record.reasoning, '想一下')
  assert.deepEqual(record.toolCalls, [{ callId: 'call-1', name: 'bash', args: '{"command":"ls"}' }])
})

test('a mirrored response carries narration and tool calls in the same message', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-merged')
  services.liveSessions.set('session-merged', session)
  const entry = { localId: 'session-merged', remoteSeq: -1, pendingUserTexts: [] }
  host.appendMirrorRecords(entry, [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    { kind: 'user', seq: 2, time: 2, text: '查一下' },
    {
      kind: 'assistant',
      seq: 3,
      time: 3,
      turn: 1,
      step: 1,
      text: '我先看一下目录。',
      reasoning: '想一下',
      toolCalls: [{ callId: 'c1', name: 'bash', args: '{"command":"ls"}' }],
    },
    { kind: 'tool-call', seq: 4, time: 4, turn: 1, step: 1, callId: 'c1', name: 'bash', args: '{"command":"ls"}' },
    { kind: 'tool-result', seq: 5, time: 5, turn: 1, step: 1, callId: 'c1', name: 'bash', isError: false, text: 'a.txt' },
    { kind: 'turn-end', seq: 6, time: 6, turn: 1, reason: 'completed' },
  ])
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start', 'user/message', 'step/start', 'assistant/message',
    'tool/call', 'tool/result', 'step/end', 'turn/end',
  ])
  // Exactly one message: splitting the text out would let the tool-call message
  // that follows it replace the Step's rendered content.
  const assistant = session.events.find((event) => event.type === 'assistant/message')
  assert.deepEqual(assistant.data.message.content.map((block) => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(assistant.data.message.content[1].text, '我先看一下目录。')
  assert.equal(session.events.find((event) => event.type === 'tool/call').data.callId, 'c1')
})

test('a replayed response does not advertise its tool calls twice', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-replay')
  services.liveSessions.set('session-replay', session)
  // The first session already holds the advertisement; the tool/call record is
  // replayed afterwards, and it must not write a second assistant message.
  host.appendMirrorRecords({ localId: 'session-replay', remoteSeq: -1, pendingUserTexts: [] }, [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    {
      kind: 'assistant',
      seq: 2,
      time: 2,
      turn: 1,
      step: 1,
      text: '开始。',
      toolCalls: [{ callId: 'c7', name: 'bash', args: '{}' }],
    },
  ])
  const entry = { localId: 'session-replay', remoteSeq: 2, pendingUserTexts: [] }
  // A fresh Host re-derives the advertisement state from the log, not memory.
  host.appendMirrorRecords(entry, [
    { kind: 'tool-call', seq: 3, time: 3, turn: 1, step: 1, callId: 'c7', name: 'bash', args: '{}' },
  ])
  assert.equal(session.events.filter((event) => event.type === 'assistant/message').length, 1)
  assert.equal(session.events.filter((event) => event.type === 'tool/call').length, 1)
})

test('mirror records append native tool events instead of folded text', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-mirror')
  services.liveSessions.set('session-mirror', session)
  const entry = { localId: 'session-mirror', remoteSeq: -1, pendingUserTexts: [] }
  const records = [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    { kind: 'user', seq: 2, time: 2, text: '查一下' },
    { kind: 'assistant', seq: 3, time: 3, turn: 1, step: 1, text: '我先看看' },
    { kind: 'tool-call', seq: 4, time: 4, turn: 1, step: 1, callId: 'c1', name: 'bash', args: '{"command":"ls"}' },
    { kind: 'tool-result', seq: 5, time: 5, turn: 1, step: 1, callId: 'c1', name: 'bash', isError: false, text: 'a.txt' },
    { kind: 'turn-end', seq: 6, time: 6, turn: 1, reason: 'completed' },
  ]
  host.appendMirrorRecords(entry, records)
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start', 'user/message', 'step/start', 'assistant/message',
    'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end',
  ])
  const call = session.events.find((event) => event.type === 'tool/call')
  assert.deepEqual(call.data, { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' })
  // The log only replays when an assistant message advertises the call first.
  const advertisementIndex = session.events.findIndex((event) => event.type === 'assistant/message'
    && event.data.message.content.some((block) => block.type === 'tool-call' && block.id === 'c1'))
  assert.ok(advertisementIndex >= 0 && advertisementIndex < session.events.indexOf(call))
  assert.deepEqual(session.events[advertisementIndex].data.message.content, [
    { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"ls"}' },
  ])
  const result = session.events.find((event) => event.type === 'tool/result')
  assert.equal(result.data.message.role, 'tool')
  assert.equal(result.data.message.source.callId, 'c1')
  assert.equal(result.data.message.toolCallId, 'c1')
  assert.deepEqual(result.data.message.content, [{ type: 'text', text: 'a.txt' }])
  assert.deepEqual(result.sourceEventSeqs, [call.seq])
  const assistant = session.events.find((event) => event.type === 'assistant/message')
  assert.equal(assistant.data.turn, 1)
  assert.equal(assistant.data.step, 1)
  assert.ok(!session.events.some((event) => event.type === 'assistant/message'
    && event.data.message.content.some((block) => block.type === 'text' && block.text.includes('远程工具调用'))))
})

test('mirror keeps a Turn and Step the log already opened', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-cursor')
  services.liveSessions.set('session-cursor', session)
  // The persisted cursor claims both are closed while the log has them open —
  // exactly what a process killed between the log append and the store save
  // leaves behind.
  const entry = {
    localId: 'session-cursor',
    remoteSeq: -1,
    pendingUserTexts: [],
    mirrorCursor: { localTurn: 1, localStep: 1, turnOpen: false, stepOpen: false, remoteTurn: 1, remoteStep: 1 },
  }
  host.appendMirrorRecords(entry, [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    { kind: 'user', seq: 2, time: 2, text: '开始' },
    { kind: 'assistant', seq: 3, time: 3, turn: 1, step: 1, text: '好' },
  ])
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start', 'user/message', 'step/start', 'assistant/message',
  ])
  // A second batch must continue the open Step instead of opening another Turn.
  host.appendMirrorRecords(entry, [
    { kind: 'assistant', seq: 4, time: 4, turn: 1, step: 1, text: '继续' },
  ])
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start', 'user/message', 'step/start', 'assistant/message', 'assistant/message',
  ])
  host.appendMirrorRecords(entry, [{ kind: 'turn-end', seq: 5, time: 5, turn: 1, reason: 'completed' }])
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start', 'user/message', 'step/start', 'assistant/message', 'assistant/message', 'step/end', 'turn/end',
  ])
})

test('mirror drops events that cite remote seqs', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-seq')
  services.liveSessions.set('session-seq', session)
  const entry = { localId: 'session-seq', remoteSeq: -1, pendingUserTexts: [] }
  host.appendMirrorRecords(entry, [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    { kind: 'user', seq: 2, time: 2, text: '你好' },
    { kind: 'event', seq: 3, time: 3, type: 'session/title', data: JSON.stringify({ title: '远程标题', messageSeqs: [2], source: { kind: 'provider' } }) },
    { kind: 'event', seq: 4, time: 4, type: 'compaction/start', data: JSON.stringify({ compactionId: 'c1', turn: 1 }) },
    { kind: 'event', seq: 5, time: 5, type: 'command/done', data: JSON.stringify({ commandId: 'cmd-1', kind: 'success', sourceEventSeq: 2 }) },
    { kind: 'event', seq: 6, time: 6, type: 'command/run', data: JSON.stringify({ commandId: 'cmd-2', name: 'help' }) },
    { kind: 'event', seq: 7, time: 7, type: 'command/done', data: JSON.stringify({ commandId: 'cmd-2', kind: 'success', sourceEventSeq: 2 }) },
  ])
  const types = session.events.map((event) => event.type)
  assert.ok(!types.includes('session/title'))
  assert.ok(!types.includes('compaction/start'))
  // A done without a mirrored run names no lifecycle, so it never lands.
  assert.ok(!session.events.some((event) => event.type === 'command/done' && event.data.commandId === 'cmd-1'))
  const adopted = session.events.find((event) => event.type === 'command/done' && event.data.commandId === 'cmd-2')
  assert.ok(adopted !== undefined)
  // The remote sourceEventSeq would point at a different local event.
  assert.equal(adopted.data.sourceEventSeq, undefined)
})

test('mirror settles a tool call whose result never arrives', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-abort')
  services.liveSessions.set('session-abort', session)
  const entry = { localId: 'session-abort', remoteSeq: -1, pendingUserTexts: [] }
  host.appendMirrorRecords(entry, [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    { kind: 'user', seq: 2, time: 2, text: '跑一下' },
    { kind: 'tool-call', seq: 3, time: 3, turn: 1, step: 1, callId: 'c9', name: 'bash', args: '{"command":"ls"}' },
  ])
  host.appendMirrorRecords(entry, [{ kind: 'turn-end', seq: 4, time: 4, turn: 1, reason: 'aborted' }])
  const result = session.events.find((event) => event.type === 'tool/result')
  assert.equal(result.data.message.toolCallId, 'c9')
  assert.equal(result.data.message.isError, true)
  // The repair result lands before the Step closes.
  const types = session.events.map((event) => event.type)
  assert.ok(types.indexOf('tool/result') < types.indexOf('step/end'))
})

test('mirror replays and settles live assistant frames', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-stream')
  services.liveSessions.set('session-stream', session)
  const entry = { localId: 'session-stream', remoteSeq: -1, pendingUserTexts: [] }
  host.publishMirrorAssistantBaseline(entry, session, {
    revision: 0,
    activeAttempt: {
      attemptId: 'attempt-1',
      turn: 2,
      step: 3,
      nextIndex: 2,
      stream: [
        { time: 1, chunk: { type: 'text-delta', text: '你' } },
        { time: 2, chunk: { type: 'text-delta', text: '好' } },
      ],
    },
  })
  const frames = host.emitted.map((item) => item.payload.frame)
  assert.deepEqual(frames.map((frame) => frame.type), ['start', 'chunk', 'chunk'])
  assert.deepEqual(frames.map((frame) => frame.revision), [1, 2, 3])
  assert.deepEqual(frames.map((frame) => frame.index), [undefined, 0, 1])
  assert.deepEqual(frames[0].turn, 1)
  assert.deepEqual(frames[0].step, 1)
  host.appendMirrorRecords(entry, [{ kind: 'assistant', seq: 9, time: 9, turn: 2, step: 3, text: '你好' }])
  const committedSeq = entry.lastCommittedAssistant.seq
  assert.ok(Number.isFinite(committedSeq))
  host.publishMirrorAssistantEnd(entry, session, {
    attemptId: 'attempt-1',
    index: 2,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 999 },
  })
  const end = host.emitted.at(-1).payload.frame
  assert.equal(end.type, 'end')
  assert.deepEqual(end.outcome, { kind: 'committed', eventType: 'assistant/message', seq: committedSeq })
})

test('follow opts into the assistant stream and forwards live frames', async () => {
  const services = makeServices()
  let request
  services.sessionController.follow = async function* (value) {
    request = value
    yield { type: 'snapshot', cursor: 0, records: [], projections: {}, assistantStream: { revision: 3 } }
    yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a', revision: 4, index: 0, time: 1, chunk: { type: 'text-delta', text: '流' } } }
  }
  const host = makeHost(services)
  const frames = []
  for await (const frame of host.followSession('session-a', new AbortController().signal)) frames.push(frame)
  assert.equal(request.assistantStream, true)
  assert.deepEqual(frames.find((frame) => frame.t === 'snapshot').assistantStream, { revision: 3 })
  const streamed = frames.find((frame) => frame.t === 'assistant-stream')
  assert.equal(streamed.frame.index, 0)
  assert.equal(streamed.frame.chunk.text, '流')
})

test('streaming preference persists and gates transient mirror frames', async () => {
  const services = makeServices()
  const host = makeHost(services)
  assert.deepEqual((await host.status()).settings, { streaming: true })

  const off = await host.updateSettings({ streaming: false })
  assert.deepEqual(off.settings, { streaming: false })
  assert.equal(host.streamingEnabled(), false)
  const saved = JSON.parse(readFileSync(join(process.env.DSH_HOME, 'dsh-link', 'config.json'), 'utf8'))
  assert.equal(saved.streaming, false)

  const session = makeFakeSession('session-quiet')
  services.liveSessions.set('session-quiet', session)
  const entry = { localId: 'session-quiet', remoteSeq: -1, pendingUserTexts: [] }
  host.publishMirrorAssistantBaseline(entry, session, {
    revision: 0,
    activeAttempt: { attemptId: 'attempt-off', turn: 1, step: 1, nextIndex: 1, stream: [{ time: 1, chunk: { type: 'text-delta', text: '隐' } }] },
  })
  assert.equal(host.emitted.length, 0)

  const response = await handleApiRoute(new Request('http://localhost/api/dsh-link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'settings', streaming: true }),
  }), host)
  const payload = await response.json()
  assert.equal(response.status, 200)
  assert.deepEqual(payload.status.settings, { streaming: true })
  host.publishMirrorAssistantStart(entry, session, { attemptId: 'attempt-on', turn: 1, step: 1 })
  assert.equal(host.emitted.at(-1).payload.frame.type, 'start')
})

test('changing the streaming setting reopens open mirror watches', async () => {
  const host = makeHost(makeServices())
  let cancelled = 0
  const watched = []
  host.mirrorWatches.set('session-local', { cancel: () => { cancelled += 1 } })
  host.watchMirror = (sessionId) => {
    watched.push(sessionId)
    return { watching: true }
  }
  await host.updateSettings({ streaming: false })
  assert.equal(cancelled, 1)
  assert.deepEqual(watched, ['session-local'])
  await host.updateSettings({ streaming: false })
  assert.equal(cancelled, 1)
  assert.deepEqual(watched, ['session-local'])
})

test('follow without the assistant stream drops live frames and the baseline', async () => {
  const services = makeServices()
  let request
  services.sessionController.follow = async function* (value) {
    request = value
    yield { type: 'snapshot', cursor: 0, records: [], projections: {}, assistantStream: { revision: 3 } }
    yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a', revision: 4, index: 0, time: 1, chunk: { type: 'text-delta', text: '流' } } }
  }
  const host = makeHost(services)
  const frames = []
  for await (const frame of host.followSession('session-a', new AbortController().signal, { assistantStream: false })) frames.push(frame)
  assert.equal(request.assistantStream, false)
  assert.equal(frames.find((frame) => frame.t === 'snapshot').assistantStream, undefined)
  assert.equal(frames.some((frame) => frame.t === 'assistant-stream'), false)
})

test('HTTP stream route strips live frames when streaming is off', async () => {
  const host = makeHost(makeServices())
  host.config = { ...host.config, streaming: false }
  host.remoteSubscribe = (_device, _method, params, handlers) => {
    assert.equal(params.assistantStream, false)
    setTimeout(() => {
      handlers.onEvent({ t: 'ready', sessionId: 'session-a' })
      handlers.onEvent({ t: 'snapshot', records: [], cursor: -1, state: { running: false }, assistantStream: { revision: 2 } })
      handlers.onEvent({ t: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a', revision: 3, index: 0, time: 1, chunk: { type: 'text-delta', text: '隐' } } })
      handlers.onEnd()
    }, 0)
    return { cancel() {} }
  }
  const response = await handleStreamRoute(new Request('http://localhost/api/dsh-link/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'follow', deviceId: 'dev_peer', sessionId: 'session-a' }),
  }), host)
  const lines = (await response.text()).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.some((line) => line.type === 'assistant-stream'), false)
  assert.equal(lines.find((line) => line.type === 'snapshot').assistantStream, undefined)
})

function makeArchiveRegistry() {
  const archived = new Set()
  const deletedWorkspaces = []
  return {
    archived,
    deletedWorkspaces,
    async archiveSession(sessionId) {
      archived.add(sessionId)
    },
    async unarchiveSession(sessionId) {
      archived.delete(sessionId)
    },
    async delete(workspaceId) {
      deletedWorkspaces.push(workspaceId)
    },
    get() {
      return undefined
    },
  }
}

function makeWorkspaceController(archived) {
  return {
    async *follow() {
      yield {
        type: 'baseline',
        value: { items: [], archivedSessionIds: [...archived], pinnedSessionIds: [] },
      }
    },
  }
}

test('mirror mappings that alias one local Session are pruned to the oldest', () => {
  const services = makeServices()
  const host = makeHost(services)
  const device = {
    name: 'peer',
    workspaces: {},
    sessions: {
      'session-real': {
        localId: 'session-mirror-1',
        remoteSeq: 120,
        createdAt: '2026-11-09T13:51:07.816Z',
        mirrorCursor: { remoteTurn: 3 },
      },
      'session-blank-leak': {
        localId: 'session-mirror-1',
        remoteSeq: -1,
        createdAt: '2026-11-15T11:28:44.535Z',
        lastForwardedTurn: 0,
      },
    },
  }
  assert.equal(host.pruneAliasedMappings(device), 1)
  assert.deepEqual(Object.keys(device.sessions), ['session-real'])
  // A single mapping per local Session is left untouched.
  assert.equal(host.pruneAliasedMappings(device), 0)
  assert.deepEqual(Object.keys(device.sessions), ['session-real'])
})

test('mirror sync never unarchives a known mirror Session', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  registry.archived.add('session-mirror')
  services.workspaceRegistry = registry
  services.sessionController.list = async () => ({ items: [{ sessionId: 'session-mirror', cwd: '/tmp/mirror', updatedAt: 1 }] })
  services.liveSessions.set('session-mirror', makeFakeSession('session-mirror'))
  const host = makeHost(services)
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {
          'ws-remote': { localWorkspaceId: 'ws-local', localPath: '/tmp/mirror', title: '项目', remotePath: '/home/p', remoteWorkspaceId: 'ws-remote' },
        },
        sessions: {
          'session-remote': { localId: 'session-mirror', title: '远程会话', remoteSeq: 0, updatedAt: 1, createdAt: '2026-01-01T00:00:00.000Z', workspaceId: 'ws-remote', archiveLocal: true, archiveRemote: true },
        },
      },
    },
  }
  host.remoteCall = async (_peerId, method) => {
    if (method === 'device.info') return { name: '出差笔记本' }
    if (method === 'session.list') return { items: [{ sessionId: 'session-remote', title: '远程会话', cwd: '/tmp/mirror', updatedAt: 2, blank: false, parentSessionId: null }] }
    if (method === 'workspace.list') return { items: [] }
    if (method === 'workspace.snapshot') return { archivedSessionIds: ['session-remote'] }
    return {}
  }
  host.ensureRemoteProjectWorkspace = async () => ({ workspace: { id: 'ws-local', attachSession: async () => {} }, key: '', directory: '/tmp/mirror' })
  host.syncMirrorHistory = async () => {}
  await host.syncPeerMirrors(host.peers[0])
  assert.equal(registry.archived.has('session-mirror'), true)
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  assert.equal(entry.offlineHidden, undefined)
  assert.equal(entry.archiveLocal, true)
})

test('offline peers keep cached mirror sessions and workspaces without archiving', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  host.peers = []
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: { 'ws-remote': { localWorkspaceId: 'ws-local', localPath: '/tmp/mirror' } },
        sessions: { 'session-remote': { localId: 'session-mirror', workspaceId: 'ws-remote', archiveLocal: false, archiveRemote: false } },
      },
    },
  }
  await host.pruneOfflinePeerWorkspaces()
  const device = host.mirrors.devices.dev_peer
  assert.equal(device.sessions['session-remote'].localId, 'session-mirror')
  assert.equal(device.sessions['session-remote'].offlineHidden, undefined)
  assert.equal(device.sessions['session-remote'].archiveLocal, false)
  assert.equal(registry.archived.has('session-mirror'), false)
  assert.deepEqual(registry.deletedWorkspaces, [])
  assert.deepEqual(Object.keys(device.workspaces), ['ws-remote'])
})

test('offline prune restores legacy temporary archives from the saved direction', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  const attached = []
  registry.get = (workspaceId) => workspaceId === 'ws-local'
    ? { id: workspaceId, attachSession: async (sessionId) => attached.push(sessionId) }
    : undefined
  registry.archived.add('session-mirror')
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  host.peers = []
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: { 'ws-remote': { localWorkspaceId: 'ws-local', localPath: '/tmp/mirror' } },
        sessions: {
          'session-remote': {
            localId: 'session-mirror', workspaceId: 'ws-remote', archiveLocal: true,
            archiveRemote: false, archiveDesired: false, offlineHidden: true,
          },
        },
      },
    },
  }
  await host.pruneOfflinePeerWorkspaces()
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  assert.equal(registry.archived.has('session-mirror'), false)
  assert.deepEqual(attached, ['session-mirror'])
  assert.equal(entry.archiveLocal, false)
  assert.equal(entry.offlineHidden, undefined)
  assert.equal(entry.restorePending, undefined)
})

test('v1 mirror migration preserves local Session mappings without archiving them', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  host.mirrors = {
    version: 1,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaceId: 'ws-v1',
        workspacePath: '/tmp/old-mirror',
        sessions: {
          'session-remote': { localId: 'session-mirror', title: '远程会话', archiveDesired: false },
        },
      },
    },
  }
  await host.migrateMirrors()
  const device = host.mirrors.devices.dev_peer
  assert.equal(host.mirrors.version, 2)
  assert.equal(device.sessions['session-remote'].localId, 'session-mirror')
  assert.equal(device.sessions['session-remote'].archiveDesired, false)
  assert.equal(device.sessions['session-remote'].workspaceId, '')
  assert.deepEqual(registry.deletedWorkspaces, ['ws-v1'])
  assert.equal(registry.archived.has('session-mirror'), false)
})

test('repair keeps an unmapped local mirror Session instead of archiving its history', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  host.mirrors = { version: 2, devices: {} }
  const cwd = `${host.mirrorDirFor('dev_peer')}/ws-remote`
  services.sessionController.list = async () => ({ items: [{ sessionId: 'session-orphan', cwd, updatedAt: 1 }] })
  await host.repairMirrorSessions()
  assert.equal(registry.archived.has('session-orphan'), false)
})

test('startup preserves a corrupt mirror until a remote replacement is available', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  registry.get = (workspaceId) => workspaceId === 'ws-local'
    ? { id: workspaceId, attachSession: async () => {} }
    : undefined
  services.workspaceRegistry = registry
  services.sessions.events = async () => { throw new Error('Session is corrupt') }
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  const cwd = `${host.mirrorDirFor('dev_peer')}/ws-remote`
  services.sessionController.list = async () => ({ items: [{ sessionId: 'session-local-mirror', cwd, updatedAt: 1 }] })
  const entry = { localId: 'session-local-mirror', workspaceId: 'ws-remote', writerVersion: 2 }
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: { 'ws-remote': { localWorkspaceId: 'ws-local' } },
        sessions: { 'session-remote': entry },
      },
    },
  }
  await host.repairMirrorSessions()
  assert.equal(entry.needsRebuild, true)
  assert.equal(registry.archived.has('session-local-mirror'), false)
})

test('a missing remote mirror source never archives the last local Session', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  registry.get = (workspaceId) => workspaceId === 'ws-local'
    ? { id: workspaceId, attachSession: async () => {} }
    : undefined
  services.workspaceRegistry = registry
  services.liveSessions.set('session-old-local', makeFakeSession('session-old-local'))
  let creates = 0
  services.sessionController.create = async (request) => {
    creates += 1
    return { sessionId: request.sessionId }
  }
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  const entry = { localId: 'session-old-local', workspaceId: 'ws-remote', archiveLocal: true, archiveRemote: false }
  const device = {
    name: '出差笔记本',
    workspaces: { 'ws-remote': { localWorkspaceId: 'ws-local' } },
    sessions: { 'session-remote-missing': entry },
  }
  host.remoteCall = async () => {
    throw new Error('session not found on remote')
  }
  const rebuilt = await host.rebuildMirrorSession('dev_peer', device, 'session-remote-missing', entry)
  assert.equal(rebuilt, false)
  assert.equal(creates, 0)
  assert.equal(registry.archived.has('session-old-local'), false)
  assert.equal(device.sessions['session-remote-missing'].localId, 'session-old-local')
})

test('a successful mirror rebuild archives the old copy only after the replacement is replayable', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  const attached = []
  registry.get = (workspaceId) => workspaceId === 'ws-local'
    ? { id: workspaceId, attachSession: async (sessionId) => attached.push(sessionId) }
    : undefined
  services.workspaceRegistry = registry
  services.liveSessions.set('session-old-local', makeFakeSession('session-old-local'))
  services.sessions.events = async () => ({ records: [] })
  services.sessionController.create = async (request) => {
    services.liveSessions.set(request.sessionId, makeFakeSession(request.sessionId))
    return { sessionId: request.sessionId }
  }
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  host.remoteCall = async (_peerId, method) => {
    assert.equal(method, 'session.history')
    return { records: [], title: '远程会话' }
  }
  const entry = { localId: 'session-old-local', workspaceId: 'ws-remote', archiveLocal: false, archiveRemote: false, archiveDesired: false }
  const device = {
    name: '出差笔记本',
    workspaces: { 'ws-remote': { localWorkspaceId: 'ws-local' } },
    sessions: { 'session-remote': entry },
  }
  const rebuilt = await host.rebuildMirrorSession('dev_peer', device, 'session-remote', entry)
  assert.equal(rebuilt, true)
  assert.notEqual(entry.localId, 'session-old-local')
  assert.equal(registry.archived.has('session-old-local'), true)
  assert.equal(registry.archived.has(entry.localId), false)
  assert.deepEqual(attached, [entry.localId])
})

test('archive reconcile follows user changes and restores offline-hidden mirrors', async () => {  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  const calls = []
  host.saveMirrorStore = () => {}
  host.remoteCall = async (_peerId, method, params) => {
    calls.push(`${method}:${params.sessionId}`)
    return {}
  }
  const peer = host.peers[0]

  // Local user archived the mirror: push the archive to the remote.
  registry.archived.add('session-m')
  const entry = { localId: 'session-m', archiveLocal: false, archiveRemote: false }
  await host.syncOneMirrorArchive(peer, 'session-r', entry, new Set(['session-m']), new Set())
  assert.equal(registry.archived.has('session-m'), true)
  assert.deepEqual(calls, ['session.archive:session-r'])
  assert.equal(entry.archiveLocal, true)
  assert.equal(entry.archiveRemote, true)
  assert.equal(entry.archiveDesired, true)

  // A mirror hidden only because its peer is offline is restored, and the
  // unarchive still reaches the peer.
  calls.length = 0
  const hidden = { localId: 'session-x', offlineHidden: true, archiveLocal: true, archiveRemote: true, archiveDesired: true }
  await host.syncOneMirrorArchive(peer, 'session-rx', hidden, new Set(), new Set(['session-rx']))
  assert.deepEqual(calls, ['session.unarchive:session-rx'])
  assert.equal(registry.archived.has('session-x'), false)
  assert.equal(hidden.offlineHidden, undefined)
  assert.equal(hidden.restorePending, true)
  assert.equal(hidden.archiveDesired, false)
  assert.equal(hidden.archiveRemote, false)

  // Doing nothing keeps the remembered direction: a hidden row the user left
  // archived must not be unarchived by a reconnect.
  calls.length = 0
  const kept = { localId: 'session-k', offlineHidden: true, archiveLocal: true, archiveRemote: true, archiveDesired: true }
  registry.archived.add('session-k')
  await host.syncOneMirrorArchive(peer, 'session-rk', kept, new Set(['session-k']), new Set(['session-rk']))
  assert.deepEqual(calls, [])
  assert.equal(registry.archived.has('session-k'), true)
  assert.equal(kept.archiveDesired, true)
  assert.equal(kept.archiveLocal, true)
})

test('a timed-out archive baseline still pushes a pending user unarchive', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  services.workspaceController = makeWorkspaceController(registry.archived)
  const host = makeHost(services)
  host.relay = { state: 'connected' }
  host.saveMirrorStore = () => {}
  const calls = []
  host.remoteCall = async (_peerId, method, params) => {
    if (method === 'workspace.snapshot') throw new Error('调用 workspace.snapshot 超时')
    calls.push(`${method}:${params.sessionId}`)
    return {}
  }
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {},
        sessions: {
          'session-remote': { localId: 'session-mirror', workspaceId: 'ws-remote', archiveLocal: true, archiveRemote: true, archiveDesired: true },
        },
      },
    },
  }
  // The local row is unarchived: the user restored it just before the poll.
  await host.syncPeerArchives()
  assert.deepEqual(calls, ['session.unarchive:session-remote'])
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  assert.equal(entry.archiveDesired, false)
  assert.equal(entry.archiveLocal, false)
  assert.equal(entry.archiveRemote, false)
  assert.match(String(host.lastArchiveError), /workspace\.snapshot/)
})

test('a failed archive push is retried instead of read back as a remote change', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  const calls = []
  let failures = 1
  host.remoteCall = async (_peerId, method, params) => {
    calls.push(`${method}:${params.sessionId}`)
    if (method === 'session.unarchive' && failures > 0) {
      failures -= 1
      throw new Error('调用 session.unarchive 超时')
    }
    return {}
  }
  const peer = host.peers[0]
  const entry = { localId: 'session-m', archiveLocal: true, archiveRemote: true, archiveDesired: true }
  const local = new Set()
  const remote = new Set(['session-r'])
  await host.syncOneMirrorArchive(peer, 'session-r', entry, local, remote)
  assert.equal(entry.archiveDesired, false)
  assert.equal(entry.archiveRemote, true)
  assert.equal(entry.archiveLocal, false)
  // The backoff only delays the next attempt; the direction is not lost, so the
  // next pass retries the push instead of "discovering" a remote change.
  entry.archiveRetryAfter = 0
  await host.syncOneMirrorArchive(peer, 'session-r', entry, local, remote)
  assert.equal(calls.filter((call) => call === 'session.unarchive:session-r').length, 2)
  assert.equal(entry.archiveRemote, false)
})

test('a vanished peer Session stops archive syncing instead of looping', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  let attempts = 0
  host.remoteCall = async (_peerId, method) => {
    if (method === 'session.archive') {
      attempts += 1
      throw new Error("cannot archive session 'session-r': live sessions and session persistence hold no such session")
    }
    return {}
  }
  registry.archived.add('session-m')
  const entry = { localId: 'session-m', archiveLocal: false, archiveRemote: false, archiveDesired: false }
  await host.syncOneMirrorArchive(host.peers[0], 'session-r', entry, new Set(['session-m']), new Set())
  assert.equal(attempts, 1)
  // A gone peer Session cannot be archived; stop retrying this dead mapping.
  assert.equal(entry.archiveUnavailable, true)
  assert.equal(entry.archiveRetryAfter, undefined)
})

test('a legacy mirror without a recorded direction follows the local row', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  const calls = []
  host.remoteCall = async (_peerId, method, params) => {
    calls.push(`${method}:${params.sessionId}`)
    return {}
  }
  const entry = { localId: 'session-legacy' }
  await host.syncOneMirrorArchive(host.peers[0], 'session-r', entry, new Set(), new Set(['session-r']))
  // The local row is what the user sees, so an archived remote Session must not
  // pull that row back into the archive set.
  assert.equal(registry.archived.has('session-legacy'), false)
  assert.deepEqual(calls, ['session.unarchive:session-r'])
  assert.equal(entry.archiveDesired, false)
})

test('duplicate local mirror rows do not fight over one archive direction', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  services.workspaceController = makeWorkspaceController(registry.archived)
  const host = makeHost(services)
  host.relay = { state: 'connected' }
  host.saveMirrorStore = () => {}
  const calls = []
  host.remoteCall = async (_peerId, method, params) => {
    if (method === 'workspace.snapshot') return { archivedSessionIds: ['session-r1'] }
    calls.push(`${method}:${params.sessionId}`)
    return {}
  }
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {},
        sessions: {
          'session-r1': { localId: 'session-shared', archiveLocal: true, archiveRemote: true, archiveDesired: true },
          'session-r2': { localId: 'session-shared', archiveLocal: false, archiveRemote: false, archiveDesired: false },
        },
      },
    },
  }
  await host.syncPeerArchives()
  // Only the first owner drives the shared row; the duplicate never pushes.
  assert.deepEqual(calls, ['session.unarchive:session-r1'])
  assert.equal(host.mirrors.devices.dev_peer.sessions['session-r2'].archiveDesired, false)
})

test('reconnect restores every mirror hidden while the peer was offline', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  const attached = []
  registry.get = (workspaceId) => workspaceId === 'ws-local'
    ? { id: workspaceId, attachSession: async (sessionId) => { attached.push(sessionId) } }
    : undefined
  const sessions = []
  for (let index = 0; index < 14; index += 1) sessions.push({ remoteId: `session-r${index}`, localId: `session-m${index}` })
  const device = {
    name: '出差笔记本',
    workspaces: {
      'ws-remote': { localWorkspaceId: 'ws-local', localPath: '/tmp/mirror', title: '项目', remotePath: '/home/p', remoteWorkspaceId: 'ws-remote' },
    },
    sessions: {},
  }
  for (const session of sessions) {
    device.sessions[session.remoteId] = {
      localId: session.localId,
      title: '远程会话',
      remoteSeq: 0,
      updatedAt: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      workspaceId: 'ws-remote',
      archiveLocal: true,
      archiveRemote: true,
      archiveDesired: false,
      offlineHidden: true,
    }
    registry.archived.add(session.localId)
  }
  host.mirrors = { version: 2, devices: { dev_peer: device } }
  services.sessionController.list = async () => ({
    items: sessions.map((session, index) => ({
      sessionId: session.localId,
      cwd: '/tmp/mirror',
      updatedAt: 100 - index,
      blank: false,
      parentSessionId: null,
    })),
  })
  services.sessionController.create = async (request) => ({ sessionId: request.sessionId })
  host.remoteCall = async (_peerId, method) => {
    if (method === 'device.info') return { name: '出差笔记本' }
    if (method === 'session.list') {
      return {
        items: sessions.map((session, index) => ({
          sessionId: session.remoteId,
          title: '远程会话',
          cwd: '/home/p',
          updatedAt: 100 - index,
          blank: false,
          parentSessionId: null,
        })),
      }
    }
    if (method === 'workspace.list') return { items: [{ workspaceId: 'ws-remote', title: '项目', path: '/home/p' }] }
    if (method === 'workspace.snapshot') return { archivedSessionIds: [] }
    return {}
  }
  host.ensureRemoteProjectWorkspace = async () => ({
    workspace: { id: 'ws-local', attachSession: async (sessionId) => { attached.push(sessionId) } },
    key: 'ws-remote',
    directory: '/tmp/mirror',
  })
  host.syncMirrorHistory = async () => {}
  for (const session of sessions) services.liveSessions.set(session.localId, makeFakeSession(session.localId))
  await host.syncPeerMirrors(host.peers[0])
  // Every hidden row is restored and re-attached to its Workspace before
  // the complete directory is refreshed.
  assert.equal(new Set(attached).size, sessions.length)
  for (const session of sessions) {
    assert.equal(registry.archived.has(session.localId), false, `${session.localId} should be restored`)
    const entry = device.sessions[session.remoteId]
    assert.equal(entry.offlineHidden, undefined)
    assert.equal(entry.archiveLocal, false)
    assert.equal(entry.archiveDesired, false)
  }
})

test('a new mirror of an archived remote Session is archived immediately', async () => {
  const services = makeServices()
  const registry = makeArchiveRegistry()
  services.workspaceRegistry = registry
  services.sessionController.list = async () => ({ items: [] })
  services.sessionController.create = async (request) => ({ sessionId: request.sessionId })
  const host = makeHost(services)
  host.mirrors = { version: 2, devices: {} }
  host.remoteCall = async (_peerId, method) => {
    if (method === 'device.info') return { name: '出差笔记本' }
    if (method === 'session.list') return { items: [{ sessionId: 'session-remote', title: '远程会话', cwd: '/tmp/mirror', updatedAt: 2, blank: false, parentSessionId: null }] }
    if (method === 'workspace.list') return { items: [] }
    if (method === 'workspace.snapshot') return { archivedSessionIds: ['session-remote'] }
    return {}
  }
  const attached = []
  host.ensureRemoteProjectWorkspace = async () => ({
    workspace: { id: 'ws-local', attachSession: async (id) => attached.push(id) },
    key: '',
    directory: '/tmp/mirror',
  })
  host.syncMirrorHistory = async () => {}
  await host.syncPeerMirrors(host.peers[0])
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  assert.equal(entry.archiveLocal, true)
  assert.equal(entry.archiveRemote, true)
  assert.ok(registry.archived.has(entry.localId))
  assert.equal(entry.offlineHidden, undefined)
})

test('mirror keeps native tool events for older records without turn/step', () => {
  const services = makeServices()
  const host = makeHost(services)
  const session = makeFakeSession('session-legacy')
  services.liveSessions.set('session-legacy', session)
  const entry = { localId: 'session-legacy', remoteSeq: -1, pendingUserTexts: [] }
  host.appendMirrorRecords(entry, [
    { kind: 'turn-start', seq: 1, time: 1, turn: 1 },
    { kind: 'assistant', seq: 2, time: 2, text: '先跑一下' },
    { kind: 'tool-call', seq: 3, time: 3, callId: 'c9', name: 'bash', args: '{"command":"pwd"}' },
    { kind: 'tool-result', seq: 4, time: 4, callId: 'c9', name: 'bash', isError: false, text: '/tmp' },
    { kind: 'turn-end', seq: 5, time: 5, turn: 1, reason: 'completed' },
  ])
  assert.deepEqual(session.events.map((event) => event.type), [
    'turn/start', 'step/start', 'assistant/message', 'assistant/message',
    'tool/call', 'tool/result', 'step/end', 'turn/end',
  ])
  assert.equal(session.events.find((event) => event.type === 'tool/call').data.step, 1)
})

test('remote selectModel forwards a flat provider/model/effort request', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const result = await host.invokeLocal('session.selectModel', {
    sessionId: 'session-a',
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  })
  assert.deepEqual(result, {
    selected: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  })
  assert.deepEqual(services.sessionController.selectModelCalls, [{
    sessionId: 'session-a',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  }])
  await assert.rejects(
    host.invokeLocal('session.selectModel', { sessionId: 'session-a', selection: { provider: 'deepseek-account' } }),
    /provider/,
  )
})

test('model selection prefers the pending next choice over lastUsed', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const summary = {
    sessionId: 'session-a',
    updatedAt: 2,
    projections: {
      values: {
        modelSelection: {
          lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
          next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        },
      },
    },
  }
  assert.deepEqual(host.selectionOfSummary(summary), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  // Mapped summaries already carry a flat selection; both shapes must work.
  assert.deepEqual(
    host.selectionOfSummary({ sessionId: 'session-a', modelSelection: { provider: 'p', model: 'm', reasoningEffort: 'low' } }),
    { provider: 'p', model: 'm', reasoningEffort: 'low' },
  )
  services.sessionController.list = async () => ({ items: [summary] })
  const info = await host.sessionInfo('session-a')
  assert.deepEqual(info.modelSelection, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
})

test('peer state sync pushes a changed thinking level to the remote Session', async () => {
  const services = makeServices()
  const host = makeHost(services)
  host.relay = { state: 'connected' }
  host.saveMirrorStore = () => {}
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {},
        sessions: {
          'session-remote': { localId: 'session-mirror', title: '远程会话', remoteSeq: 0, updatedAt: 1, createdAt: '2026-01-01T00:00:00.000Z' },
        },
      },
    },
  }
  services.sessionController.list = async () => ({
    items: [{
      sessionId: 'session-mirror',
      updatedAt: 2,
      projections: {
        values: {
          modelSelection: {
            lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
            next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
          },
        },
      },
    }],
  })
  const pushes = []
  host.remoteCall = async (_peerId, method, params) => {
    if (method === 'session.list') {
      return {
        items: [{
          sessionId: 'session-remote',
          updatedAt: 2,
          projections: {
            values: {
              modelSelection: {
                lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
                next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
              },
            },
          },
        }],
      }
    }
    if (method === 'session.selectModel') {
      pushes.push(params)
      return { selected: params.selection }
    }
    return {}
  }
  const steady = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
  host.mirrorModelStates.set('session-mirror', { local: steady, remote: steady })
  await host.syncPeerState()
  assert.deepEqual(pushes, [{
    sessionId: 'session-remote',
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  }])
  assert.deepEqual(host.mirrorModelStates.get('session-mirror'), {
    local: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    remote: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  })
})

test('a changed mirror thinking level is pushed before the prompt is forwarded', async () => {
  const services = makeServices()
  const host = makeHost(services)
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {},
        sessions: {
          'session-remote': { localId: 'session-mirror', title: '远程会话', remoteSeq: 0, updatedAt: 1, pendingUserTexts: [] },
        },
      },
    },
  }
  host.watchMirror = () => ({ watching: false })
  const calls = []
  host.remoteCall = async (_peerId, method, params) => {
    calls.push([method, params])
    return {}
  }
  host.mirrorModelStates.set('session-mirror', {
    local: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
    remote: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
  })
  await host.forwardMirrorPrompt('session-mirror', '继续', {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.deepEqual(calls.map(([method]) => method), ['session.selectModel', 'session.prompt'])
  assert.deepEqual(calls[0][1], {
    sessionId: 'session-remote',
    selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  })
  // Steering is the native "go in now": a queued prompt would wait for the
  // whole previous turn, which is exactly what the user saw as "can't insert".
  assert.deepEqual(calls[1][1], { sessionId: 'session-remote', text: '继续', mode: 'steer' })
  assert.deepEqual(host.mirrors.devices.dev_peer.sessions['session-remote'].pendingUserTexts, ['继续'])

  // A prompt that did not change the local selection does not repeat the push.
  calls.length = 0
  await host.forwardMirrorPrompt('session-mirror', '再来', {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.deepEqual(calls.map(([method]) => method), ['session.prompt'])
  assert.equal(calls[0][1].mode, 'steer')
})

test('a peer that refuses steering still receives the prompt', async () => {
  const { host } = makeMirrorHost()
  host.watchMirror = () => ({ watching: false })
  host.mirrorModelStates.set('session-mirror', {})
  const modes = []
  host.remoteCall = async (_peerId, method, params) => {
    if (method !== 'session.prompt') return {}
    modes.push(params.mode)
    if (params.mode === 'steer') throw new Error('peer only knows queue')
    return {}
  }
  await host.forwardMirrorPrompt('session-mirror', '退化成排队', undefined)
  assert.deepEqual(modes, ['steer', 'queue'])
})

test('remote settings gear keeps the local mirror model in step', async () => {
  const services = makeServices()
  const host = makeHost(services)
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {},
        sessions: {
          'session-remote': { localId: 'session-mirror', title: '远程会话', remoteSeq: 0, updatedAt: 1 },
        },
      },
    },
  }
  host.remoteCall = async (_peerId, method, params) => {
    if (method === 'session.selectModel') {
      return {
        selected: {
          provider: params.selection.provider,
          model: params.selection.model,
          reasoningEffort: params.selection.reasoningEffort,
        },
      }
    }
    return {}
  }
  const response = await handleApiRoute(new Request('http://localhost/api/dsh-link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      op: 'selectModel',
      deviceId: 'dev_peer',
      sessionId: 'session-remote',
      selection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    }),
  }), host)
  assert.equal(response.status, 200)
  assert.deepEqual(services.sessionController.selectModelCalls, [{
    sessionId: 'session-mirror',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  }])
  assert.deepEqual(host.mirrorModelStates.get('session-mirror'), {
    local: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    remote: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  })
})

/* -------------------------------------------------------------------------- */
/* Rich mirror events, live status, queue mode, and remote questions          */
/* -------------------------------------------------------------------------- */

/** Mirror fixture: one remote Session mapped to one local mirror id. */
function makeMirrorHost() {
  const services = makeServices()
  const host = makeHost(services)
  host.mirrors = {
    version: 2,
    devices: {
      dev_peer: {
        name: '出差笔记本',
        workspaces: {},
        sessions: {
          'session-remote': { localId: 'session-mirror', title: '远程会话', remoteSeq: 0, updatedAt: 1, pendingUserTexts: [] },
        },
      },
    },
  }
  return { host, services }
}

test('rich events are mirrored so native projections can render', async () => {
  const { mapWireEvent } = await import('../index.js')
  const goal = mapWireEvent({ type: 'goal/change', seq: 7, time: 7, data: { goal: { id: 'g1', phase: 'active' } } })
  assert.equal(goal.kind, 'event')
  assert.equal(goal.type, 'goal/change')
  assert.equal(JSON.parse(goal.data).goal.id, 'g1')
  assert.equal(mapWireEvent({ type: 'request/header', seq: 8, time: 8, data: {} }), undefined)
  assert.equal(mapWireEvent({ type: 'llm/retry', seq: 9, time: 9, data: {} }), undefined)

  const { host } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  host.service = (key) => (key === 'sessions' ? { get: () => session } : undefined)
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  const appended = host.appendMirrorRecords(entry, [
    { kind: 'event', seq: 10, time: 10, type: 'todo/write', data: JSON.stringify({ todos: [{ id: '1', text: '写测试', status: 'pending' }] }) },
  ])
  assert.equal(appended.length, 1)
  assert.equal(session.events.at(-1).type, 'todo/write')
  assert.equal(session.events.at(-1).data.todos[0].text, '写测试')
})

test('mirror keeps large tool payloads that native tool views parse', async () => {
  const { mapWireEvent } = await import('../index.js')
  const body = 'x'.repeat(6000)
  const result = mapWireEvent({ type: 'tool/result', seq: 1, time: 1, data: { message: { toolCallId: 't1', toolName: 'todo', content: [{ type: 'text', text: body }] } } })
  assert.equal(result.text.length, 6000)
})

test('live status tracks running, settles, and queues', async () => {
  const { host } = makeMirrorHost()
  host.applyMirrorState('session-mirror', { active: true, running: true, queueCount: 0, pendingInput: [] })
  let items = host.mirrorStatusList()
  assert.equal(items.length, 1)
  assert.equal(items[0].running, true)
  assert.equal(items[0].remoteSessionId, 'session-remote')

  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  host.markMirrorTurnSettled(entry, 'error')
  items = host.mirrorStatusList()
  assert.equal(items[0].running, false)
  assert.equal(items[0].settleReason, 'error')
  assert.ok(items[0].settledAt > 0)

  host.touchMirrorLive('session-mirror', { queueCount: 2 })
  assert.equal(host.mirrorStatusList()[0].queueCount, 2)
})

test('a prompt during a running remote turn is steered, not queued', async () => {
  const { host } = makeMirrorHost()
  host.watchMirror = () => ({ watching: false })
  host.mirrorModelStates.set('session-mirror', {})
  const calls = []
  host.remoteCall = async (_peerId, method, params) => {
    calls.push([method, params])
    if (method === 'session.state') return { active: true, running: true, queueCount: 0, pendingInput: [] }
    return {}
  }
  await host.forwardMirrorPrompt('session-mirror', '插一句', undefined)
  const prompt = calls.find(([method]) => method === 'session.prompt')
  assert.equal(prompt[1].mode, 'steer')
  assert.equal(host.mirrorStatusList()[0].running, true)
})

test('a prompt sent from the panel lands in the local mirror log', async () => {
  const { host, services } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  services.liveSessions.set('session-mirror', session)
  host.watchMirror = () => ({ watching: false })
  host.mirrorModelStates.set('session-mirror', {})
  host.remoteCall = async (_peerId, method) => (method === 'session.state' ? { active: false, running: false } : {})
  await host.forwardMirrorPrompt('session-mirror', '给远程发一句', undefined)
  const user = session.events.find((event) => event.type === 'user/message')
  assert.ok(user !== undefined, 'the local log must show the prompt the user typed')
  assert.equal(user.data.content[0].text, '给远程发一句')
  // Forwarding the same prompt twice (a retry) must not duplicate the bubble.
  await host.forwardMirrorPrompt('session-mirror', '给远程发一句', undefined)
  assert.equal(session.events.filter((event) => event.type === 'user/message').length, 1)
})

test('the same words in a later turn are still a new visible message', async () => {
  const { host, services } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  services.liveSessions.set('session-mirror', session)
  host.watchMirror = () => ({ watching: false })
  host.mirrorModelStates.set('session-mirror', {})
  host.remoteCall = async (_peerId, method) => (method === 'session.state' ? { active: false, running: false } : {})
  await host.forwardMirrorPrompt('session-mirror', '再来一次', undefined)
  // The remote Turn that answered it closed the local Turn.
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  // The user says exactly the same thing again in the next round.
  await host.forwardMirrorPrompt('session-mirror', '再来一次', undefined)
  const users = session.events.filter((event) => event.type === 'user/message')
  assert.equal(users.length, 2, 'each round must keep its own message, even with identical words')
  assert.deepEqual(users.map((event) => event.data.content[0].text), ['再来一次', '再来一次'])
})

test('a remote user echo is appended when the local log never showed it', async () => {
  const { host, services } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  services.liveSessions.set('session-mirror', session)
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  // A prompt was queued but the local turn was rejected, so nothing was logged.
  entry.pendingUserTexts = ['我自己的话']
  entry.remoteSeq = -1
  host.appendMirrorRecords(entry, [{ kind: 'user', seq: 1, time: 1, text: '我自己的话' }])
  const user = session.events.find((event) => event.type === 'user/message')
  assert.ok(user !== undefined, 'the echo must be written rather than silently dropped')
  assert.equal(user.data.content[0].text, '我自己的话')
  assert.deepEqual(entry.pendingUserTexts, [])

  // Written twice, the echo is redundant and must be skipped.
  session.append('user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: '再来一句' }], source: { kind: 'user' } })
  entry.pendingUserTexts = ['再来一句']
  host.appendMirrorRecords(entry, [{ kind: 'user', seq: 2, time: 2, text: '再来一句' }])
  assert.equal(session.events.filter((event) => event.type === 'user/message').length, 2)
})

test('an open remote question is offered to peers and answered by the first one', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  const asked = []
  host.remoteCall = async (_peerId, method, params) => {
    asked.push([method, params])
    if (method === 'session.question') return { answers: [{ id: 'q1', selected: ['A'] }] }
    return {}
  }
  const request = {
    agent: { session: { id: 'session-remote' } },
    wait: { callId: 'call-9', timed: true },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  }
  const result = await host.handlePeerQuestion(request, () => 'NEXT')
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(asked[0][0], 'session.question')
  assert.equal(asked[0][1].sessionId, 'session-remote')
  assert.equal(asked[0][1].callId, 'call-9')
})

test('the asking machine answers its own question while a peer holds the card', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  const asked = []
  // A peer that owns the mirror keeps the call open until its user answers; an
  // unattended machine therefore holds the card without answering it.
  const held = new Promise(() => {})
  host.remoteCall = async (_peerId, method, params) => {
    asked.push([method, params])
    if (method === 'session.question') return held
    return {}
  }
  const request = {
    agent: { session: { id: 'session-local' } },
    wait: { callId: 'call-1', timed: false },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  }
  const result = await host.handlePeerQuestion(request, async () => ({ answers: [{ id: 'q1', selected: ['A'] }] }))
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['A'] }] }, 'the local card must answer even while a peer holds the question')
  assert.ok(asked.some(([method]) => method === 'session.question'), 'the peer is still offered the question')
  assert.ok(asked.some(([method]) => method === 'session.questionCancel'), 'the holding peer drops its card once the local user answers')
})

test('a question falls back to a peer when the local browser cannot answer', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  let answerPeer
  host.remoteCall = async (_peerId, method) => {
    if (method === 'session.question') return new Promise((resolve) => { answerPeer = resolve })
    return {}
  }
  const request = {
    agent: { session: { id: 'session-local' } },
    wait: { callId: 'call-1', timed: true },
    questions: [{ id: 'q1', question: '继续吗？' }],
  }
  const pending = host.handlePeerQuestion(request, async () => {
    throw Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' })
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  answerPeer({ answers: [{ id: 'q1', selected: ['B'] }] })
  assert.deepEqual(await pending, { answers: [{ id: 'q1', selected: ['B'] }] })
})

test('a relayed question reaches the peers only once', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  const asked = []
  host.remoteCall = async (_peerId, method) => {
    asked.push(method)
    return {}
  }
  // The mirrored Agent raises this request only so the local user sees DSH's
  // own card; offering it again would bounce the question between the peers.
  const result = await host.handlePeerQuestion({
    agent: { session: { id: 'session-mirror' } },
    wait: { callId: 'call-9', timed: true },
    questions: [{ id: 'q1', question: '继续吗？' }],
    linkRelayedQuestion: true,
  }, () => 'LOCAL-ONLY')
  assert.equal(result, 'LOCAL-ONLY')
  assert.deepEqual(asked, [], 'a relayed question is never offered back to a peer')
})

test('a peer question is answered through DSH native question card', async () => {
  const { host, services } = makeMirrorHost()
  const asked = []
  const answeredWith = []
  // Stand-ins for the two DSH services the native path uses: resuming the
  // mirror Session to get its Agent, then asking through the question service.
  services.sessionController.resolveAgent = async (sessionId) => {
    asked.push(['resolveAgent', sessionId])
    return { agent: { id: sessionId, session: { id: sessionId } } }
  }
  services.userQuestions = {
    async ask(request) {
      asked.push(['ask', request.questions.length, request.linkRelayedQuestion === true, request.agent.session.id])
      // The user answers DSH's own card: the service returns the batch.
      return { answers: [{ id: 'q1', selected: ['A'] }] }
    },
  }
  const sent = []
  await host.handleQuestionCall({ send: (frame) => sent.push(frame) }, 'r1', 'dev_peer', {
    questionId: 'dev_peer:session-remote:call-9',
    sessionId: 'session-remote',
    callId: 'call-9',
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(asked[0], ['resolveAgent', 'session-mirror'])
  assert.deepEqual(asked[1], ['ask', 1, true, 'session-mirror'])
  const reply = sent.find((frame) => frame.t === 'reply')
  assert.equal(reply.ok, true)
  assert.deepEqual(reply.result.answers, [{ id: 'q1', selected: ['A'] }])
  // The native card owns the row: no plugin badge is published for it.
  assert.equal(host.mirrorStatusList()[0].questionId, '')
})

test('a peer question falls back to the plugin card when no Agent can host it', async () => {
  const { host, services } = makeMirrorHost()
  services.sessionController.resolveAgent = async () => ({ error: { code: 'session/not-found' } })
  services.userQuestions = { async ask() { throw new Error('must not ask') } }
  const sent = []
  await host.handleQuestionCall({ send: (frame) => sent.push(frame) }, 'r1', 'dev_peer', {
    questionId: 'dev_peer:session-remote:call-9',
    sessionId: 'session-remote',
    callId: 'call-9',
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }] }],
  })
  assert.equal(host.mirrorStatusList()[0].questionId, 'dev_peer:session-remote:call-9')
  assert.equal(sent.length, 0, 'the question stays open for the local card')
  host.cancelQuestion('dev_peer:session-remote:call-9')
})

test('a pending native question is found from the log and answerable without the card', async () => {
  const { host, services } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  session.append('turn/start', { turn: 1 })
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-ask', name: 'ask_user_question', arguments: '{"questions":[]}' })
  // The question is still open: no tool/result names its call yet.
  services.sessions = { get: (id) => (id === 'session-mirror' ? session : undefined) }
  services.sessionController.resolveAgent = async () => ({ agent: { id: 'session-mirror', session } })
  const asked = []
  services.userQuestions = {
    answer(agent, callId, answer) {
      asked.push([agent.id, callId, answer.answers])
      return true
    },
  }

  const pending = await host.nativeQuestionState('session-mirror')
  assert.equal(pending.pending, true)
  assert.equal(pending.callId, 'call-ask')
  assert.equal(pending.questionState, 'open')

  // A live question belongs to its waterfall: DSH refuses the answer RPC, so the
  // reader must say "answer it on the card" rather than report a bare failure.
  const refused = await host.answerNativeQuestion('session-mirror', [{ id: 'q1', selected: ['A'] }])
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'open-question-answered-on-card')
  assert.deepEqual(asked, [])

  // Once the call has returned the pending payload it is continued, and the
  // answer RPC is exactly what reopens it.
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      toolCallId: 'call-ask',
      source: { kind: 'tool', callId: 'call-ask' },
      content: [{ type: 'text', text: '{"pending":true,"callId":"call-ask"}' }],
    },
  })
  const result = await host.answerNativeQuestion('session-mirror', [{ id: 'q1', selected: ['A'], custom: '好吧' }])
  assert.deepEqual(result, { ok: true, callId: 'call-ask', questionState: 'continued' })
  assert.deepEqual(asked, [['session-mirror', 'call-ask', [{ id: 'q1', selected: ['A'], custom: '好吧' }]]])
})

test('a settled native question is no longer reported as pending', async () => {
  const { host, services } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-ask', name: 'ask_user_question', arguments: '{}' })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'tool', toolCallId: 'call-ask', source: { kind: 'tool', callId: 'call-ask' }, content: [{ type: 'text', text: '{"answers":[]}' }] },
  })
  services.sessions = { get: (id) => (id === 'session-mirror' ? session : undefined) }
  const pending = await host.nativeQuestionState('session-mirror')
  assert.equal(pending.pending, false)
})

test('a question nobody can answer delegates to the shipped answerers', async () => {
  const { host } = makeMirrorHost()
  host.peers = []
  const result = await host.handlePeerQuestion({
    agent: { session: { id: 'session-remote' } },
    wait: { callId: 'call-9', timed: true },
    questions: [{ id: 'q1', question: '继续吗？' }],
  }, () => 'NEXT')
  assert.equal(result, 'NEXT')
})

test('a peer question relayed as a peer object still finds its mirror row', async () => {
  const { host } = makeMirrorHost()
  const sent = []
  // The relay forwards the caller as `{ id, name }`, not as a bare device id.
  await host.handleQuestionCall({ send: (frame) => sent.push(frame) }, 'r1', { id: 'dev_peer', name: '出差笔记本' }, {
    questionId: 'dev_peer:session-remote:call-9',
    sessionId: 'session-remote',
    callId: 'call-9',
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }] }],
  })
  assert.equal(host.mirrorQuestion('session-mirror').questionId, 'dev_peer:session-remote:call-9')
  assert.equal(sent.length, 0, 'an accepted question holds its reply until answered or cancelled')
  host.cancelQuestion('dev_peer:session-remote:call-9')
})

test('a blocking question without a call id is still offered to peers', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  const asked = []
  host.remoteCall = async (_peerId, method, params) => {
    asked.push([method, params])
    if (method === 'session.question') return { answers: [{ id: 'q1', selected: ['A'] }] }
    return {}
  }
  const result = await host.handlePeerQuestion({
    agent: { session: { id: 'session-remote' } },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  }, () => Promise.reject(new Error('no local answerer')))
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(asked[0][0], 'session.question')
  assert.equal(asked[0][1].callId, '')
  assert.match(asked[0][1].questionId, /^session-remote:blocking-/)
})

test('a holding peer still wins over an unanswered local card', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  let localCalls = 0
  // The peer owns the mirror and shows the card, so it answers only when its
  // user decides. The local card is raised at the same time, but its user never
  // touches it, so the peer's answer is the one that settles the question.
  host.remoteCall = async (_peerId, method) => {
    if (method !== 'session.question') return {}
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { answers: [{ id: 'q1', selected: ['B'] }] }
  }
  const result = await host.handlePeerQuestion({
    agent: { session: { id: 'session-remote' } },
    wait: { callId: 'call-9', timed: true },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  }, () => {
    localCalls += 1
    return new Promise(() => {})
  })
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['B'] }] })
  assert.equal(localCalls, 1, 'the asking machine always gets its own card')
})

test('the local card appears once every peer refuses', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  host.remoteCall = async (_peerId, method) => {
    if (method !== 'session.question') return {}
    throw new Error('no mirror on that peer')
  }
  const result = await host.handlePeerQuestion({
    agent: { session: { id: 'session-remote' } },
    wait: { callId: 'call-9', timed: true },
    questions: [{ id: 'q1', question: '继续吗？' }],
  }, () => ({ answers: [{ id: 'q1', selected: ['A'] }] }))
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['A'] }] })
})

test('a permission approval stays on the machine that owns the work', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  const asked = []
  host.remoteCall = async (_peerId, method) => {
    asked.push(method)
    return {}
  }
  const result = await host.handlePeerQuestion({
    agent: { session: { id: 'session-remote' } },
    questions: [{
      id: 'q1',
      question: '是否允许写入？',
      options: [{ label: '允许' }, { label: '拒绝' }],
      intent: { kind: 'approval', approve: '允许', reject: '拒绝', detail: '写 /tmp' },
    }],
  }, () => 'NEXT')
  assert.equal(result, 'NEXT')
  assert.deepEqual(asked, [])
})

test('one peer that cannot answer does not cancel the other peers', async () => {
  const { host } = makeMirrorHost()
  host.relay = { state: 'connected' }
  host.peers = [
    { id: 'dev_dead', name: '离线机器', platform: 'macos' },
    { id: 'dev_peer', name: '出差笔记本', platform: 'macos' },
  ]
  host.remoteCall = async (peerId, method) => {
    if (method !== 'session.question') return {}
    if (peerId === 'dev_dead') throw new Error('unavailable')
    return { answers: [{ id: 'q1', selected: ['B'] }] }
  }
  const request = {
    agent: { session: { id: 'session-remote' } },
    wait: { callId: 'call-9', timed: true },
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  }
  const result = await host.handlePeerQuestion(request, () => Promise.resolve('NEXT'))
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['B'] }] })
})

test('an incoming peer question becomes locally answerable and replies once', async () => {
  const { host } = makeMirrorHost()
  const sent = []
  const relay = { send: (frame) => sent.push(frame) }
  await host.handleQuestionCall(relay, 'r1', 'dev_peer', {
    questionId: 'dev_peer:session-remote:call-9',
    sessionId: 'session-remote',
    callId: 'call-9',
    questions: [{ id: 'q1', question: '继续吗？', options: [{ label: 'A' }, { label: 'B' }] }],
  })
  const pending = host.mirrorQuestion('session-mirror')
  assert.equal(pending.questions.length, 1)
  assert.equal(host.mirrorStatusList()[0].questionId, 'dev_peer:session-remote:call-9')

  const result = host.answerMirrorQuestion('session-mirror', [{ id: 'q1', selected: ['A'], custom: '继续' }])
  assert.deepEqual(result, { answered: true })
  await new Promise((resolve) => setImmediate(resolve))
  const reply = sent.find((frame) => frame.t === 'reply')
  assert.equal(reply.ok, true)
  assert.deepEqual(reply.result.answers, [{ id: 'q1', selected: ['A'], custom: '继续' }])
  assert.equal(host.mirrorStatusList()[0].questionId, '')
  assert.equal(host.mirrorQuestion('session-mirror'), undefined)
})

test('HTTP send for a mirrored Session records the user message locally', async () => {
  const { host, services } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  services.liveSessions.set('session-mirror', session)
  host.watchMirror = () => ({ watching: false })
  host.mirrorModelStates.set('session-mirror', {})
  host.remoteCall = async (_peerId, method) => (method === 'session.state' ? { active: false, running: false } : {})
  const response = await handleApiRoute(new Request('http://localhost/api/dsh-link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'send', deviceId: 'dev_peer', sessionId: 'session-remote', text: '面板发的一句' }),
  }), host)
  const body = await response.json()
  assert.equal(body.ok, true)
  const user = session.events.find((event) => event.type === 'user/message')
  assert.ok(user !== undefined, 'a panel prompt must appear in the transcript too')
  assert.equal(user.data.content[0].text, '面板发的一句')
})

test('HTTP mirrorStatus and answerQuestion expose the live question', async () => {
  const { host } = makeMirrorHost()
  const sent = []
  await host.handleQuestionCall({ send: (frame) => sent.push(frame) }, 'r1', 'dev_peer', {
    questionId: 'dev_peer:session-remote:call-9',
    sessionId: 'session-remote',
    callId: 'call-9',
    questions: [{ id: 'q1', question: '继续吗？' }],
  })
  const call = async (body) => {
    const response = await handleApiRoute(new Request('http://localhost/api/dsh-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), host)
    return { status: response.status, body: await response.json() }
  }
  const status = await call({ op: 'mirrorStatus' })
  assert.equal(status.body.items[0].questionId, 'dev_peer:session-remote:call-9')
  const question = await call({ op: 'mirrorQuestion', sessionId: 'session-mirror' })
  assert.equal(question.body.question.questions[0].question, '继续吗？')
  const answered = await call({ op: 'answerQuestion', sessionId: 'session-mirror', answers: [{ id: 'q1', selected: ['A'] }] })
  assert.equal(answered.body.answered, true)
})

/* -------------------------------------------------------------------------- */
/* Images                                                                     */
/* -------------------------------------------------------------------------- */

/** Minimal attachment store: one PNG byte string, readable and admitted. */
function makeAttachments() {
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const ref = { attachmentId: 'att_png_1', mediaType: 'image/png', bytes: bytes.byteLength, width: 2, height: 2, name: 'shot.png' }
  return {
    imageLimits: { maxImageBytes: 4 * 1024 * 1024, maxImagesPerMessage: 4, maxMessageImageBytes: 8 * 1024 * 1024, imageLimits: {} },
    async readImage(requested) {
      return { ref: { ...ref, ...requested }, data: bytes }
    },
    async saveImage(input) {
      return { ...ref, mediaType: input.mediaType }
    },
  }
}

test('a peer prompt admits encoded images into the local Session', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const base64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]).toString('base64')
  await host.sessionPrompt({
    sessionId: 'session-a',
    text: '看这张图',
    content: [{ type: 'text', text: '看这张图' }, { type: 'image', mediaType: 'image/png', data: base64, name: 'shot.png' }],
  })
  const content = services.sessionController.lastPrompt.content
  assert.equal(content[0].text, '看这张图')
  assert.equal(content[1].type, 'image')
  assert.equal(content[1].mediaType, 'image/png')
  assert.equal(content[1].data, base64)

  await assert.rejects(
    () => host.sessionPrompt({ sessionId: 'session-a', content: [{ type: 'image', mediaType: 'text/html', data: base64 }] }),
    /不支持的图片格式/u,
  )
  await assert.rejects(() => host.sessionPrompt({ sessionId: 'session-a', text: '' }), /消息内容不能为空/u)
})

test('mirror forwarding encodes local images and keeps them in the local log', async () => {
  const { host } = makeMirrorHost()
  const attachments = makeAttachments()
  const session = makeFakeSession('session-mirror')
  const services = { sessions: { get: () => session }, attachments }
  host.service = (key) => services[key]
  const ref = { attachmentId: 'att_png_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2, name: 'shot.png' }
  const content = await host.promptContentWithImages('看图', [ref])
  assert.equal(content[0].text, '看图')
  assert.equal(content[1].type, 'image')
  assert.equal(Buffer.from(content[1].data, 'base64').byteLength, 8)

  host.mirrors.devices.dev_peer.sessions['session-remote'].pendingUserTexts = []
  host.appendMirrorUserText(host.mirrors.devices.dev_peer.sessions['session-remote'], '看图', [ref])
  const message = session.events.find((event) => event.type === 'user/message')
  assert.equal(message.data.content[1].type, 'image')
  assert.equal(message.data.content[1].attachment.attachmentId, 'att_png_1')
})

test('a forwarded prompt carries image parts to the peer', async () => {
  const { host } = makeMirrorHost()
  host.watchMirror = () => ({ watching: false })
  host.service = (key) => (key === 'attachments' ? makeAttachments() : undefined)
  const calls = []
  host.remoteCall = async (_peerId, method, params) => {
    calls.push([method, params])
    return {}
  }
  const ref = { attachmentId: 'att_png_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2 }
  await host.forwardMirrorPrompt('session-mirror', '看图', undefined, [ref])
  const prompt = calls.find(([method]) => method === 'session.prompt')
  assert.equal(prompt[1].content[0].text, '看图')
  assert.equal(prompt[1].content[1].type, 'image')
})

test('an image-only user message still maps to a record with its image refs', async () => {
  const { mapWireEvent } = await import('../index.js')
  const record = mapWireEvent({
    type: 'user/message',
    seq: 3,
    time: 3,
    data: {
      content: [{ type: 'image', attachment: { attachmentId: 'att_9', mediaType: 'image/png', bytes: 12, width: 3, height: 4 } }],
      source: { kind: 'user' },
    },
  })
  assert.equal(record.kind, 'user')
  assert.equal(record.text, '')
  assert.equal(record.images[0].attachmentId, 'att_9')
  assert.equal(record.images[0].mediaType, 'image/png')
})

test('a peer reads one mirrored image through attachment.image', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const attachments = makeAttachments()
  const original = host.service.bind(host)
  host.service = (key) => (key === 'attachments' ? attachments : original(key))
  const result = await host.invokeLocal('attachment.image', { attachment: { attachmentId: 'att_png_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2 } })
  assert.equal(result.attachment.attachmentId, 'att_png_1')
  assert.equal(Buffer.from(result.data, 'base64').byteLength, 8)
})

test('mirrored user images are localized into the local attachment store', async () => {
  const { host } = makeMirrorHost()
  const attachments = makeAttachments()
  const saved = []
  attachments.saveImage = async (input) => {
    saved.push(input)
    return { attachmentId: 'local_att_1', mediaType: input.mediaType, bytes: input.data.byteLength, width: 2, height: 2 }
  }
  const session = makeFakeSession('session-mirror')
  const original = host.service.bind(host)
  host.service = (key) => (key === 'attachments' ? attachments : key === 'sessions' ? { get: () => session } : original(key))
  host.remoteCall = async (_peerId, method) => {
    if (method === 'attachment.image') {
      return { attachment: { attachmentId: 'att_png_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2 }, data: Buffer.from([1, 2, 3, 4]).toString('base64') }
    }
    return {}
  }
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  entry.pendingUserTexts = []
  await host.enqueueMirrorAppend(entry, 'dev_peer', [{
    kind: 'user',
    seq: 4,
    time: 4,
    text: '',
    images: [{ attachmentId: 'att_png_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2 }],
  }])
  const message = session.events.find((event) => event.type === 'user/message')
  assert.equal(message.data.content[0].type, 'image')
  assert.equal(message.data.content[0].attachment.attachmentId, 'local_att_1')
  assert.equal(saved.length, 1)
  // The second encounter reuses the cached local reference.
  await host.enqueueMirrorAppend(entry, 'dev_peer', [{
    kind: 'user',
    seq: 5,
    time: 5,
    text: '',
    images: [{ attachmentId: 'att_png_1', mediaType: 'image/png', bytes: 8, width: 2, height: 2 }],
  }])
  assert.equal(saved.length, 1)
})

test('an unlocalizable remote image keeps a readable placeholder', async () => {
  const { host } = makeMirrorHost()
  const session = makeFakeSession('session-mirror')
  host.service = (key) => (key === 'sessions' ? { get: () => session } : undefined)
  const entry = host.mirrors.devices.dev_peer.sessions['session-remote']
  entry.pendingUserTexts = []
  await host.enqueueMirrorAppend(entry, 'dev_peer', [{
    kind: 'user',
    seq: 6,
    time: 6,
    text: '',
    images: [{ attachmentId: 'att_remote', mediaType: 'image/png', bytes: 4, width: 1, height: 1 }],
  }])
  const message = session.events.find((event) => event.type === 'user/message')
  assert.equal(message.data.content[0].type, 'text')
  assert.equal(message.data.content[0].text, '[图片 ×1]')
})

/** A live mirror directory with controllable remote responses. */
function makeDirectoryHost(items) {
  const services = makeServices()
  const attached = new Map()
  services.sessionController.list = async () => ({
    items: [...services.liveSessions.keys()].map((sessionId) => ({ sessionId, updatedAt: 1 })),
  })
  services.sessionController.create = async ({ sessionId }) => {
    services.liveSessions.set(sessionId, makeFakeSession(sessionId))
    return { sessionId }
  }
  const host = makeHost(services)
  host.saveMirrorStore = () => {}
  host.syncMirrorHistory = async () => {}
  host.remoteCall = async (_peerId, method) => {
    if (method === 'session.list') return { items }
    if (method === 'workspace.list') return { items: [
      { workspaceId: 'ws-one', path: '/remote/one' },
      { workspaceId: 'ws-two', path: '/remote/two' },
    ] }
    if (method === 'workspace.snapshot') return { archivedSessionIds: [] }
    return {}
  }
  host.ensureRemoteProjectWorkspace = async (_peer, _name, _device, remoteWorkspace) => {
    const key = remoteWorkspace?.workspaceId ?? ''
    return {
      key,
      directory: `/tmp/mirror/${key}`,
      workspace: { id: `local-${key}`, attachSession: async (id) => { attached.set(id, key) } },
    }
  }
  return { host, services, attached }
}

const nextEventLoop = () => new Promise(setImmediate)

test('directory sync exports ordinary sessions beyond 100 newer mirrors', async () => {
  const services = makeServices()
  const host = makeHost(services)
  const mirrors = Array.from({ length: 105 }, (_, index) => ({
    sessionId: `mirror-${index}`, cwd: host.mirrorDirFor('dev_peer'), updatedAt: 1000 + index,
  }))
  const ordinary = Array.from({ length: 35 }, (_, index) => ({
    sessionId: `ordinary-${index}`, cwd: '/tmp/project', updatedAt: index,
  }))
  services.sessionController.list = async () => ({ items: [...mirrors, ...ordinary] })
  const exported = await host.remoteSessionList()
  assert.equal(exported.length, ordinary.length)
  assert.deepEqual(new Set(exported.map((item) => item.sessionId)), new Set(ordinary.map((item) => item.sessionId)))
})

test('directory sync registers all completed sessions while history is pending', async (t) => {
  const items = Array.from({ length: 40 }, (_, index) => ({
    sessionId: `done-${index}`, title: `完成会话 ${index}`, updatedAt: 100 - index,
    cwd: index % 2 === 0 ? '/remote/one' : '/remote/two', running: false,
  }))
  items.push({ sessionId: 'old-running', updatedAt: 0, cwd: '/remote/one', running: true })
  items.push({ sessionId: 'child', parentSessionId: 'done-0', updatedAt: 200 })
  items.push({ sessionId: 'blank', blank: true, updatedAt: 200 })
  const { host, attached } = makeDirectoryHost(items)
  t.after(() => host.stop())
  const history = Promise.withResolvers()
  host.syncMirrorHistory = async () => history.promise
  let finished = false
  const sync = host.syncPeerMirrors(host.peers[0]).then(() => { finished = true })
  await nextEventLoop()
  const finishedBeforeHistory = finished
  const registeredBeforeHistory = attached.size
  history.resolve()
  await sync
  assert.equal(finishedBeforeHistory, true)
  assert.equal(registeredBeforeHistory, 41)
  assert.equal(host.mirrors.devices.dev_peer.sessions.child, undefined)
  assert.equal(host.mirrors.devices.dev_peer.sessions.blank, undefined)
  assert.deepEqual(new Set(attached.values()), new Set(['ws-one', 'ws-two']))
})

test('directory sync bounds history concurrency, deduplicates and retries failures', async (t) => {
  const items = Array.from({ length: 8 }, (_, index) => ({
    sessionId: `history-${index}`, title: `历史 ${index}`, updatedAt: 1, cwd: '/remote/one',
  }))
  const { host } = makeDirectoryHost(items)
  t.after(() => host.stop())
  const release = Promise.withResolvers()
  const calls = new Map()
  let active = 0
  let maximum = 0
  host.syncMirrorHistory = async (_peer, _entry, remoteId) => {
    calls.set(remoteId, (calls.get(remoteId) ?? 0) + 1)
    active += 1
    maximum = Math.max(maximum, active)
    await release.promise
    active -= 1
    if (remoteId === 'history-0' && calls.get(remoteId) === 1) throw new Error('模拟历史请求超时')
  }
  const firstSync = host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  const registered = Object.keys(host.mirrors.devices.dev_peer.sessions).length
  const initialMaximum = maximum
  release.resolve()
  await firstSync.catch(() => {})
  await nextEventLoop()
  assert.equal(registered, 8)
  assert.equal(initialMaximum, 3)
  assert.equal(maximum, 3)
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  assert.equal(calls.get('history-0'), 2)
  assert.equal(calls.get('history-1'), 1)
  items[1].updatedAt = 2
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  assert.equal(calls.get('history-1'), 2)
  assert.equal(calls.get('history-2'), 1)
})

test('directory sync refreshes fast peers during a slow peer and coalesces reruns', async (t) => {
  const { host } = makeDirectoryHost([])
  t.after(() => host.stop())
  host.relay = { state: 'connected', stop() {} }
  host.peers.push({ id: 'dev_fast', name: '快设备' })
  host.pruneOfflinePeerWorkspaces = async () => {}
  host.rebuildCorruptMirrors = async () => {}
  const release = Promise.withResolvers()
  const calls = new Map()
  let scheduled = 0
  host.scheduleMirrorSync = () => { scheduled += 1 }
  host.remoteCall = async (peerId, method) => {
    if (method === 'session.list') {
      calls.set(peerId, (calls.get(peerId) ?? 0) + 1)
      if (peerId === 'dev_peer') await release.promise
    }
    return { items: [] }
  }
  const first = host.syncMirrors()
  await nextEventLoop()
  const second = host.syncMirrors()
  await nextEventLoop()
  const fastCallsBeforeRelease = calls.get('dev_fast')
  const slowCallsBeforeRelease = calls.get('dev_peer')
  release.resolve()
  await Promise.all([first, second])
  assert.equal(fastCallsBeforeRelease, 2)
  assert.equal(slowCallsBeforeRelease, 1)
  assert.equal(scheduled, 1)
})

test('directory sync polls every five seconds with a short coalesced delay', (t) => {
  const { host } = makeDirectoryHost([])
  host.relay = { state: 'connected', stop() {} }
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  t.after(() => host.stop())
  let count = 0
  host.syncMirrors = async () => { count += 1 }
  host.startMirrorTimer()
  t.mock.timers.tick(5000)
  t.mock.timers.tick(250)
  assert.equal(count, 1)
  host.scheduleMirrorSync()
  host.scheduleMirrorSync()
  t.mock.timers.tick(250)
  assert.equal(count, 2)
  host.stop()
  t.mock.timers.tick(10000)
  assert.equal(count, 2)
})


test('directory sync pulls final history when running ends at the same timestamp', async (t) => {
  const item = { sessionId: 'running', title: '运行状态', updatedAt: 1, cwd: '/remote/one', running: false }
  const { host } = makeDirectoryHost([item])
  t.after(() => host.stop())
  let calls = 0
  host.syncMirrorHistory = async () => { calls += 1 }
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  item.running = true
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  item.running = false
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  assert.equal(calls, 3)
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  assert.equal(calls, 3)
})

test('directory sync keeps an updated history request queued during an active request', async (t) => {
  const item = { sessionId: 'changing', title: '更新中', updatedAt: 1, cwd: '/remote/one' }
  const { host } = makeDirectoryHost([item])
  t.after(() => host.stop())
  const release = Promise.withResolvers()
  const calls = []
  host.syncMirrorHistory = async (_peer, entry) => {
    calls.push(entry.updatedAt)
    await release.promise
  }
  await host.syncPeerMirrors(host.peers[0])
  item.updatedAt = 2
  await host.syncPeerMirrors(host.peers[0])
  assert.deepEqual(calls, [1])
  release.resolve()
  await nextEventLoop()
  assert.deepEqual(calls, [1, 2])
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  assert.deepEqual(calls, [1, 2])
})

test('directory sync discards history received after the relay closes', async (t) => {
  const { host, services } = makeDirectoryHost([
    { sessionId: 'stale', title: '断线前', updatedAt: 1, cwd: '/remote/one' },
  ])
  t.after(() => host.stop())
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  host.syncMirrorHistory = LinkHost.prototype.syncMirrorHistory
  const release = Promise.withResolvers()
  host.remoteCall = async () => release.promise
  const entry = host.mirrors.devices.dev_peer.sessions.stale
  const session = services.liveSessions.get(entry.localId)
  const sync = host.syncMirrorHistory(host.peers[0], entry, 'stale')
  host.closeRelay()
  release.resolve({ records: [{ kind: 'user', seq: 1, time: 1, text: '旧连接响应' }] })
  assert.equal(await sync, false)
  assert.equal(session.events.length, 0)
  assert.equal(entry.remoteSeq, -1)
})

test('directory sync drops pending work when stopped or reconnected', async (t) => {
  const { host } = makeDirectoryHost([
    { sessionId: 'stale', title: '待同步', updatedAt: 1, cwd: '/remote/one' },
  ])
  t.after(() => host.stop())
  await host.syncPeerMirrors(host.peers[0])
  await nextEventLoop()
  const entry = host.mirrors.devices.dev_peer.sessions.stale
  let calls = 0
  host.syncMirrorHistory = async () => { calls += 1 }
  entry.updatedAt = 2
  host.queueMirrorHistory(host.peers[0], entry, 'stale', false)
  host.closeRelay()
  await nextEventLoop()
  assert.equal(calls, 0)
  host.queueMirrorHistory(host.peers[0], entry, 'stale', false)
  await nextEventLoop()
  assert.equal(calls, 1)
  entry.updatedAt = 3
  host.queueMirrorHistory(host.peers[0], entry, 'stale', false)
  host.stop()
  await nextEventLoop()
  assert.equal(calls, 1)
})


test('directory sync discards a snapshot received after the relay closes', async (t) => {
  const { host, services, attached } = makeDirectoryHost([
    { sessionId: 'stale-snapshot', title: '断线前的目录', updatedAt: 1, cwd: '/remote/one' },
  ])
  t.after(() => host.stop())
  const remoteCall = host.remoteCall.bind(host)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  host.remoteCall = async (peerId, method, params, timeout) => {
    if (method === 'workspace.snapshot') {
      started.resolve()
      return release.promise
    }
    return remoteCall(peerId, method, params, timeout)
  }
  const sync = host.syncPeerMirrors(host.peers[0])
  await started.promise
  host.closeRelay()
  release.resolve({ archivedSessionIds: [] })
  await sync
  assert.equal(services.liveSessions.size, 0)
  assert.equal(attached.size, 0)
  assert.equal(host.mirrors.devices.dev_peer.sessions['stale-snapshot'], undefined)
})

test('directory sync preserves the original mirror when a rebuild connection changes', async (t) => {
  for (const stage of ['history', 'create']) {
    await t.test(stage, async () => {
      const services = makeServices()
      const registry = makeArchiveRegistry()
      registry.get = (workspaceId) => workspaceId === 'ws-local'
        ? { id: workspaceId, attachSession: async () => {} }
        : undefined
      services.workspaceRegistry = registry
      services.liveSessions.set('session-old-local', makeFakeSession('session-old-local'))
      services.sessions.events = async () => ({ records: [] })
      const host = makeHost(services)
      host.saveMirrorStore = () => {}
      let creates = 0
      services.sessionController.create = async (request) => {
        creates += 1
        services.liveSessions.set(request.sessionId, makeFakeSession(request.sessionId))
        if (stage === 'create') host.closeRelay()
        return { sessionId: request.sessionId }
      }
      host.remoteCall = async () => {
        if (stage === 'history') host.closeRelay()
        return { records: [], title: '旧连接历史' }
      }
      const entry = {
        localId: 'session-old-local', workspaceId: 'ws-remote',
        archiveLocal: false, archiveRemote: false, archiveDesired: false,
      }
      const device = {
        name: '出差笔记本',
        workspaces: { 'ws-remote': { localWorkspaceId: 'ws-local' } },
        sessions: { 'session-remote': entry },
      }
      try {
        assert.equal(await host.rebuildMirrorSession('dev_peer', device, 'session-remote', entry), false)
        assert.equal(creates, stage === 'create' ? 1 : 0)
        assert.equal(entry.localId, 'session-old-local')
        assert.equal(device.sessions['session-remote'], entry)
        assert.equal(registry.archived.has('session-old-local'), false)
      } finally {
        host.stop()
      }
    })
  }
})
