import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { blockState, buildWorkBody, collectImages, collectText, DAILY_CHECKIN_GROUP, parseCheckinResult, parseDailyCheckin, parseFrames, parseModels, parseQuota, record, type DoubaoImage } from '../src/doubao/protocol.js'
import { DEFAULT_CONTEXT_WINDOW } from '../src/model-context.js'
import type { ModelConfig } from '../src/types.js'
const model: ModelConfig = { id: 'auto', modelItemKey: '9', name: '自动', mode: 'work', source: 'manual', enabled: true, contextWindow: 128000, maxTokens: 8192, images: false, reasoning: true, tools: true, thinking: 'enabled', reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '8', name: '中', level: 8 }, { id: '5', name: '高', level: 5 }] }

const generatedCreation = (url: string, variant = 'image_ori_raw') => ({
  id: 'generated-task', type: 1, image: { key: 'generated-key', [variant]: { url, width: 1024, height: 768 } },
})
const richMediaImage = (creation: unknown) => ({
  block_type: 10084, block_id: 'rich-media-result', content: { rich_media_layout_block: { media: [{ type: 6, creation }] } },
})

test('generated images are collected from the final rich media layout used by Doubao', () => {
  const image = generatedCreation('https://fixture.invalid/generated.png')
  const images = collectImages({ message: { content_blocks_v2: [richMediaImage(image)] } })
  assert.deepEqual(images, [{
    url: 'https://fixture.invalid/generated.png', variant: 'image_ori_raw', taskId: 'generated-task', key: 'generated-key', width: 1024, height: 768,
  }])
})

test('creation and rich media frames share image identity and upgrade previews without duplicate output', () => {
  const images: DoubaoImage[] = []
  collectImages({ block_type: 2074, content: { creation_block: { creations: [generatedCreation('https://fixture.invalid/preview.png', 'image_preview')] } } }, images)
  const original = richMediaImage(generatedCreation('https://fixture.invalid/original.png'))
  collectImages(original, images)
  collectImages(original, images)
  collectImages(richMediaImage(generatedCreation('https://fixture.invalid/thumb.png', 'image_thumb')), images)
  assert.equal(images.length, 1)
  assert.equal(images[0].url, 'https://fixture.invalid/original.png')
  assert.equal(images[0].variant, 'image_ori_raw')
  assert.equal(images[0].taskId, 'generated-task')
})

test('a rounded task number or blank key cannot coalesce unrelated generated images', () => {
  const images = collectImages(['one', 'two'].map(name => richMediaImage({
    id: Number.MAX_SAFE_INTEGER + 1, image: { key: '  ', image_ori: { url: 'https://fixture.invalid/' + name } },
  })))
  assert.deepEqual(images, [
    { url: 'https://fixture.invalid/one', variant: 'image_ori' },
    { url: 'https://fixture.invalid/two', variant: 'image_ori' },
  ])
})

test('image dimensions belong to the selected URL and survive partial updates of that URL', () => {
  const images: DoubaoImage[] = []
  const preview = richMediaImage(generatedCreation('https://fixture.invalid/preview.png', 'image_preview'))
  const original = (size: object) => richMediaImage({ id: 'generated-task', image: {
    image_ori_raw: { url: 'https://fixture.invalid/original.png', ...size },
  } })
  for (const frame of [preview, original({ width: 0, height: -1 }), preview]) collectImages(frame, images)
  assert.deepEqual(images, [{ url: 'https://fixture.invalid/original.png', taskId: 'generated-task', key: 'generated-key', variant: 'image_ori_raw' }])
  collectImages(original({ width: 2048 }), images)
  collectImages(original({ height: 1536 }), images)
  assert.equal(images[0].width, 2048)
  assert.equal(images[0].height, 1536)
})

