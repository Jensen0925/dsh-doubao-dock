import { WorkConfirmations } from '../src/work-confirmations.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DoubaoClient, type WorkGenerationLifecycle, type WorkGenerationOutcome, type WorkStreamEvent } from '../src/doubao/client.js'
import { PATHS } from '../src/doubao/protocol.js'
import type { ModelConfig } from '../src/types.js'

const session = { cookie: 'sessionid=offline-user-confirmation', userAgent: 'Offline Browser', query: { aid: 'offline-app', device_id: 'offline-device' }, capturedAt: '2026-12-20' }
const model: ModelConfig = { id: 'work-model', modelItemKey: 'work-model', name: 'Offline model', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: false, tools: false, thinking: 'disabled' }
const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const ack = frame('SSE_ACK', {
  ack_client_meta: { conversation_id: 'offline-confirm-cloud', section_id: 'section-1', index_in_conv: 1 },
  query_list: [{ question_id: 'question-1' }],
})
const end = frame('SSE_REPLY_END', { end_type: 3 })
const collect = async (stream: AsyncIterable<WorkStreamEvent>): Promise<WorkStreamEvent[]> => {
  const events: WorkStreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}
const options = { model, requestMode: 'chat' as const, requestKind: 'harness' as const, declaredTools: [] }

/** Only the two documented endpoints exist; an unexpected path fails the test loudly. */
function instance(chunks: string, stops: string[]) {
  return new DoubaoClient({ session, requestForTests: async url => {
    const path = new URL(String(url)).pathname
    if (path === PATHS.chat) return new Response(chunks)
    if (path === PATHS.breakStream) { stops.push(path); return Response.json({ code: 0 }) }
    throw new Error(`unexpected endpoint ${path}`)
  } })
}

const rejectsWith = (error: unknown, code: string, label: string): true => {
  assert.ok(error instanceof Error)
  assert.equal((error as { code?: string }).code, code)
  assert.match(error.message, new RegExp(label))
  assert.match(error.message, /豆包客户端/u)
  return true
}

function lifecycleRecorder() {
  const outcomes: WorkGenerationOutcome[] = []
  let operations = 0
  const lifecycle: WorkGenerationLifecycle = {
    beforeDispatch: () => `operation-${++operations}`,
    settled: (_operationId, outcome) => { outcomes.push(outcome) },
  }
  return { outcomes, lifecycle }
}

test('a confirmation card ends the turn with an actionable error instead of idling to a timeout', async () => {
  const stops: string[] = []
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', {
    content: { content_block: [{ block_type: 10041, block_id: 'confirm-1', content: {} }] },
  }) + end, stops)
  await assert.rejects(async () => collect(client.streamWorkChat('检查工作区', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '请求确认操作'))
  // The accepted turn is stopped upstream instead of being left to run unread.
  assert.deepEqual(stops, [PATHS.breakStream])
})

test('a block-shaped object inside ordinary tool data is not mistaken for a confirmation card', async () => {
  const stops: string[] = []
  const client = instance(ack + frame('STREAM_CHUNK', {
    message_id: 'tool-message-1',
    patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{
      block_type: 10024, block_id: 'tool-1',
      content: { generic_tool_block: { header: { summary: '已搜索工作区' }, input: { block_type: 10066, nested: { block_type: 10041 } } } },
    }] } }],
  }) + frame('STREAM_CHUNK', {
    message_id: 'answer-message-1',
    patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{ block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '整理完成。' } } }] } }],
  }) + end, stops)
  const events = await collect(client.streamWorkChat('整理文件', options))
  assert.ok(events.some(event => event.text === '整理完成。'))
  assert.equal(events.at(-1)?.done, true)
  assert.deepEqual(stops, [])
})

test('ordinary work cards are not mistaken for a confirmation and the turn still completes', async () => {
  const client = instance(ack
    + frame('STREAM_MSG_NOTIFY', { content: { content_block: [
      { block_type: 10019, block_id: 'file-1', content: { file_operation_block: { header: { summary: '已读取 2 个文件' } } } },
      { block_type: 10024, block_id: 'tool-1', content: { generic_tool_block: { header: { summary: '已搜索工作区' } } } },
    ] } })
    + frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '整理完成。' } } })
    + end, [])
  const events = await collect(client.streamWorkChat('整理文件', options))
  assert.ok(events.some(event => event.text === '整理完成。'))
  assert.equal(events.at(-1)?.done, true)
})

