import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { nativeImageTool, NATIVE_IMAGE_TOOL } from '../src/doubao/image-routing.js'
import { parseToolCalls, validateDeclaredToolCalls } from '../src/doubao/tools.js'

const parse = (parameters: Record<string, unknown>, args: Record<string, unknown>) => parseToolCalls(
  '```doubao-tool\n' + JSON.stringify({ name: 'tool', arguments: args }) + '\n```',
  [{ type: 'function', function: { name: 'tool', parameters } }],
)

const openTool = [{ type: 'function', function: { name: 'tool', parameters: { type: 'object' } } }]
const fence = (body: string) => '```doubao-tool\n' + body + '\n```'

test.each(['null', '{"size":1e400}', '{"rows":[{"size":-1e400}]}'])('tool argument %s cannot be silently rewritten', raw => {
  const text = parseToolCalls(fence('{"name":"tool","arguments":' + raw + '}'), openTool)
  assert.deepEqual(text.calls, [])
  assert.equal(text.rejectedCalls, true)
  const native = validateDeclaredToolCalls([{ id: 'a', name: 'tool', arguments: raw }], openTool)
  assert.deepEqual(native.calls, [])
  assert.equal(native.rejected, true)
})

test('text calls accept JSON object strings and preserve nullable fields while native calls require object arguments', () => {
  const parseArgs = (args: string) => parseToolCalls(fence(JSON.stringify({ name: 'tool', arguments: args })), openTool)
  assert.equal(parseArgs('{"n":1e400}').rejectedCalls, true)
  const raw = '{"value":null,"size":0}'
  assert.equal(parseArgs(raw).calls[0].arguments, raw)
  assert.equal(validateDeclaredToolCalls([{ id: 'a', name: 'tool', arguments: raw }], openTool).calls[0].arguments, raw)
  assert.equal(validateDeclaredToolCalls([{ id: 'a', name: 'tool', arguments: JSON.stringify(raw) }], openTool).rejected, true)
  assert.equal(parseToolCalls(fence('{"name":"tool"}'), openTool).calls[0].arguments, '{}')
})

test('text argument aliases and batches are not native call shapes', () => {
  for (const item of [null, { id: 'a', tool: 'tool', arguments: '{}' }, { id: 'a', name: 'tool', params: '{}' },
    JSON.stringify({ name: 'tool', arguments: {} }), [{ name: 'tool', arguments: '{}' }]]) {
    const result = validateDeclaredToolCalls([item] as unknown as Parameters<typeof validateDeclaredToolCalls>[0], openTool)
    assert.deepEqual(result.calls, [])
    assert.deepEqual(result.rejectedReasons, ['malformed-call'])
  }
})

test('duplicate calls ignore object key order while retaining the first representation and array order', () => {
  const calls = [
    { id: 'a', name: 'tool', arguments: '{"data":{"b":2,"a":1},"rows":[1,2]}' },
    { id: 'b', name: 'tool', arguments: '{"rows":[1,2],"data":{"a":1,"b":2}}' },
    { id: 'c', name: 'tool', arguments: '{"rows":[2,1],"data":{"a":1,"b":2}}' },
  ]
  const expected = [calls[0], calls[2]]
  assert.deepEqual(validateDeclaredToolCalls(calls, openTool).calls, expected)
  assert.deepEqual(parseToolCalls(fence(JSON.stringify(calls)), openTool, i => calls[i].id).calls, expected)
})

test.each(['null', '[]', '"bad json"', '{"size":1e400}'])('invalid arguments %s preserve declared names and distinguish unknown tools', raw => {
  for (const { name, expected, reason } of [
    { name: NATIVE_IMAGE_TOOL, expected: [NATIVE_IMAGE_TOOL], reason: undefined },
    { name: 'other', expected: [], reason: 'unknown-tool' },
  ]) {
    const declared = [nativeImageTool()]
    const body = '{"name":' + JSON.stringify(name) + ',"arguments":' + raw + '}'
    for (const source of [body, '{"function":' + body + '}']) {
      const result = parseToolCalls(fence(source), declared)
      assert.deepEqual(result.calls, [])
      assert.deepEqual(result.rejectedToolNames, expected)
      if (reason) assert.deepEqual(result.rejectedReasons, [reason])
    }
    const native = validateDeclaredToolCalls([{ id: 'a', name, arguments: raw }], declared)
    assert.deepEqual(native.calls, [])
    assert.deepEqual(native.rejectedToolNames, expected)
    if (reason) assert.deepEqual(native.rejectedReasons, [reason])
  }
})