test.each([false, true])('a later image frame coalesces separate task and key aliases without losing the best URL (reverse: %s)', reverse => {
  const images: DoubaoImage[] = []
  const partials = [
    { id: 'generated-task', image: { image_preview: { url: 'https://fixture.invalid/preview.png' } } },
    { image: { key: 'generated-key', image_ori_raw: { url: 'https://fixture.invalid/original.png', width: 2048, height: 2048 } } },
  ]
  for (const partial of reverse ? partials.reverse() : partials) collectImages(richMediaImage(partial), images)
  assert.equal(images.length, 2, 'the partial frames do not yet share an identity')
  collectImages(richMediaImage(generatedCreation('https://fixture.invalid/thumb.png', 'image_thumb')), images)
  assert.deepEqual(images, [{ url: 'https://fixture.invalid/original.png', width: 2048, height: 2048, variant: 'image_ori_raw', taskId: 'generated-task', key: 'generated-key' }])
})

test('image collection excludes other rich media, input attachments and intermediate generation tools', () => {
  const creation = generatedCreation('https://fixture.invalid/hidden.png')
  const blocks = [
    { block_type: 10084, content: { rich_media_layout_block: { media: [{ type: 7, creation }, { type: 1, image: creation.image }] } } },
    { block_type: 10052, content: { attachment_block: { attachments: [{ type: 1, image: creation.image }] } } },
    { block_type: 10010, content: { gen_image_block: { images: [{ uri: 'intermediate-image', ...creation.image }] } } },
  ]
  assert.deepEqual(collectImages({ content_block: blocks }), [])
})

test('incomplete rich media frames safely wait for a usable creation image', () => {
  for (const value of [
    { block_type: 10084 },
    { block_type: 10084, content: null },
    { block_type: 10084, content: { rich_media_layout_block: {} } },
    { block_type: 10084, content: { rich_media_layout_block: { media: {} } } },
    { block_type: 10084, content: { rich_media_layout_block: { media: [null, {}, { type: 6 }, { type: 6, creation: null }] } } },
    richMediaImage({ id: 'waiting-task' }),
    richMediaImage({ id: 'waiting-task', image: { image_ori_raw: { url: '' } } }),
  ]) assert.deepEqual(collectImages(value), [])
})

test('daily check-in discovery requires the actual campaign, task and explicit today state', () => {
  const daily = { checked_in_today: false, continuous_days: 2, reward: { reward_amount: '200' }, reward_status: 1 }
  const payload = { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [
    { campaign_code: 'chat_daily', task_kind: 'chat_activity' },
    { campaign_code: 'daily_signin', campaign_group_code: DAILY_CHECKIN_GROUP, daily_checkin: daily },
  ] } }
  assert.deepEqual(parseDailyCheckin(payload), { scene: DAILY_CHECKIN_GROUP, checkedInToday: false, reward: 200, rewardFailed: false })
  assert.equal(parseDailyCheckin({ data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [] } }), undefined)
  for (const invalid of [undefined, { data: {} }, { data: { tasks: [] } }, { data: { campaign_code: 'other', tasks: [] } }, { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [null] } },
    { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin' }] } },
    { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', daily_checkin: { checked_in_today: 'false' } }] } },
    { data: { campaign_code: DAILY_CHECKIN_GROUP, tasks: [{ campaign_code: 'daily_signin', campaign_group_code: 'other', daily_checkin: daily }] } },
  ]) assert.throws(() => parseDailyCheckin(invalid))
  assert.deepEqual(parseDailyCheckin({ data: { campaign_group_code: DAILY_CHECKIN_GROUP, tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: true, reward_status: '4' } }] } }), { scene: DAILY_CHECKIN_GROUP, checkedInToday: true, rewardFailed: true })
})

test('check-in claims require checked_in and distinguish idempotence from a new reward', () => {
  assert.deepEqual(parseCheckinResult({ data: { checked_in: true, reward_amount: '200', reward_status: 3 } }), { status: 'success', reward: 200 })
  assert.deepEqual(parseCheckinResult({ data: { checked_in: true, idempotent: true } }), { status: 'already' })
  assert.deepEqual(parseCheckinResult({ data: { checked_in: true, reward_amount: 'unknown' } }), { status: 'success' })
  for (const data of [undefined, {}, { checked_in: false }, { checked_in: 'true' }, { idempotent: true }, { checked_in: true, reward_status: '4', reward_amount: 200 }]) {
    assert.throws(() => parseCheckinResult({ data }))
  }
})

