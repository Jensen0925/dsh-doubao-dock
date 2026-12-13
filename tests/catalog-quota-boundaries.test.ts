import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseModels, parseQuota, storableModel } from '../src/doubao/protocol.js'
import { validateModels } from '../src/validation.js'

const work = { model_item_key: 'work', name: '工作模型', default_mode: '3' }
const catalog = (...items: unknown[]) => parseModels({ data: { entry_list: [
  { active_switch_conf: { menu_conf: { item_list: items } } },
] } })

test('bad model rows cannot block valid entries or reserve their keys before validation', () => {
  const rows = catalog(
    { ...work, name: '  ' }, { ...work, name: 'a'.repeat(101) }, { ...work, name: '坏\n名称' },
    { ...work, model_item_key: '_bad' }, { ...work, model_item_key: '-bad' },
    { ...work, model_item_key: 'array', default_mode: [3] },
    { ...work, model_item_key: 'object', default_mode: { toString: null } },
    { ...work, name: '  正常名称  ' }, { ...work, model_item_key: 'other' },
  )
  assert.deepEqual(validateModels(rows), rows)
  assert.deepEqual(rows.map(row => [row.id, row.name]), [['work', '正常名称'], ['other', '工作模型']])
})

test('invalid effort options do not discard usable options, other models, or claim unsupported reasoning', () => {
  const invalid = [null, { level: 2.2, name: '浮点' }, { level: 101, name: '越界' }, { level: 1, name: '   ' },
    { level: 0, name: 'a'.repeat(41) }, { level: 0, name: '控\u0000制' }]
  const rows = catalog(
    { ...work, reasoning_effort_config: { option_list: [...invalid, { level: 0, name: ' 低 ' }, { level: '100', name: '高' }, { level: 0, name: '重复' }] } },
    { ...work, model_item_key: 'no-effort', reasoning_effort_config: { option_list: invalid } },
  ).map(row => storableModel(row))
  assert.deepEqual(validateModels(rows), rows)
  assert.deepEqual(rows[0].reasoningLevels, [{ id: '0', name: '低', level: 0 }, { id: '100', name: '高', level: 100 }])
  assert.equal(rows[1].reasoning, false)
  assert.equal(rows[1].thinking, 'disabled')
  assert.equal(rows[1].reasoningLevels, undefined)
})

test('storage preserves menu order, the prior selection and the last valid default without truncating discovery', () => {
  const option_list = Array.from({ length: 2048 }, (_, level) => ({ level, name: '档位 ' + level }))
  const [row] = catalog({ ...work, reasoning_effort_config: { option_list } })
  for (const preferred of ['0', '18', '19', '20', '54', '100', '101', undefined]) {
    const stored = storableModel(row, preferred)
    assert.deepEqual(validateModels([stored]), [stored])
    const ids = stored.reasoningLevels?.map(item => item.level)
    assert.equal(ids?.length, 20)
    assert.equal(ids?.at(-1), 100)
    assert.deepEqual(ids, ids?.slice().sort((a, b) => a - b))
    if (preferred !== undefined && Number(preferred) <= 100) assert.ok(ids?.includes(Number(preferred)))
    else assert.equal(ids?.[18], 18)
  }
  assert.equal(row.reasoningLevels?.length, option_list.length)
})

test('badge assembly drops invalid or overflowing tags whole and retains later tags that fit', () => {
  const first = 'a'.repeat(93)
  const tag_list = ['b'.repeat(101), '无\n效', first, first, '拼接后超出上限', '0.5x'].map(text => ({ text }))
  const rows = catalog({ ...work, tag_list })
  assert.deepEqual(validateModels(rows), rows)
  assert.equal(rows[0].badge, first + ' · 0.5x')
})

test('a malformed v2 list can fall back to legacy but an explicit empty v2 menu remains authoritative', () => {
  const menu = (item_list: unknown) => parseModels({ data: { entry_list: [{ active_switch_conf: {
    menu_conf_v2: { model_list: { item_list } }, menu_conf: { item_list: [work] },
  } }] } })
  assert.deepEqual(menu({}), catalog(work))
  assert.deepEqual(menu([]), [])
})

const quota = (...limits: unknown[]) => parseQuota({ data: {
  current_subscription: { display: { short_name: '  ', product_name: '  套餐  ' } },
  incentive_quota_section: { window_limit_groups: [{ feature_group_name: '  ', window_limits: limits }] },
} })
const incentive = (total_amount: unknown) => ({ window_type: 3, total_amount, used_amount: 0, end_time: Date.now() + 60_000 })

test('quota retains valid windows and percentage fallbacks when an amount cannot be represented reliably', () => {
  const parsed = quota(incentive(Number.MAX_VALUE), incentive(Number.MAX_VALUE), incentive('9,007,199,254,740,993'),
    { ...incentive(100), used_amount: 1e300, used_percent: 25 }, incentive('12.5'))
  assert.equal(parsed.available, 12.5)
  assert.equal(parsed.expiringSoon, 12.5)
  assert.deepEqual(parsed.windows.map(item => item.remaining), [undefined, undefined, undefined, 75, 12.5])
  assert.equal(parsed.windows[0].name, '活动赠送额度')
  assert.equal(parsed.planName, '套餐')
})

test('an unrepresentable aggregate stays unknown while the individual windows remain available', () => {
  const max = Number.MAX_SAFE_INTEGER
  const exact = quota(incentive(max - 1), incentive(1))
  assert.equal(exact.available, max)
  assert.equal(exact.expiringSoon, max)
  const overflow = quota(incentive(max), incentive(2), incentive(1))
  assert.equal(Object.hasOwn(overflow, 'available'), false)
  assert.equal(Object.hasOwn(overflow, 'expiringSoon'), false)
  assert.deepEqual(overflow.windows.map(row => row.remaining), [max, 2, 1])
})