const ask = (blockType: number, questions: Array<string | Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  block_type: blockType, block_id: 'ask-1',
  content: { interaction_ask_block: {
    status: 1, clarify_id: 'clarify-1',
    questions: questions.map(question => typeof question === 'string' ? { title: question } : question),
    ...extra,
  } },
})

test('a clarifying question is relayed and ends the turn instead of waiting for an end frame', async () => {
  const stops: string[] = []
  // The server holds the connection with heartbeats and never sends SSE_REPLY_END.
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, ['请提供目标文件路径', '用哪个语言版本？'])] } }), stops)
  const events = await collect(client.streamWorkChat('检查工作区', options))
  const text = events.map(event => event.text).filter(Boolean).join('\n')
  assert.match(text, /豆包在等你补充信息/u)
  assert.match(text, /1\. 请提供目标文件路径/u)
  assert.match(text, /2\. 用哪个语言版本？/u)
  assert.equal(events.at(-1)?.done, true)
  // A waiting question is not a finished generation: nothing should be stopped.
  assert.deepEqual(stops, [])
})

test('the legacy 10070 carrier of the same interaction card is recognized by its content', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10070, ['选择要修改的文件'])] } }), [])
  const events = await collect(client.streamWorkChat('检查工作区', options))
  assert.match(events.map(event => event.text).filter(Boolean).join('\n'), /选择要修改的文件/u)
  assert.equal(events.at(-1)?.done, true)
})

test('a question on an async task stream is relayed and does not leave the turn empty', async () => {
  const paths: string[] = []
  const client = new DoubaoClient({ session, requestForTests: async url => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    if (path === PATHS.chat) return new Response(ack
      + frame('FETCH_STREAM', { fetch_type: 2, fetch_key: 'task-1', append_scene: 1 })
      + end)
    if (path === PATHS.asyncStream) return new Response(frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, ['子智能体需要你确认文件范围'])] } }))
    throw new Error(`unexpected endpoint ${path}`)
  } })
  const events = await collect(client.streamWorkChat('拆分任务', options))
  assert.match(events.map(event => event.text).filter(Boolean).join('\n'), /子智能体需要你确认文件范围/u)
  assert.equal(events.at(-1)?.done, true)
  assert.deepEqual(paths, [PATHS.chat, PATHS.asyncStream])
})

test('an approval quick reply fails the turn like a permission card', async () => {
  const stops: string[] = []
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [
    { block_type: 10080, block_id: 'approval-1', content: { quick_reply_block: { status: 1, scene: 7, items: [{ label: '允许' }] } } },
  ] } }) + end, stops)
  await assert.rejects(async () => collect(client.streamWorkChat('检查工作区', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '确认操作或授权'))
  assert.deepEqual(stops, [PATHS.breakStream])
})

test('an unconfirmed stop for a client confirmation does not pause the account', async () => {
  let turns = 0
  const { outcomes, lifecycle } = lifecycleRecorder()
  const client = new DoubaoClient({ session, generationLifecycle: lifecycle, requestForTests: async url => {
    const path = new URL(String(url)).pathname
    if (path === PATHS.breakStream) return Response.json({ code: 1 })
    if (path !== PATHS.chat) throw new Error(`unexpected endpoint ${path}`)
    turns += 1
    return new Response(turns === 1
      ? ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [{ block_type: 10041, block_id: 'confirm-1', content: {} }] } })
      : ack + frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '继续完成。' } } }) + end)
  } })
  await assert.rejects(async () => collect(client.streamWorkChat('检查工作区', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '请求确认操作'))
  // The card is a known wait, not an unknown result: the next turn must proceed.
  const events = await collect(client.streamWorkChat('重新开始', options))
  assert.ok(events.some(event => event.text === '继续完成。'))
  assert.equal(events.at(-1)?.done, true)
  // The durable outcome matters too: 'uncertain' would record a request barrier.
  assert.deepEqual(outcomes, ['rejected', 'completed'])
})