test('captured work shape mirrors model/effort, keeps private workspace, and invents no location permissions', () => {
  const body = buildWorkBody('hello', { model, reasoningEffort: '8', runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' })
  const option = record(body.option)!
  assert.equal(option.agent_mode, 1)
  assert.equal(option.conversation_mode, 2)
  assert.equal(option.need_deep_think, 10001)
  assert.equal(record(option.model_config)?.model_item_key, '9')
  assert.equal(record(option.model_config)?.reasoning_effort, 8)
  assert.equal(record(option.aggregate_params)?.mode_id, '3')
  assert.equal(record(option.conversation_init_ext)?.reasoning_effort, '8')
  const task = record(option.general_task_param)!
  assert.equal(task.runtime_type, 2)
  assert.equal(record(task.client_option)?.workspace, '/private/task')
  assert.equal(record(body.ext)?.general_task_param, JSON.stringify(task))
  assert.deepEqual(record(body.client_meta)?.local_permissions, [])
})

test('direct work requests use the saved reasoning default and preserve explicit effort selection', () => {
  const configured = { ...model, defaultReasoningEffort: '8' }
  const options = { model: configured, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' }
  for (const [body, expected] of [[buildWorkBody('hello', options), 8], [buildWorkBody('hello', { ...options, reasoningEffort: '3' }), 3]] as const) {
    const option = record(body.option)!
    assert.equal(record(option.model_config)?.reasoning_effort, expected)
    assert.equal(record(option.conversation_init_ext)?.reasoning_effort, String(expected))
    assert.equal(record(option.aggregate_params)?.reasoning_effort, String(expected))
  }
})

test.each([{ label: 'missing', reasoningLevels: undefined }, { label: 'empty', reasoningLevels: [] }])('$label effort menus honor the fallback ladder', ({ reasoningLevels }) => {
  const options = { model: { ...model, reasoningLevels }, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' }
  for (const [requested, expected] of [[undefined, 5], ['3', 3], ['low', 3]] as const) {
    const body = buildWorkBody('summarize the conversation', { ...options, reasoningEffort: requested })
    const option = record(body.option)!
    assert.equal(record(option.model_config)?.reasoning_effort, expected)
    assert.equal(record(option.conversation_init_ext)?.reasoning_effort, String(expected))
    assert.equal(record(option.aggregate_params)?.reasoning_effort, String(expected))
  }
})

test('the last menu effort is the default while explicit named efforts keep their protocol meaning', () => {
  const configured = { ...model, reasoningLevels: [{ id: '3', name: '低', level: 3 }, { id: '5', name: '高', level: 5 }, { id: '8', name: '中', level: 8 }] }
  const options = { model: configured, runtimeRoot: '/private/task', deviceId: 'own-device', aid: 'own-app', clientEnvId: 'own-env' }
  assert.equal(record(record(buildWorkBody('hello', options).option)?.model_config)?.reasoning_effort, 8)
  assert.equal(record(record(buildWorkBody('hello', { ...options, reasoningEffort: 'high' }).option)?.model_config)?.reasoning_effort, 5)
})

test('model discovery exposes only work entries, literal keys and menu-order effort ladders', () => {
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf_v2: { model_list: { item_list: [
    { model_item_key: '3', name: '聊天', default_mode: '1' },
    { model_item_key: 'seed-lite-7b', name: 'Lite', default_mode: '3', reasoning_effort_config: { option_list: [{ name: '低', level: 3 }, { name: '中', level: 8 }, { name: '高', level: 5 }] }, tag_list: [{ text: '0.01x' }] },
    { model_item_key: 'person-kimi', name: 'Kimi', default_mode: 3 },
    { model_item_key: '4', name: '已下线', default_mode: '3' },
  ] } } } }] } })
  assert.deepEqual(models.map(m => m.modelItemKey), ['seed-lite-7b', 'person-kimi'])
  assert.deepEqual(models[0].reasoningLevels?.map(level => level.level), [3, 8, 5])
  assert.equal(models[0].reasoning, true)
  assert.equal(models[1].reasoning, false)
  assert.equal(models[1].thinking, 'disabled')
  assert.equal(models[0].enabled, false)
  assert.equal(models[0].badge, '0.01x')
  assert.equal(models[0].contextWindow, DEFAULT_CONTEXT_WINDOW)
})