test('an unclosed fence never emits calls, but complete JSON still identifies the intended tools', () => {
  const raw = JSON.stringify([{ name: NATIVE_IMAGE_TOOL, arguments: { prompt: '天空' } }, { name: 'other', arguments: [] }])
  const result = parseToolCalls('```doubao-tool\n' + raw, [nativeImageTool()])
  assert.deepEqual(result.calls, [])
  assert.deepEqual(result.rejectedToolNames, [NATIVE_IMAGE_TOOL])
  assert.deepEqual(result.rejectedReasons, ['unclosed-fence', 'unknown-tool'])
})

test('both channels preserve repeated native image calls for the image router to reject', () => {
  const calls = ['a', 'b'].map(id => ({ id, name: NATIVE_IMAGE_TOOL, arguments: '{"prompt":"天空"}' }))
  const declared = [nativeImageTool()]
  assert.deepEqual(validateDeclaredToolCalls(calls, declared).calls, calls)
  assert.deepEqual(parseToolCalls(fence(JSON.stringify(calls)), declared, i => calls[i].id).calls, calls)
})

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

test('local tool references enforce definitions, sibling constraints and property names', () => {
  const schema = {
    $defs: { count: { type: 'number', multipleOf: 2 } },
    propertyNames: { pattern: '^count$' },
    additionalProperties: { $ref: '#/$defs/count', minimum: 2 },
  }
  assert.equal(parse(schema, { count: 4 }).calls.length, 1)
  for (const args of [{ count: 0 }, { count: 3 }, { count: '4' }, { other: 4 }]) {
    assert.equal(parse(schema, args).rejectedCalls, true)
  }
  for (const multipleOf of [0, -1, 0.5, '1']) {
    assert.equal(parse({ properties: { count: { multipleOf } } }, { count: 4 }).rejectedCalls, true)
  }
})

test('nested schema IDs are compatible with definitions when no references need resolving', () => {
  const schema = {
    type: 'object', properties: { count: { type: 'integer' } },
    $defs: { unused: { $id: 'urn:example:unused', type: 'integer' } },
  }
  assert.equal(parse(schema, { count: 1 }).calls.length, 1)
  assert.equal(parse(schema, { count: '1' }).rejectedCalls, true)
})

test('references inside a nested schema resource cannot resolve against root definitions', () => {
  const nested = { properties: { count: { $ref: '#/$defs/count' } }, $id: 'urn:example:nested' }
  const schema = { $defs: { count: { type: 'integer' } }, anyOf: [true, nested] }
  assert.equal(parse(schema, { count: 1 }).rejectedCalls, true)
  const siblings = {
    $defs: schema.$defs,
    properties: { label: { $id: 'urn:example:label', type: 'string' }, count: { $ref: '#/$defs/count' } },
  }
  assert.equal(parse(siblings, { label: 'a', count: 1 }).calls.length, 1)
  assert.equal(parse(siblings, { label: 'a', count: '1' }).rejectedCalls, true)
})

test('unsupported references and unbounded recursion cannot be masked by composition', () => {
  for (const $ref of ['#/$defs/missing', '#/$defs/toString', '#/$defs/x/y', 'https://example.invalid/schema']) {
    assert.equal(parse({ $defs: {}, anyOf: [true, { $ref }] }, {}).rejectedCalls, true)
  }
  const ref = { $ref: '#/$defs/self' }
  const $defs = { self: ref }
  assert.equal(parse({ $defs, not: ref }, {}).rejectedCalls, true)
  assert.equal(parse({ $defs, anyOf: [ref, true] }, {}).rejectedCalls, true)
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