test('a rejected stop request for a client confirmation also leaves the next turn available', async () => {
  let turns = 0
  let stopAttempts = 0
  const { outcomes, lifecycle } = lifecycleRecorder()
  const client = new DoubaoClient({ session, generationLifecycle: lifecycle, requestForTests: async url => {
    const path = new URL(String(url)).pathname
    if (path === PATHS.breakStream) { stopAttempts += 1; throw new Error('offline stop transport failure') }
    if (path !== PATHS.chat) throw new Error(`unexpected endpoint ${path}`)
    turns += 1
    return new Response(turns === 1
      ? ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [{ block_type: 10041, block_id: 'confirm-1', content: {} }] } })
      : ack + frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '继续完成。' } } }) + end)
  } })
  await assert.rejects(async () => collect(client.streamWorkChat('检查工作区', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '请求确认操作'))
  assert.equal(stopAttempts, 1)
  const events = await collect(client.streamWorkChat('重新开始', options))
  assert.ok(events.some(event => event.text === '继续完成。'))
  assert.equal(events.at(-1)?.done, true)
  assert.deepEqual(outcomes, ['rejected', 'completed'])
})

test('a quick reply with numeric strings and a locally answered ask are parsed by value', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [
    { block_type: 10080, block_id: 'approval-1', content: { quick_reply_block: { status: '1', scene: '12' } } },
  ] } }), [])
  await assert.rejects(async () => collect(client.streamWorkChat('检查工作区', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '确认操作或授权'))
  const answered = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [
    { block_type: 10082, block_id: 'ask-1', content: { interaction_ask_block: { status: '2', questions: [{ title: '已回答' }] } } },
  ] } }) + frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '继续。' } } }) + end, [])
  assert.ok((await collect(answered.streamWorkChat('继续', options))).some(event => event.text === '继续。'))
})

test('an ask without visible questions still ends the turn with a clear note', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, [])] } }), [])
  const events = await collect(client.streamWorkChat('检查工作区', options))
  assert.match(events.map(event => event.text).filter(Boolean).join('\n'), /没有返回可显示的问题正文/u)
  assert.equal(events.at(-1)?.done, true)
})

test('text and questions arriving in one frame keep the text first', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [
    { block_type: 10000, block_id: 'lead', content: { text_block: { text: '在读取之前需要确认：' } } },
    ask(10082, ['目标文件是哪个？']),
  ] } }), [])
  const events = await collect(client.streamWorkChat('检查工作区', options))
  const text = events.map(event => event.text).filter(Boolean).join('')
  assert.ok(text.indexOf('在读取之前需要确认：') < text.indexOf('目标文件是哪个？'))
  assert.equal(events.at(-1)?.done, true)
})

test('suggestions, answered asks and non-blocking scenes are left alone', async () => {
  const client = instance(ack
    + frame('STREAM_MSG_NOTIFY', { content: { content_block: [
      { block_type: 10080, block_id: 'suggestion-1', content: { quick_reply_block: { status: 1, scene: 1 } } },
      ask(10082, ['已经回答过的问题'], { status: 2 }),
      ask(10082, ['不可见的问题'], { quick_reply_scene: 11 }),
    ] } })
    + frame('STREAM_CHUNK', { block_type: 10000, block_id: 'answer-1', content: { text_block: { text: '继续完成。' } } })
    + end, [])
  const events = await collect(client.streamWorkChat('继续', options))
  assert.ok(events.some(event => event.text === '继续完成。'))
  assert.equal(events.at(-1)?.done, true)
})

test('question options are relayed so a reply can name one instead of guessing', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, [
    {
      title: '这批封面想讲什么主题？',
      options: [
        { label: '备考干货', description: '复习方法与真题复盘' },
        { label: '工具实测', description: 'Agent 与本地部署' },
      ],
    },
  ])] } }), [])
  const text = (await collect(client.streamWorkChat('做封面', options))).map(event => event.text).filter(Boolean).join('\n')
  assert.match(text, /可选：备考干货 \/ 工具实测/u)
  // Option descriptions are context for the official UI, not part of the answer.
  assert.doesNotMatch(text, /复习方法与真题复盘/u)
})

test('only a bounded number of short options is relayed per question', async () => {
  const labels = Array.from({ length: 8 }, (_, index) => ({ label: `选项${index + 1}` }))
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, [
    { title: '选哪个？', options: labels },
  ])] } }), [])
  const text = (await collect(client.streamWorkChat('做封面', options))).map(event => event.text).filter(Boolean).join('\n')
  assert.match(text, /选项1 \/ 选项2 \/ 选项3 \/ 选项4/u)
  assert.doesNotMatch(text, /选项5/u)
})