test('model discovery deduplicates large reasoning menus in first-seen order', () => {
  const options = Array.from({ length: 2048 }, (_, level) => ({ name: `档位 ${level}`, level }))
  options.push({ name: '重复首项', level: 0 }, { name: '重复末项', level: 2047 })
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: [{
    model_item_key: 'large-menu', name: '大菜单', default_mode: '3', reasoning_effort_config: { option_list: options },
  }] } } }] } })
  assert.equal(models[0].reasoningLevels?.length, 2048)
  assert.equal(models[0].reasoningLevels?.[0].name, '档位 0')
  assert.equal(models[0].reasoningLevels?.at(-1)?.name, '档位 2047')
})

test('model menu preserves current campaign labels and multipliers without inventing missing tags', () => {
  const labels = ['小额免费', '限时优惠 0.01x', '0.65x', '新上线 0.80x']
  const models = parseModels({ data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: [
    ...labels.map((label, index) => ({ model_item_key: `tag-${index}`, name: `模型 ${index}`, default_mode: '3', tag_list: [{ text: ` ${label} ` }, { text: label }, null, {}, { text: '' }, { text: 123 }] })),
    { model_item_key: 'multiple', name: '多个标签', default_mode: '3', tag_list: [{ text: '新上线' }, { text: '0.47x' }] },
    { model_item_key: 'no-tags', name: '没有活动标签', default_mode: '3' },
  ] } } }] } })
  assert.deepEqual(models.slice(0, labels.length).map(model => model.badge), labels)
  assert.equal(models.at(-2)?.badge, '新上线 · 0.47x')
  assert.equal(models.at(-1)?.badge, undefined)
})

test('quota preserves true amounts and unknown reset times instead of fabricating a balance', () => {
  const quota = parseQuota({ data: { current_subscription: { display: { short_name: '标准套餐' } }, window_limit_section: { window_limit_groups: [{ feature_group_name: '套餐积分', window_limits: [{ window_type: 4, total_amount: '9,000', used_amount: '449', end_time: 0 }] }] }, incentive_quota_section: { window_limit_groups: [{ window_limits: [{ window_type: 3, used_percent: 25, end_time: 1800000000000 }] }] } } })
  assert.equal(quota.planName, '标准套餐')
  assert.equal(quota.available, 8551)
  assert.equal(quota.windows[0].resetAt, undefined)
  assert.equal(quota.windows[1].remaining, 75)
  assert.equal(quota.windows[1].unit, '%')
  const unknown = parseQuota({ data: { window_limit_section: { window_limit_groups: [{ window_limits: [{ window_type: 4 }] }] } } })
  assert.equal(unknown.available, undefined)
  assert.equal(unknown.windows[0].remaining, undefined)
})

test('quota ignores invalid grouped numbers and out-of-range reset timestamps', () => {
  const quota = parseQuota({ data: { window_limit_section: { window_limit_groups: [{ window_limits: [
    { window_type: 4, total_amount: '1,,000', used_amount: '1,2', end_time: 1e300 },
    { window_type: 4, total_amount: '9,000', used_amount: '449', end_time: 1800000000000 },
  ] }] } } })
  assert.equal(quota.available, 8551)
  assert.equal(quota.windows[0].total, undefined)
  assert.equal(quota.windows[0].used, undefined)
  assert.equal(quota.windows[0].resetAt, undefined)
  assert.equal(quota.windows[1].resetAt, new Date(1800000000000).toISOString())
})

