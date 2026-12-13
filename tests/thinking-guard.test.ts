import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createThinkingLoopGuard, thinkingGuardEnabled } from '../src/doubao/thinking-guard.js'

test('sustained repeated reasoning triggers once and freezes its diagnostics', () => {
  const guard = createThinkingLoopGuard()
  const line = '同一句话反复出现，没有任何新的信息。\n'
  let hits = 0
  for (let index = 0; index < 400; index += 1) if (guard.observe(line)) hits += 1
  assert.equal(hits, 1)
  assert.equal(guard.detected, true)
  const diagnostics = guard.diagnostics
  assert.ok(diagnostics)
  assert.ok(diagnostics.observedChars >= 2000)
  assert.ok(diagnostics.lines >= 40)
  assert.ok(diagnostics.distinctCharRatio < 0.35)
  assert.ok(diagnostics.runChars >= 2000)
  assert.equal(guard.observe('之后正常的思考也不会使已触发的守卫再次触发。\n'), false)
  assert.deepEqual(guard.diagnostics, diagnostics)
})

test('long varied reasoning survives fragmented delivery and bounded tail rollover', () => {
  const guard = createThinkingLoopGuard()
  const text = Array.from({ length: 500 }, (_, index) => `第 ${index} 步：检查不同文件并记录验证结果 ${index * 7}。\n`).join('')
  for (let offset = 0; offset < text.length; offset += 17) assert.equal(guard.observe(text.slice(offset, offset + 17)), false)
  assert.equal(guard.detected, false)
  assert.equal(guard.diagnostics, undefined)
})

test('short repeats below the sustained floor remain visible despite enough lines', () => {
  const guard = createThinkingLoopGuard()
  for (let index = 0; index < 100; index += 1) assert.equal(guard.observe('嗯。\n'), false)
  assert.equal(guard.detected, false)
  assert.equal(guard.diagnostics, undefined)
})

test('a normal interval resets the sustained repetitive run', () => {
  const guard = createThinkingLoopGuard({ windowChars: 200, minLines: 3, minLoopChars: 500 })
  assert.equal(guard.observe('loop\n'.repeat(10)), false)
  assert.equal(guard.observe(Array.from({ length: 40 }, (_, index) => `recovery ${index}\n`).join('')), false)
  assert.equal(guard.observe('loop\n'.repeat(80)), false)
  assert.equal(guard.observe('loop\n'.repeat(20)), true)
  assert.equal(guard.diagnostics?.runChars, 500)
})

test('empty and whitespace-only reasoning cannot trigger the guard', () => {
  const guard = createThinkingLoopGuard()
  assert.equal(guard.observe(''), false)
  assert.equal(guard.observe(' \n\t\n'.repeat(2000)), false)
  assert.equal(guard.detected, false)
})

test('blank lines cannot turn a short repeated phrase into a sustained loop', () => {
  const repeat = '嗯。\n'.repeat(50)
  const padding = ' \t\n'.repeat(700)
  for (const deltas of [[repeat, padding], [repeat + padding], [repeat, ...padding]]) {
    const guard = createThinkingLoopGuard()
    for (const delta of deltas) assert.equal(guard.observe(delta), false)
  }
})

test('line-based guard recognizes bare CR and CRLF as well as LF', () => {
  for (const newline of ['\r', '\r\n', '\n']) {
    const guard = createThinkingLoopGuard()
    assert.equal(guard.observe(('一直反复出现的句子。' + newline).repeat(250)), true)
  }
})

test('explicit environment values disable only recognized falsy spellings', () => {
  for (const value of ['0', 'false', 'FALSE', 'no', 'off', ' Off ']) assert.equal(thinkingGuardEnabled(value), false, value)
  for (const value of ['', '1', 'true', 'yes', 'enabled']) assert.equal(thinkingGuardEnabled(value), true, value)
})

test('the default enable switch reads the environment and enables when unset', () => {
  const prior = process.env.DOUBAO_DOCK_THINKING_GUARD
  try {
    delete process.env.DOUBAO_DOCK_THINKING_GUARD
    assert.equal(thinkingGuardEnabled(), true)
    process.env.DOUBAO_DOCK_THINKING_GUARD = '0'
    assert.equal(thinkingGuardEnabled(), false)
    process.env.DOUBAO_DOCK_THINKING_GUARD = '1'
    assert.equal(thinkingGuardEnabled(), true)
  } finally {
    if (prior === undefined) delete process.env.DOUBAO_DOCK_THINKING_GUARD
    else process.env.DOUBAO_DOCK_THINKING_GUARD = prior
  }
})