test('a long questionnaire is clipped instead of flooding the host context', async () => {
  const questions = Array.from({ length: 5 }, (_, index) => ({
    title: `问题${index + 1}：` + '很长的说明'.repeat(120),
    options: Array.from({ length: 4 }, (_, option) => ({ label: `选项${option + 1}：` + '甲'.repeat(180) })),
  }))
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, questions)] } }), [])
  const text = (await collect(client.streamWorkChat('做封面', options))).map(event => event.text).filter(Boolean).join('\n')
  assert.ok(text.length < 4_200, `relayed text should stay bounded, got ${text.length}`)
  assert.match(text, /…/u)
  assert.match(text, /请在 Harness 里直接回复/u)
})

const handoff = (taskId: string): string => frame('FETCH_STREAM', { fetch_key: taskId, fetch_type: 2, append_scene: 7 })

/** Chat plus async task streams; records which task streams were requested. */
function taskInstance(main: string, tasks: Record<string, string>, stops: string[], requested: string[], generationLifecycle?: WorkGenerationLifecycle) {
  return new DoubaoClient({ session, generationLifecycle, requestForTests: async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === PATHS.chat) return new Response(main)
    if (path === PATHS.asyncStream) {
      const taskId = String((JSON.parse(String(init?.body ?? '{}')) as { task_id?: string }).task_id)
      requested.push(taskId)
      const chunks = tasks[taskId]
      if (chunks === undefined) throw new Error(`unexpected task ${taskId}`)
      return new Response(chunks, { headers: { 'content-type': 'text/event-stream' } })
    }
    if (path === PATHS.breakStream) { stops.push(path); return Response.json({ code: 0 }) }
    throw new Error(`unexpected endpoint ${path}`)
  } })
}

test('a sub-agent question ends the turn instead of waiting on its sibling tasks', async () => {
  const stops: string[] = [], requested: string[] = []
  const client = taskInstance(
    ack + handoff('task-1') + handoff('task-2') + end,
    {
      'task-1': frame('STREAM_MSG_NOTIFY', { content: { content_block: [ask(10082, ['还需要继续吗？'])] } }),
      'task-2': frame('STREAM_CHUNK', { block_type: 10000, block_id: 'later', content: { text_block: { text: '不该出现' } } }) + end,
    },
    stops, requested,
  )
  const events = await collect(client.streamWorkChat('并行处理', options))
  assert.deepEqual(requested, ['task-1'])
  assert.match(events.map(event => event.text).filter(Boolean).join('\n'), /还需要继续吗/u)
  assert.equal(events.at(-1)?.done, true)
  assert.doesNotMatch(events.map(event => event.text).filter(Boolean).join('\n'), /不该出现/u)
  assert.deepEqual(stops, [])
})

test('a permission card in a sub-agent task still fails the turn at once', async () => {
  const stops: string[] = [], requested: string[] = []
  const { outcomes, lifecycle } = lifecycleRecorder()
  const client = taskInstance(
    ack + handoff('task-1') + end,
    { 'task-1': frame('STREAM_MSG_NOTIFY', { content: { content_block: [{ block_type: 10066, block_id: 'permission-task', content: {} }] } }) },
    stops, requested, lifecycle,
  )
  await assert.rejects(async () => collect(client.streamWorkChat('并行处理', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '申请权限'))
  assert.deepEqual(requested, ['task-1'])
  // The main reply had already ended, but its pending task still gets a stop request.
  assert.deepEqual(stops, [PATHS.breakStream])
  assert.deepEqual(outcomes, ['rejected'])
})

test('the content_blocks_v2 carrier is read like content_block', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_blocks_v2: [
    { block_type: 10000, block_id: 'v2-answer', content: { text_block: { text: '来自 v2 的正文' } } },
  ] } }) + end, [])
  const events = await collect(client.streamWorkChat('你好', options))
  assert.ok(events.some(event => event.text === '来自 v2 的正文'))
  assert.equal(events.at(-1)?.done, true)
})

test('an ask in the content_blocks_v2 carrier still ends the turn', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: { content_blocks_v2: [ask(10082, ['v2 里的问题？'])] } }), [])
  const events = await collect(client.streamWorkChat('做封面', options))
  assert.match(events.map(event => event.text).filter(Boolean).join('\n'), /v2 里的问题/u)
  assert.equal(events.at(-1)?.done, true)
})