test('soon-expiring points use only actual incentive balances ending within seven days', () => {
  const now = Date.now()
  const quota = parseQuota({ data: {
    window_limit_section: { window_limit_groups: [{ feature_group_name: '套餐积分', window_limits: [{ window_type: 4, total_amount: 100, used_amount: 0, end_time: Math.floor((now + 24 * 60 * 60 * 1000) / 1000) }] }] },
    incentive_quota_section: { window_limit_groups: [{ window_limits: [
      { window_type: 3, total_amount: '50', used_amount: '19.78', end_time: now + 2 * 24 * 60 * 60 * 1000 },
      { window_type: 3, total_amount: 80, used_amount: 20, end_time: Math.floor((now + 9 * 24 * 60 * 60 * 1000) / 1000) },
      { window_type: 1, total_amount: 80, used_amount: 20, end_time: now + 24 * 60 * 60 * 1000 },
      { window_type: 3, used_percent: 25, end_time: now + 24 * 60 * 60 * 1000 },
    ] }] },
  } })
  assert.equal(quota.expiringSoon, 30.22)
  assert.equal(quota.available, 190.22)
})

test('SSE frame parser retains event names, CRLF, partial tails and reasoning parent linkage', () => {
  const result = parseFrames(':heartbeat\r\n\r\nevent: CHUNK_DELTA\r\ndata: {"text":"好"}\r\n\r\nevent: SSE_')
  assert.equal(result.frames[0].event, 'CHUNK_DELTA')
  assert.equal(result.rest, 'event: SSE_')
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'think' }, state)
  assert.deepEqual(collectText({ block_type: 10000, block_id: 'child', parent_id: 'think', content: { text_block: { text: '公开思考摘要' } } }, state), { text: '', reasoning: '公开思考摘要' })
  assert.deepEqual(collectText({ id: 'child', text: '补充' }, state), { text: '', reasoning: '补充' })
  assert.deepEqual(collectText({ block_type: 10000, block_id: 'answer', content: { text_block: { text: '答案' } } }, state), { text: '答案', reasoning: '' })
})

test('late thinking finish titles never hijack id-less answer deltas', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'thinking', is_finish: false }, state)
  assert.equal(collectText({ text: '公开摘要' }, state).reasoning, '公开摘要')
  collectText({ block_type: 10000, block_id: 'answer', content: { text_block: { text: '' } } }, state)
  collectText({ block_type: 10040, block_id: 'thinking', is_finish: true, content: { thinking_block: { finish_title: '核对完成' } } }, state)
  assert.equal(collectText({ text: '最终答案' }, state).text, '最终答案')
})

test('finishing an active thinking block releases anonymous deltas while retaining explicit reasoning IDs', () => {
  const state = blockState()
  const thinking = { block_type: 10040, block_id: 'thinking' }
  collectText(thinking, state)
  assert.equal(collectText({ id: '', text: '公开摘要' }, state).reasoning, '公开摘要')
  collectText({ ...thinking, is_finish: true }, state)
  assert.equal(collectText({ id: 'thinking', text: '补充摘要' }, state).reasoning, '补充摘要')
  assert.deepEqual(collectText({ text: '最终答案' }, state), { text: '最终答案', reasoning: '' })
})

test('a late finish of another thinking block leaves the current one active', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'a' }, state)
  collectText({ block_type: 10040, block_id: 'b' }, state)
  collectText({ block_type: 10040, block_id: 'a', is_finish: true }, state)
  assert.equal(collectText({ text: '继续思考' }, state).reasoning, '继续思考')
  collectText({ block_type: 10040, block_id: 'b', is_finish: true }, state)
  assert.equal(collectText({ text: '答案' }, state).text, '答案')
})

test('a new reasoning block can start after the previous one closed', () => {
  const state = blockState()
  for (const id of ['a', 'b']) {
    const block = { block_type: 10040, block_id: id }
    collectText(block, state)
    assert.equal(collectText({ text: '摘要' }, state).reasoning, '摘要')
    collectText({ ...block, is_finish: true }, state)
  }
})

test('nested reasoning in a finished parent and late child patches never reopen the anonymous reasoning channel', () => {
  const state = blockState()
  const parent = { block_type: 10040, block_id: 'parent' }
  const child = { block_type: 10000, block_id: 'child', parent_id: 'parent', content: { text_block: { text: '摘要' } } }
  collectText(parent, state)
  assert.equal(collectText({ ...parent, is_finish: true, content: { content_block: [child] } }, state).reasoning, '摘要')
  assert.equal(collectText({ text: '答' }, state).text, '答')
  assert.equal(collectText({ ...child, block_id: 'grandchild', parent_id: 'child' }, state).reasoning, '摘要')
  assert.equal(collectText({ text: '案' }, state).text, '案')
})

