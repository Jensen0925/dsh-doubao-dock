import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { parseToolCalls } from '../src/doubao/tools.js'

const parse = (parameters: Record<string, unknown>, args: Record<string, unknown>) => parseToolCalls(
  '```doubao-tool\n' + JSON.stringify({ name: 'tool', arguments: args }) + '\n```',
  [{ type: 'function', function: { name: 'tool', parameters } }],
)

test('tool schemas enforce boolean subschemas for properties, arrays and composition', () => {
  for (const [schema, args] of [
    [{ properties: { forbidden: false } }, { forbidden: 'x' }],
    [{ properties: { values: { type: 'array', items: false } } }, { values: [1] }],
    [{ allOf: [true, false] }, {}],
    [{ anyOf: [false, false] }, {}],
    [{ oneOf: [true, true] }, {}],
    [{ properties: { value: null } }, { value: 1 }],
  ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
    const result = parse(schema, args)
    assert.equal(result.calls.length, 0, JSON.stringify(schema))
    assert.equal(result.rejectedCalls, true)
  }
  for (const schema of [{ properties: { value: true } }, { allOf: [true] }, { anyOf: [false, true] }, { oneOf: [false, true] }]) {
    assert.equal(parse(schema, { value: 1 }).calls.length, 1)
  }
})

test('tool schema string lengths count Unicode code points', () => {
  const schema = { properties: { value: { type: 'string', minLength: 1, maxLength: 1 } } }
  assert.equal(parse(schema, { value: '😀' }).calls.length, 1)
  assert.equal(parse(schema, { value: '😀界' }).calls.length, 0)
  assert.equal(parse(schema, { value: '' }).calls.length, 0)
})

test('tool schema patterns preserve normal matching and reject invalid expressions', () => {
  const schema = { properties: { value: { type: 'string', pattern: '^safe/(?=.+)([a-z]+)-\\1$' } } }
  assert.equal(parse(schema, { value: 'safe/file-file' }).calls.length, 1)
  assert.equal(parse(schema, { value: 'safe/file-other' }).rejectedCalls, true)
  assert.equal(parse(schema, { value: '../file-file' }).rejectedCalls, true)
  assert.equal(parse({ properties: { value: { pattern: '[' } } }, { value: 'x' }).rejectedCalls, true)
})

test('pathological schema patterns cannot hang validation or bypass composition', () => {
  // Keep an external deadline so a future regression cannot hang the test runner.
  const source = [
    `import assert from 'node:assert/strict'`,
    `import { parseToolCalls, validateDeclaredToolCalls } from ${JSON.stringify(new URL('../src/doubao/tools.ts', import.meta.url).href)}`,
    `const pattern = '^([a-zA-Z0-9]+)*$'`,
    `const bad = 'a'.repeat(30) + '!'`,
    `const fence = args => '\x60\x60\x60doubao-tool\\n' + JSON.stringify({name:'tool',arguments:args}) + '\\n\x60\x60\x60'`,
    `const tool = schema => [{type:'function',function:{name:'tool',parameters:{properties:{value:schema}}}}]`,
    `for (const [schema,value] of [`,
    `  [{pattern}, bad],`,
    `  [{not:{pattern}}, bad],`,
    `  [{anyOf:[{pattern},true]}, bad],`,
    `  [{oneOf:[{pattern},true]}, bad],`,
    `  [{contains:{anyOf:[{pattern},true]}}, [bad]],`,
    `]) {`,
    `  const result = parseToolCalls(fence({value}), tool(schema))`,
    `  assert.equal(result.rejectedCalls, true)`,
    `  assert.deepEqual(result.rejectedReasons, ['schema-mismatch'])`,
    `}`,
    // Separate fences and native calls must share a budget; 128 individual
    // timeouts would exceed the child's deadline without that shared limit.
    `const batch = Array.from({length:128}, () => fence({value:bad})).join('\\n')`,
    `assert.equal(parseToolCalls(batch, tool({pattern})).rejectedCalls, true)`,
    `const native = Array.from({length:128}, (_,i) => ({id:String(i),name:'tool',arguments:JSON.stringify({value:bad})}))`,
    `const result = validateDeclaredToolCalls(native, tool({pattern}))`,
    `assert.equal(result.rejected, true)`,
    `assert.deepEqual(result.calls, [])`,
    `assert.equal(parseToolCalls(fence({value:'valid'}), tool({pattern})).calls.length, 1)`,
  ].join('\n')
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 2000,
  })
  assert.equal(result.error, undefined, result.error?.message)
  assert.equal(result.status, 0, result.stderr)
})