test('an empty legacy array does not hide a populated content_blocks_v2 carrier', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: {
    content_block: [],
    content_blocks_v2: [{ block_type: 10000, block_id: 'v2-answer', content: { text_block: { text: '来自 v2 的正文' } } }],
  } }) + end, [])
  const events = await collect(client.streamWorkChat('你好', options))
  assert.ok(events.some(event => event.text === '来自 v2 的正文'))
  assert.equal(events.at(-1)?.done, true)
})

test('a populated content_blocks_v2 carrier takes precedence over a stale content_block', async () => {
  const client = instance(ack + frame('STREAM_MSG_NOTIFY', { content: {
    content_block: [{ block_type: 10000, block_id: 'legacy-answer', content: { text_block: { text: '旧载体的正文' } } }],
    content_blocks_v2: [{ block_type: 10000, block_id: 'v2-answer', content: { text_block: { text: '来自 v2 的正文' } } }],
  } }) + end, [])
  const events = await collect(client.streamWorkChat('你好', options))
  const text = events.map(event => event.text).filter(Boolean).join('')
  assert.equal(text, '来自 v2 的正文')
  assert.equal(events.at(-1)?.done, true)
})

test('a STREAM_CHUNK patch with both carriers is read once from the preferred carrier', async () => {
  const chunk = frame('STREAM_CHUNK', {
    message_id: 'dual-carrier-message',
    patch_op: [{ patch_object: 1, patch_type: 1, patch_value: {
      content_block: [{ block_type: 10000, block_id: 'legacy-answer', content: { text_block: { text: '旧载体的正文' } } }],
      content_blocks_v2: [{ block_type: 10000, block_id: 'v2-answer', content: { text_block: { text: '来自 v2 的正文' } } }],
    } }],
  })
  const client = instance(ack + chunk + end, [])
  const events = await collect(client.streamWorkChat('你好', options))
  assert.equal(events.map(event => event.text).filter(Boolean).join(''), '来自 v2 的正文')
  assert.equal(events.at(-1)?.done, true)
})

/** The real stream wraps blocks in STREAM_CHUNK patch_op, not in a bare block array. */
const chunkPatch = (blocks: unknown[]): string => frame('STREAM_CHUNK', {
  message_id: 'live-message-1',
  patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: blocks } }],
})

test('a real STREAM_CHUNK patch_op ask relays three questions with option labels', async () => {
  const liveAsk = {
    block_type: 10082, block_id: 'ask-live-1', parent_id: 'thinking-1',
    content: { interaction_ask_block: {
      clarify_id: 'clarify-live-1', status: 1,
      questions: [
        {
          question_id: 'question_1', type: 1, title: '这 9 张「2026 考研备考」封面主要围绕哪个主题方向？', required: true,
          options: ['全年备考规划', '单科干货提分', '心态与避坑经验', '冲刺倒计时打卡'].map((label, index) => ({
            label, description: '选项说明', option_id: `option_${index + 1}`,
          })),
          question_capability: { allow_text: true, text_placeholder: '自定义描述...' },
          answer: { status: 1, question_id: 'question_1' },
        },
        {
          question_id: 'question_2', type: 1, title: '9 张封面希望采用哪种视觉风格？', required: true,
          options: ['清爽手账拼贴风', '极简大字干货风', '复古胶片学院风', '暗色霓虹科技风'].map((label, index) => ({ label, option_id: `option_${index + 1}` })),
        },
        {
          question_id: 'question_3', type: 1, title: '这 9 张图之间希望是什么关系？', required: true,
          options: ['统一系列编号', '3 组主题小系列', '9 张各自独立', '连续剧情式连载'].map((label, index) => ({ label, option_id: `option_${index + 1}` })),
        },
      ],
      thinking_content: { processing_status_text: '正在询问用户' },
      block_display_control: { clear_on_message_finish: true },
    } },
    is_finish: false, patch_type: 2,
  }
  const stops: string[] = []
  const client = instance(ack + chunkPatch([liveAsk]), stops)
  const events = await collect(client.streamWorkChat('做 9 张封面', options))
  const text = events.map(event => event.text).filter(Boolean).join('\n')
  assert.match(text, /豆包在等你补充信息/u)
  assert.match(text, /这 9 张「2026 考研备考」封面主要围绕哪个主题方向？/u)
  assert.match(text, /可选：全年备考规划 \/ 单科干货提分 \/ 心态与避坑经验 \/ 冲刺倒计时打卡/u)
  assert.match(text, /可选：清爽手账拼贴风 \/ 极简大字干货风 \/ 复古胶片学院风 \/ 暗色霓虹科技风/u)
  assert.match(text, /可选：统一系列编号 \/ 3 组主题小系列 \/ 9 张各自独立 \/ 连续剧情式连载/u)
  assert.equal(events.at(-1)?.done, true)
  assert.deepEqual(stops, [])
})