test.each([
  { id: 'answer', text: '答' },
  { block_type: 10000, block_id: 'answer', content: { text_block: { text: '答' } } },
])('late patches of a superseded thinking block cannot divert anonymous answer deltas after %j', answer => {
  const state = blockState()
  const parent = { block_type: 10040, block_id: 'parent', is_finish: false }
  const child = { block_type: 10000, block_id: 'child', parent_id: 'parent', content: { text_block: { text: '摘要' } } }
  collectText([parent, child], state)
  collectText(answer, state)
  assert.deepEqual(collectText({ text: '案' }, state), { text: '案', reasoning: '' })
  for (const patch of [child, { ...parent, content: child.content }, { ...child, block_id: 'nested', parent_id: 'child' }]) {
    assert.deepEqual(collectText(patch, state), { text: '', reasoning: '摘要' })
    assert.deepEqual(collectText({ text: '案' }, state), { text: '案', reasoning: '' })
  }
  collectText({ ...parent, block_id: 'next' }, state)
  assert.equal(collectText({ text: '下一步' }, state).reasoning, '下一步')
})

test('a late child cannot replace the current thinking root before it ends', () => {
  const state = blockState()
  const parent = { block_type: 10040, block_id: 'first' }
  const next = { ...parent, block_id: 'second' }
  const late = { block_type: 10000, block_id: 'child', parent_id: 'first', content: { text_block: { text: '补充' } } }
  collectText([parent, next, late, { ...next, is_finish: true }], state)
  assert.equal(collectText({ text: '答案' }, state).text, '答案')
})

test('an explicit answer block supersedes its previous reasoning channel for later ID-only deltas', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'shared' }, state)
  collectText({ block_type: 10000, block_id: 'shared', content: { text_block: { text: '正文' } } }, state)
  assert.deepEqual(collectText({ id: 'shared', text: '补充' }, state), { text: '补充', reasoning: '' })
})

test.each([['哈', '哈哈'], ['1', '10'], ['哈', '哈']])('ordinary text and summary deltas append %s + %s verbatim', (first, second) => {
  for (const field of ['text', 'summary'] as const) {
    const state = blockState()
    const update = (value: string) => collectText({ block_type: field === 'summary' ? 10040 : 10000, block_id: 'same-block', content: { text_block: { [field]: value } } }, state)
    const output = [update(first), update(second)]
    assert.equal(output.map(part => part[field === 'summary' ? 'reasoning' : 'text']).join(''), first + second)
  }
  const state = blockState()
  assert.equal(collectText({ id: 'answer', text: first }, state).text, first)
  assert.equal(collectText({ id: 'answer', text: second }, state).text, second)
})

test.each([false, true])('summary deltas append while identical thinking titles deduplicate (late title: %s)', late => {
  const state = blockState()
  const title = { thinking_block: { finish_title: '核对完成' } }
  const summary = { block_type: 10040, block_id: 'thinking', content: { text_block: { summary: '核对完成' }, ...(!late ? title : {}) } }
  assert.equal(collectText(summary, state).reasoning, '核对完成')
  if (late) assert.equal(collectText({ block_type: 10040, block_id: 'thinking', is_finish: true, content: title }, state).reasoning, '')
  assert.equal(collectText(summary, state).reasoning, '核对完成', 'title metadata must not suppress an ordinary summary delta')
})

test('real SSE title echoed as first and finish summary is displayed once without treating later deltas as snapshots', () => {
  const frames = JSON.parse(readFileSync(new URL('./fixtures/thinking-title-echo-issue9.json', import.meta.url), 'utf8')) as unknown[]
  const state = blockState()
  const output = frames.map(frame => collectText(frame, state).reasoning).join('')
  assert.equal(output, '明确回复要求\n\n', 'title plus two identical summaries must render once')
  assert.equal(collectText({ block_type: 10040, block_id: 'thinking', content: { text_block: { summary: '明确回复要求，继续核对' } } }, state).reasoning, '明确回复要求，继续核对', 'only the exact title echo is suppressed')
})

