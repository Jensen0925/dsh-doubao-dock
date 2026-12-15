import assert from 'node:assert/strict'
import { test } from 'vitest'
import { buildToolContract, parseToolCalls, validateDeclaredToolCalls } from '../src/doubao/tools.js'

// Reduced z.toJSONSchema(Request) from @deepseek-ai/dsh-cua/protocol 0.3.0-rc.2.
const handle = { type: 'string', minLength: 1 }
const value = { $ref: '#/$defs/__schema0' }
function operation(method: string, properties: Record<string, unknown>, required: string[]) {
  const params = { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false }
  return {
    type: 'object', properties: { method: { type: 'string', const: method }, params },
    required: ['method', 'params'], additionalProperties: false,
  }
}
const parameters = {
  $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object',
  oneOf: [
    operation('getCapabilities', {}, []),
    operation('getState', { appHandle: handle, maxDepth: { type: 'number', minimum: 1, multipleOf: 1 } }, ['appHandle']),
    operation('setValue', { appHandle: handle, snapshotId: handle, elementId: handle, value }, ['appHandle', 'snapshotId', 'elementId', 'value']),
  ],
  $defs: { __schema0: { anyOf: [
    { type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' },
    { type: 'array', items: value },
    { type: 'object', propertyNames: { type: 'string' }, additionalProperties: value },
  ] } },
}
const tools = [{ type: 'function', function: { name: 'cua', parameters } }]

test('Harness cua exposes the oneOf call signature without embedding schema definitions', () => {
  const contract = buildToolContract(tools)
  assert.match(contract, /\bmethod\b/)
  assert.match(contract, /params: object/)
  assert.match(contract, /getCapabilities/)
  assert.doesNotMatch(contract, /\$defs|__schema0/)
})

test('method signatures preserve array parameters and distinguish mixed parameter types', () => {
  const sum = {
    type: 'object', required: ['method', 'params'],
    properties: { method: { const: 'sum' }, params: { type: 'array', items: { type: 'integer' } } },
  }
  const contract = (oneOf: unknown[]) => buildToolContract([{ type: 'function', function: { name: 'math', parameters: { oneOf } } }])
  assert.match(contract([sum]), /params: array<integer>.*sum/)
  const mixed = contract([operation('reset', {}, []), sum])
  assert.match(mixed, /reset.*params: object/)
  assert.match(mixed, /sum.*params: array<integer>/)
})

test.each([
  { method: 'getCapabilities', params: {}, valid: true },
  { method: 'getState', params: { appHandle: 'app', maxDepth: 2 }, valid: true },
  { method: 'setValue', params: { appHandle: 'app', snapshotId: 's', elementId: 'e', value: { rows: [null, true, 1.5, { label: '示例' }] } }, valid: true },
  { method: 'getState', params: { appHandle: 'app', maxDepth: 1.5 }, valid: false },
  { method: 'getState', params: {}, valid: false },
  { method: 'getCapabilities', params: { appHandle: 'app' }, valid: false },
  { method: 'unknown', params: {}, valid: false },
])('Harness cua validates $method $params in both tool channels', ({ method, params, valid }) => {
  const args = { method, params }
  const call = { id: 'test', name: 'cua', arguments: JSON.stringify(args) }
  const fence = '```doubao-tool\n' + JSON.stringify({ name: call.name, arguments: args }) + '\n```'
  for (const result of [parseToolCalls(fence, tools, () => call.id), validateDeclaredToolCalls([call], tools)]) {
    assert.deepEqual(result.calls, valid ? [call] : [])
    assert.deepEqual(result.rejectedReasons ?? [], valid ? [] : ['schema-mismatch'])
  }
})