test('a real STREAM_CHUNK patch_op local-computer confirmation fails and stops the stream', async () => {
  const liveConfirmation = {
    block_type: 10080, block_id: 'approval-live-1', parent_id: 'elapsed-1',
    content: { quick_reply_block: {
      items: [{ text: '跳过', action_type: 1009 }, { text: '去操作', action_type: 1019 }],
      status: 1, scene: 8, interaction_type: 1,
      decision_context: {
        environment: { title: '操作电脑' },
        title: '打开 Mac 上的计算器需要你确认允许操作本地电脑。请在卡片中完成确认，确认后我会继续打开计算器。',
      },
      block_display_control: { clear_on_message_finish: true },
    } },
    is_finish: false, patch_type: 2,
  }
  const stops: string[] = []
  const client = instance(ack + chunkPatch([liveConfirmation]), stops)
  await assert.rejects(async () => collect(client.streamWorkChat('打开计算器', options)), error => rejectsWith(error, 'USER_CONFIRMATION_REQUIRED', '确认操作或授权'))
  assert.deepEqual(stops, [PATHS.breakStream])
})

test('explicitly handled official cards resume the same stream once, without submitting an upstream action', async () => {
  const stops: string[] = [], seen: unknown[] = []
  const notice = { block_type:10080, block_id:'pending', content:{ quick_reply_block:{
    status:1, scene:8, decision_context:{environment:{ title:'本机' }, title:'核对操作', privateValue:'do-not-relay'},
    items:[{text:'选择', payload:'do-not-relay'}],
  } } }
  const answer = frame('STREAM_CHUNK', { block_type:10000, block_id:'answer', content:{text_block:{text:'处理完成'}} })
  const client = instance(ack + chunkPatch([notice, {...notice, block_id:'pending-2'}]) + chunkPatch([notice]) + answer + end, stops)
  const result = await collect(client.streamWorkChat('测试', {...options, waitForUser: async notice => { seen.push(notice); return 'handled' }}))
  assert.deepEqual(seen, Array(2).fill({label:'确认操作或授权', title:'核对操作', environment:'本机'}))
  assert.equal(result.map(item => item.text).join(''), '处理完成')
  assert.equal(result.at(-1)?.done, true)
  assert.deepEqual(stops, [])
})

test('stopping or timing out a card stops the accepted request and never replays it', async () => {
  for (const action of ['stop','expired','unavailable'] as const) {
    const stops: string[] = []
    const client = instance(ack + chunkPatch([{block_type:10041, block_id:'example', content:{}}]) + end, stops)
    await assert.rejects(collect(client.streamWorkChat('测试', { ...options, waitForUser: async () => action })),
      error => rejectsWith(error, {stop:'USER_CONFIRMATION_STOPPED',expired:'USER_CONFIRMATION_EXPIRED',unavailable:'USER_CONFIRMATION_REQUIRED'}[action], '豆包客户端'))
    assert.deepEqual(stops, [PATHS.breakStream])
  }
})

test('handled main and sub-agent cards preserve neighboring output without relaying card contents', async () => {
  const card = { block_type: 10066, block_id: 'permission', content: { text_block: { text: 'private approval details' } } }
  const answer = (text: string) => ({ block_type: 10000, block_id: text, content: { text_block: { text } } })
  const stops: string[] = [], requested: string[] = []
  const client = taskInstance(
    ack + chunkPatch([card, answer('正文')]) + chunkPatch([card, answer('后续')]) + handoff('task-1') + end,
    { 'task-1': frame('STREAM_MSG_NOTIFY', { content: { content_block: [card, answer('子任务')] } }) + end },
    stops, requested,
  )
  let prompts = 0
  const events = await collect(client.streamWorkChat('测试', { ...options, waitForUser: async () => { prompts++; return 'handled' } }))
  assert.equal(prompts, 2)
  assert.equal(events.map(event => event.text).join(''), '正文后续子任务')
  assert.equal(events.at(-1)?.done, true)
  assert.deepEqual(requested, ['task-1'])
  assert.deepEqual(stops, [])
})