test('ordinary repeated summary deltas after a different thinking title are still preserved', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'thinking', content: { thinking_block: { finish_title: '核对完成' } } }, state)
  const summary = { block_type: 10040, block_id: 'thinking', content: { text_block: { summary: '普通摘要' } } }
  assert.equal(collectText(summary, state).reasoning, '普通摘要')
  assert.equal(collectText(summary, state).reasoning, '普通摘要', 'repeated non-title summary remains an ordinary delta')
})

test('thinking title on the parent block also suppresses a child summary echo', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'thinking', content: { thinking_block: { finish_title: '明确回复要求' } } }, state)
  const child = { block_type: 10000, block_id: 'child', parent_id: 'thinking', content: { text_block: { summary: '明确回复要求' } } }
  assert.equal(collectText(child, state).reasoning, '', 'child summary must use the parent thinking title')
})

test('title echoes use a consistent trimmed identity across nested thinking blocks', () => {
  const state = blockState()
  const parent = { block_type: 10040, block_id: 'thinking', content: { thinking_block: { finish_title: '核对完成' } } }
  const child = { block_type: 10000, block_id: 'child', parent_id: 'thinking' }
  const summary = { text_block: { summary: ' 核对完成 ' } }
  assert.equal(collectText([parent, child], state).reasoning, '核对完成\n\n')
  assert.equal(collectText({ ...child, block_id: 'nested', parent_id: 'child', content: summary }, state).reasoning, '')
  assert.equal(collectText({ ...parent, content: { thinking_block: { finish_title: ' 核对完成 ' } } }, state).reasoning, '')
  assert.equal(collectText({ ...parent, content: { ...parent.content, ...summary } }, blockState()).reasoning, ' 核对完成 ')
})

test('a finish summary still echoing the title is suppressed after a different first summary', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'thinking', content: { thinking_block: { finish_title: '核对完成' } } }, state)
  assert.equal(collectText({ block_type: 10040, block_id: 'thinking', content: { text_block: { summary: '普通摘要' } } }, state).reasoning, '普通摘要')
  assert.equal(collectText({ block_type: 10040, block_id: 'thinking', is_finish: true, content: { text_block: { summary: '核对完成' } } }, state).reasoning, '')
})

// These synthetic tests define the local caller contract, not upstream semantics.
test('explicit cumulative summary snapshots emit the first value and only new suffixes', () => {
  const state = blockState()
  const summary = (text: string) => collectText({ block_type: 10040, block_id: 'sum', content: { text_block: { summary: text } } }, state, 'snapshot').reasoning
  assert.equal(summary('第一步'), '第一步')
  assert.equal(summary('第一步'), '')
  assert.equal(summary('第一步；第二步'), '；第二步')
  assert.equal(summary('第一步；第二步'), '')
})

test.each(['text', 'summary'] as const)('first replay suppresses earlier %s deltas only when explicitly identified as a snapshot', field => {
  const state = blockState()
  const node = (value: string) => ({ block_type: field === 'summary' ? 10040 : 10000, block_id: 'answer', content: { text_block: { [field]: value } } })
  const channel = field === 'summary' ? 'reasoning' : 'text'
  assert.equal(collectText(node('哈'), state)[channel], '哈')
  assert.equal(collectText(node('哈哈'), state)[channel], '哈哈')
  assert.equal(collectText(node('哈哈哈'), state, 'snapshot')[channel], '')
  assert.equal(collectText(node('哈哈哈哈'), state, 'snapshot')[channel], '哈')
  assert.equal(collectText(node('哈'), state)[channel], '哈')
  assert.equal(collectText(node('哈哈哈哈哈'), state, 'snapshot')[channel], '')
})

test('explicit snapshots share identified text history across block and id shapes, including nested blocks', () => {
  const state = blockState()
  const block = (text: string) => ({ block_type: 10000, block_id: 'answer', content: { text_block: { text } } })
  assert.equal(collectText({ content_block: [block('哈')] }, state, 'snapshot').text, '哈')
  assert.equal(collectText({ id: 'answer', text: '哈' }, state, 'snapshot').text, '')
  assert.equal(collectText({ data: { content_block: [block('哈哈')] } }, state, 'snapshot').text, '哈')
  assert.equal(collectText({ id: 'answer', text: '哈哈' }, state, 'snapshot').text, '')
  assert.equal(collectText(block('哈哈'), blockState(), 'snapshot').text, '哈哈', 'a new stream has no replay baseline')
})

test('snapshot history is isolated by block, output channel and source field', () => {
  const state = blockState()
  const summary = (id: string) => ({ block_type: 10040, block_id: id, content: { text_block: { summary: 'same' } } })
  assert.equal(collectText(summary('a'), state, 'snapshot').reasoning, 'same')
  assert.equal(collectText(summary('b'), state, 'snapshot').reasoning, 'same')
  assert.equal(collectText(summary('a'), state, 'snapshot').reasoning, '')
  const thinkingText = { block_type: 10040, block_id: 'a', content: { text_block: { text: 'same' } } }
  assert.equal(collectText(thinkingText, state, 'snapshot').reasoning, 'same', 'summary does not identify text coverage')
  assert.equal(collectText(thinkingText, state, 'snapshot').reasoning, '')
  const answer = { block_type: 10000, block_id: 'a', content: { text_block: { text: 'same' } } }
  assert.equal(collectText(answer, state, 'snapshot').text, 'same', 'reasoning does not identify answer coverage')
  assert.equal(collectText(answer, state, 'snapshot').text, '')
})

test('snapshots without stable block identity append, even with the same parent or contents', () => {
  const state = blockState()
  collectText({ block_type: 10040, block_id: 'parent' }, state)
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.equal(collectText({ text: 'same' }, state, 'snapshot').reasoning, 'same')
    assert.equal(collectText({ block_type: 10000, content: { text_block: { text: 'same' } } }, state, 'snapshot').text, 'same')
    assert.equal(collectText({ block_type: 10000, parent_id: 'parent', content: { text_block: { summary: 'same' } } }, state, 'snapshot').reasoning, 'same')
  }
})

test('shortened or revised snapshots emit whole values and establish a new baseline', () => {
  const state = blockState()
  const snapshot = (text: string) => collectText({ id: 'answer', text }, state, 'snapshot').text
  assert.equal(snapshot('答案'), '答案')
  assert.equal(snapshot('答'), '答')
  assert.equal(snapshot('答'), '')
  assert.equal(snapshot('答复'), '复')
  assert.equal(snapshot('修订'), '修订')
  assert.equal(snapshot('修订'), '')
  assert.equal(snapshot(''), '')
  assert.equal(snapshot('修订'), '修订')
})

test.each(['text', 'summary'] as const)('empty %s block snapshots reset their own baseline', field => {
  const state = blockState()
  const snapshot = (value: string) => collectText({ block_type: field === 'summary' ? 10040 : 10000, block_id: 'answer', content: { text_block: { [field]: value } } }, state, 'snapshot')[field === 'summary' ? 'reasoning' : 'text']
  assert.equal(snapshot('哈'), '哈')
  assert.equal(snapshot('哈'), '')
  assert.equal(snapshot(''), '')
  assert.equal(snapshot('哈'), '哈')
})

test.each([
  ['text', 10000, 'text'],
  ['text', 10040, 'reasoning'],
  ['summary', 10040, 'reasoning'],
] as const)('explicitly empty text/summary pairs reset the %s baseline in block type %s', (field, type, channel) => {
  const state = blockState()
  const snapshot = (value: string) => collectText({ block_type: type, block_id: 'answer', content: { text_block: { text: '', summary: '', [field]: value } } }, state, 'snapshot')[channel]
  assert.equal(snapshot('哈'), '哈')
  assert.equal(snapshot('哈'), '')
  assert.equal(snapshot(''), '')
  assert.equal(snapshot('哈'), '哈')
})