const pendingCard = chunkPatch([{ block_type: 10041, block_id: 'interactive', content: {} }])
for (const subtask of [false, true]) {
  const source = subtask ? 'async task' : 'main stream'
  test(`an interactive stop on the ${source} settles only after a confirmed upstream stop`, async () => {
    for (const decision of ['stop', 'expired', 'unavailable'] as const) {
      for (const confirmed of [false, true]) {
        const { outcomes, lifecycle } = lifecycleRecorder()
        let stops = 0
        const client = new DoubaoClient({ session, generationLifecycle: lifecycle, requestForTests: async input => {
          const path = new URL(String(input)).pathname
          if (path === PATHS.breakStream) { stops++; return Response.json({ code: confirmed ? 0 : 1 }) }
          if (subtask && path === PATHS.chat) return new Response(ack + handoff('task-1') + end)
          assert.equal(path, subtask ? PATHS.asyncStream : PATHS.chat)
          return new Response((subtask ? '' : ack) + pendingCard + end)
        } })
        await assert.rejects(collect(client.streamWorkChat('测试', { ...options, waitForUser: async () => decision })),
          { code: { stop: 'USER_CONFIRMATION_STOPPED', expired: 'USER_CONFIRMATION_EXPIRED', unavailable: 'USER_CONFIRMATION_REQUIRED' }[decision] })
        assert.equal(stops, 1)
        assert.deepEqual(outcomes, [decision === 'unavailable' ? 'rejected' : confirmed ? 'cancelled' : 'uncertain'])
        if (!confirmed && decision !== 'unavailable') {
          await assert.rejects(collect(client.streamWorkChat('下一轮', options)), { code: 'GENERATION_UNCONFIRMED' })
          assert.equal(stops, 1)
        }
      }
    }
  })

  test(`the ${source} withdraws a live prompt on error, EOF, or caller cancellation`, async () => {
    for (const reason of ['error', 'eof', 'cancel']) {
      const queue = new WorkConfirmations()
      queue.list('s', 'a')
      const { outcomes, lifecycle } = lifecycleRecorder()
      const caller = new AbortController()
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({ start(c) {
        controller = c
        c.enqueue(Buffer.from((subtask ? '' : ack) + pendingCard))
      } })
      const client = new DoubaoClient({ session, generationLifecycle: lifecycle, requestForTests: async input => {
        const path = new URL(String(input)).pathname
        if (path === PATHS.breakStream) return Response.json({ code: 1 })
        if (subtask && path === PATHS.chat) return new Response(ack + handoff('task-1') + end)
        assert.equal(path, subtask ? PATHS.asyncStream : PATHS.chat)
        return new Response(stream)
      } })
      let id = ''
      const result = collect(client.streamWorkChat('测试', { ...options, signal: caller.signal, waitForUser(notice, signal) {
        const pending = queue.wait('s', 'a', notice, signal)
        id = queue.list('s', 'a')[0].id
        queueMicrotask(() => {
          if (reason === 'error') controller.error(new Error('stream disconnected'))
          else if (reason === 'eof') controller.close()
          else caller.abort()
        })
        return pending
      } }))
      await assert.rejects(result, reason === 'cancel' ? { name: 'AbortError' } :
        { code: reason === 'eof' ? 'STREAM_CLOSED' : subtask ? 'TASK_STREAM_CLOSED' : 'TRANSPORT' })
      assert.ok(id)
      assert.deepEqual(queue.list('s', 'a'), [])
      assert.equal(queue.answer('s', 'a', id, 'handled'), false)
      assert.deepEqual(outcomes, ['uncertain'])
    }
  })
}

test('a closed reader can still contain a complete answer after a delayed confirmation', async () => {
  const client = instance(ack + pendingCard + chunkPatch([{ block_type: 10000, block_id: 'answer', content: { text_block: { text: '完成' } } }]) + end.trimEnd(), [])
  const events = await collect(client.streamWorkChat('测试', { ...options, waitForUser: async () => {
    await new Promise(resolve => setImmediate(resolve))
    return 'handled'
  } }))
  assert.equal(events.map(event => event.text).join(''), '完成')
  assert.equal(events.at(-1)?.done, true)
})
