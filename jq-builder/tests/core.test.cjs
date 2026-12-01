const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');
const test = require('node:test');

const page = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const source = page.match(/<script id="jq-core">([\s\S]*?)<\/script>/)[1];
const context = { console, TextEncoder, TextDecoder };
vm.runInNewContext(source, context, { filename: 'jq-core.js' });
const { JQCore } = context;

function jq(text, filter) {
  const result = spawnSync('jq', ['-n', '-c', filter], { input: text, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function jqError(text, filter) {
  const result = spawnSync('jq', ['-n', '-c', filter], { input: text, encoding: 'utf8' });
  assert.notEqual(result.status, 0, 'expected jq to reject the generated filter/input');
  return result.stderr;
}

function runCompiled(text, compiled) {
  return jq(text, JQCore.effectiveFilter(compiled.filter, false));
}

function assertInputError(fn, line) {
  assert.throws(fn, (error) => error && error.code === 'INVALID_INPUT' && (!line || error.line === line));
}

test('parsePathText accepts jq-style and JSON array paths', () => {
  const cases = [
    ['.global', ['global']],
    ['global', ['global']],
    ['  .a.b  ', ['a', 'b']],
    ['a.b', ['a', 'b']],
    ['.members[0].name', ['members', 0, 'name']],
    ['members[0].name', ['members', 0, 'name']],
    ['.', []],
    ['', []],
    ['["members",0]', ['members', 0]],
    ['[0]', [0]],
    ['.["first.name"]', ['first.name']],
    ['."first.name"', ['first.name']],
    ['.["a\\"b"]', ['a"b']],
    ['.["a]b"]', ['a]b']],
    ['.a.b[0]["x"]', ['a', 'b', 0, 'x']],
    ['.a.[0]', ['a', 0]],
    ['.[""]', ['']],
    ['.["__proto__"]', ['__proto__']],
    ['.["0"]', ['0']]
  ];
  for (const [text, expected] of cases) {
    assert.deepEqual(JSON.parse(JSON.stringify(JQCore.parsePathText(text))), expected);
  }
  for (const text of [
    '.[]',
    '.a[-1]',
    '.a[1:2]',
    '.a.',
    '.a b',
    '[1.5]',
    '.["a',
    '.a[',
    '..a',
    '.a[9007199254740993]',
    '[9007199254740993]'
  ]) {
    assert.throws(
      () => JQCore.parsePathText(text),
      (error) => error && error.name === 'TypeError' && error.message.includes('.name[0]') && error.message.includes('["name", 0]')
    );
  }
  assert.throws(
    () => JQCore.parsePathText(5),
    (error) => error && error.name === 'TypeError' && error.message.includes('.name[0]') && error.message.includes('["name", 0]')
  );
  assert.throws(
    () => JQCore.parsePathText('.first-name'),
    (error) => error && error.name === 'TypeError'
      && error.message.includes('.name[0]')
      && error.message.includes('["name", 0]')
      && error.message.includes('use .["first-name"] for keys with special characters')
  );
});

test('formatPath round-trips literal keys and indices', () => {
  const paths = [
    [],
    ['global'],
    ['members', 0, 'name'],
    ['first.name'],
    [''],
    ['__proto__'],
    ['0'],
    [0],
    ['a b', 2, 'c']
  ];
  for (const path of paths) {
    assert.deepEqual(JSON.parse(JSON.stringify(JQCore.parsePathText(JQCore.formatPath(path)))), path);
  }
  assert.equal(JQCore.formatPath(['members', 0, 'name']), '.members[0].name');
  assert.equal(JQCore.formatPath(['first.name']), '.["first.name"]');
  assert.equal(JQCore.formatPath([0]), '.[0]');
  assert.equal(JQCore.formatPath(['a b', 2, 'c']), '.["a b"][2].c');
  assert.equal(JQCore.formatPath([]), '.');
});

test('reference scenario compiles to readable jq and returns names of global records', () => {
  const builder = {
    source: { kind: 'items', path: [] },
    condition: { kind: 'group', op: 'and', children: [
      { kind: 'leaf', path: ['global'], op: 'eq', value: true }
    ] },
    steps: [],
    projection: [{ name: 'name', path: ['name'] }]
  };
  const compiled = JQCore.compileBuilder(builder);
  assert.doesNotMatch(compiled.filter, /__jqb_/);
  assert.equal(compiled.filter, '(arrays | .[])\n| select((if type == "object" then .global else null end) == true)\n| {name: (if type == "object" then .name else null end)}');
  assert.deepEqual(runCompiled(JSON.stringify([
    { name: 'a', global: true },
    { name: 'b', global: true },
    { name: 'c', global: 'true' },
    { name: 'd' }
  ]), compiled), [{ name: 'a' }, { name: 'b' }]);
});

test('diagnostics count stages and conditions with real jq', () => {
  const builder = {
    source: { kind: 'items', path: [] },
    condition: { kind: 'group', op: 'and', children: [
      { kind: 'leaf', path: ['global'], op: 'eq', value: true }
    ] },
    steps: [],
    projection: [{ name: 'name', path: ['name'] }]
  };
  const fixture = JSON.stringify([
    { name: 'a', global: true },
    { name: 'b', global: true },
    { name: 'c', global: 'true' },
    { name: 'd' },
    { name: 'e', other: true }
  ]);
  assert.deepEqual(jq(fixture, JQCore.compileDiagnostics(builder).filter), [{
    inputs: 1,
    records: 5,
    matched: 2,
    rootArrayLength: null,
    sourceNonArray: 0,
    sourceTypes: [],
    conditions: [
      { key: '[]', matched: 2, present: null },
      { key: '[0]', matched: 2, present: 3 }
    ]
  }]);

  const rootBuilder = { ...builder, source: { kind: 'root', path: [] } };
  assert.deepEqual(jq(fixture, JQCore.compileDiagnostics(rootBuilder).filter), [{
    inputs: 1,
    records: 1,
    matched: 0,
    rootArrayLength: 5,
    sourceNonArray: 0,
    sourceTypes: [],
    conditions: [
      { key: '[]', matched: 0, present: null },
      { key: '[0]', matched: 0, present: 0 }
    ]
  }]);

  const nestedRootBuilder = { ...builder, source: { kind: 'root', path: ['rows'] } };
  assert.deepEqual(jq('{"rows":[{"global":true},{"global":false}]}', JQCore.compileDiagnostics(nestedRootBuilder).filter), [{
    inputs: 1,
    records: 1,
    matched: 0,
    rootArrayLength: 2,
    sourceNonArray: 0,
    sourceTypes: [],
    conditions: [
      { key: '[]', matched: 0, present: null },
      { key: '[0]', matched: 0, present: 0 }
    ]
  }]);

  const missingRootBuilder = { ...builder, source: { kind: 'root', path: ['x'] } };
  assert.equal(
    jq('[{"global":true}]', JQCore.compileDiagnostics(missingRootBuilder).filter)[0].rootArrayLength,
    null
  );

  const itemsPathBuilder = {
    source: { kind: 'items', path: ['xs'] },
    condition: { kind: 'group', op: 'and', children: [] },
    steps: [],
    projection: null
  };
  assert.deepEqual(jq('{"xs":[1,2]}\n{"xs":{}}\n{}', JQCore.compileDiagnostics(itemsPathBuilder).filter), [{
    inputs: 3,
    records: 2,
    matched: 2,
    rootArrayLength: null,
    sourceNonArray: 2,
    sourceTypes: ['missing', 'object'],
    conditions: [{ key: '[]', matched: 2, present: null }]
  }]);

  const nestedPathBuilder = {
    source: { kind: 'items', path: ['a', 'b'] },
    condition: { kind: 'group', op: 'and', children: [
      { kind: 'leaf', path: ['c', 0], op: 'eq', value: 1 }
    ] },
    steps: [],
    projection: null
  };
  assert.deepEqual(jq('1\nnull\n"s"\n[1]\n{"a":{"b":[{"c":[1]}]}}', JQCore.compileDiagnostics(nestedPathBuilder).filter), [{
    inputs: 5,
    records: 1,
    matched: 1,
    rootArrayLength: null,
    sourceNonArray: 4,
    sourceTypes: ['missing'],
    conditions: [
      { key: '[]', matched: 1, present: null },
      { key: '[0]', matched: 1, present: 1 }
    ]
  }]);

  const misspelled = {
    ...builder,
    condition: { kind: 'leaf', path: ['globl'], op: 'eq', value: true }
  };
  const misspelledResult = jq(fixture, JQCore.compileDiagnostics(misspelled).filter)[0];
  assert.deepEqual(misspelledResult.conditions, [{ key: '[]', matched: 0, present: 0 }]);

  const andBuilder = {
    source: { kind: 'items', path: [] },
    condition: { kind: 'group', op: 'and', children: [
      { kind: 'leaf', path: ['a'], op: 'eq', value: 1 },
      { kind: 'leaf', path: ['b'], op: 'eq', value: 1 }
    ] },
    steps: [],
    projection: null
  };
  const andResult = jq('[{"a":1},{"b":1}]', JQCore.compileDiagnostics(andBuilder).filter)[0];
  assert.deepEqual(andResult.conditions, [
    { key: '[]', matched: 0, present: null },
    { key: '[0]', matched: 1, present: 1 },
    { key: '[1]', matched: 1, present: 1 }
  ]);

  const nestedBuilder = {
    source: { kind: 'items', path: [] },
    condition: { kind: 'group', op: 'and', children: [
      { kind: 'group', op: 'not', children: [{ kind: 'group', op: 'or', children: [
        { kind: 'leaf', path: ['x'], op: 'eq', value: 1 },
        { kind: 'leaf', path: ['y'], op: 'eq', value: 2 }
      ] }] },
      { kind: 'leaf', path: ['items'], op: 'any', child: { kind: 'leaf', path: [], op: 'eq', value: 1 } }
    ] },
    steps: [],
    projection: null
  };
  const nestedResult = jq('[{"x":1,"items":[1]},{"y":2,"items":[2]},{"items":[1]}]', JQCore.compileDiagnostics(nestedBuilder).filter)[0];
  assert.deepEqual(nestedResult.conditions, [
    { key: '[]', matched: 1, present: null },
    { key: '[0]', matched: 1, present: null },
    { key: '[0,0]', matched: 2, present: null },
    { key: '[0,0,0]', matched: 1, present: 1 },
    { key: '[0,0,1]', matched: 1, present: 1 },
    { key: '[1]', matched: 2, present: 3 }
  ]);

  const regexBuilder = {
    ...builder,
    condition: { kind: 'leaf', path: ['name'], op: 'regex', value: '^a', flags: 'i' },
    steps: [{ op: 'sub', path: ['name'], mode: 'emit', pattern: 'a', flags: '', replacement: 'x' }]
  };
  assert.deepEqual(
    JSON.parse(JSON.stringify(JQCore.compileDiagnostics(regexBuilder).regexChecks)),
    JSON.parse(JSON.stringify(JQCore.compileBuilder(regexBuilder).regexChecks))
  );
});

test('filters without conditions or projection omit unused helpers', () => {
  const compiled = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'group', op: 'and', children: [] },
    steps: [],
    projection: null
  });
  assert.doesNotMatch(compiled.filter, /def /);
  assert.deepEqual(runCompiled('{"a":1}', compiled), [{ a: 1 }]);
});

test('nested exists uses only the presence helper', () => {
  const compiled = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a', 'b'], op: 'exists' },
    steps: [],
    projection: null
  });
  assert.match(compiled.filter, /def has_path/);
  assert.doesNotMatch(compiled.filter, /def field/);
  assert.deepEqual(runCompiled('{"a":{"b":null}}\n{"a":{}}\n{"a":[1]}\n{"a":null}\n5', compiled), [{ a: { b: null } }]);
});

test('nested null with an index preserves numeric path semantics', () => {
  const compiled = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a', 0], op: 'null' },
    steps: [],
    projection: null
  });
  assert.deepEqual(runCompiled('{"a":[null]}\n{"a":[]}\n{"a":{"0":null}}', compiled), [{ a: [null] }]);
});

test('single index conditions do not match object keys or strings', () => {
  const compiled = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: [1], op: 'eq', value: 2 },
    steps: [],
    projection: null
  });
  assert.deepEqual(runCompiled('[1,2]\n[1]\n{"1":2}\n"ab"', compiled), [[1, 2]]);
});

test('NOT conditions and projections retain non-object records', () => {
  const compiled = JQCore.compileBuilder({
    source: { kind: 'items', path: [] },
    condition: { kind: 'group', op: 'not', children: [
      { kind: 'leaf', path: ['global'], op: 'eq', value: true }
    ] },
    steps: [],
    projection: [{ name: 'name', path: ['name'] }]
  });
  assert.deepEqual(runCompiled('[1,null,"x",[true],{"global":true,"name":"a"},{"name":"b"}]', compiled), [
    { name: null },
    { name: null },
    { name: null },
    { name: null },
    { name: 'b' }
  ]);
});

test('normalizes JSONC without changing number lexemes', () => {
  const result = JQCore.normalizeInput('{"url":"https://x//y",/*c*/"n":9007199254740993,}', 'jsonc');
  assert.equal(result.text, '{"url":"https://x//y",     "n":9007199254740993}');
  assert.equal(result.samples[0].n, 9007199254740992);
  assert.match(result.text, /9007199254740993/);
  assertInputError(() => JQCore.normalizeInput('1/*comment*/2', 'jsonc'));
  assertInputError(() => JQCore.normalizeInput('t/*comment*/rue', 'jsonc'));
  assertInputError(() => JQCore.normalizeInput('[,]', 'jsonc'));
  assertInputError(() => JQCore.normalizeInput('{,}', 'jsonc'));
  assertInputError(() => JQCore.normalizeInput('{"a":,}', 'jsonc'));
  assert.equal(JQCore.normalizeInput('{"a":1, /* comment */}', 'jsonc').samples[0].a, 1);
});

test('reports malformed JSONL line and accepts blank lines', () => {
  const result = JQCore.normalizeInput('1\n\n2\n', 'jsonl');
  assert.equal(result.text, '1\n2');
  assert.deepEqual(JSON.parse(JSON.stringify(result.samples)), [1, 2]);
  assertInputError(() => JQCore.normalizeInput('1\n2\n{\n', 'jsonl'), 3);
});

test('JSON mode rejects trailing garbage', () => {
  assertInputError(() => JQCore.normalizeInput('{"a":1} trailing', 'json'));
});

test('suggestPaths returns bounded literal paths with numeric indices', () => {
  const result = JQCore.suggestPaths([{ 'a.b': { ['__proto__']: 'safe' }, list: [null] }]);
  const paths = JSON.parse(JSON.stringify(result.paths));
  assert.deepEqual(paths, [['a.b'], ['a.b', '__proto__'], ['list'], ['list', 0]]);
  assert.equal(result.truncated, false);
});

test('suggestPaths reports only unique candidates omitted by count or depth limits', () => {
  const exact = {};
  for (let i = 0; i < 500; i += 1) exact[`field${i}`] = i;
  const exactResult = JQCore.suggestPaths([exact]);
  assert.equal(exactResult.paths.length, 500);
  assert.equal(exactResult.truncated, false);

  const over = { ...exact, field500: 500 };
  const overResult = JQCore.suggestPaths([over]);
  assert.equal(overResult.paths.length, 500);
  assert.equal(overResult.truncated, true);

  let deep = 'leaf';
  for (let i = 0; i < 33; i += 1) deep = { next: deep };
  assert.equal(JQCore.suggestPaths([deep]).truncated, true);

  const shared = {};
  for (let i = 0; i < 500; i += 1) shared[`field${i}`] = i;
  const sharedResult = JQCore.suggestPaths([shared, shared]);
  assert.equal(sharedResult.paths.length, 500);
  assert.equal(sharedResult.truncated, false);
});

test('structured paths are literal and indices stay numeric', () => {
  const builder = {
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a.b'], op: 'eq', value: 'yes' },
    steps: [],
    projection: [
      { path: ['"'], name: 'quote' },
      { path: ['__proto__'], name: 'proto' },
      { path: [0], name: 'zero' },
      { path: [''], name: 'empty' }
    ]
  };
  const compiled = JQCore.compileBuilder(builder);
  assert.ok(compiled.filter.includes('["a.b"]'));
  assert.ok(compiled.filter.includes('["\\\""]'));
  assert.ok(compiled.filter.includes('["__proto__"]'));
  assert.ok(compiled.filter.includes('[0]'));
  assert.deepEqual(runCompiled('{"a.b":"yes","\\\"":1,"__proto__":2,"0":"wrong","x":[9]}', compiled), [
    { quote: 1, proto: 2, zero: null, empty: null }
  ]);
});

test('present null differs from missing and numeric comparisons reject wrong types', () => {
  const presentNull = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a'], op: 'null' }, steps: [], projection: null
  }).filter;
  assert.deepEqual(runCompiled('{"a":null}\n{}', { filter: presentNull }), [{ a: null }]);

  const missing = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a'], op: 'missing' }, steps: [], projection: null
  }).filter;
  assert.deepEqual(runCompiled('{"a":null}\n{}', { filter: missing }), [{}]);

  const greater = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a'], op: 'gt', value: 2 }, steps: [], projection: null
  }).filter;
  assert.deepEqual(runCompiled('{"a":"9"}\n{"a":null}\n{"a":3}', { filter: greater }), [{ a: 3 }]);
});

test('native jq conditions distinguish null, types, missing keys, and non-object records', () => {
  const runCondition = (op, value, input, expected) => {
    const compiled = JQCore.compileBuilder({
      source: { kind: 'root', path: [] },
      condition: { kind: 'leaf', path: ['value'], op, value },
      steps: [],
      projection: null
    });
    assert.deepEqual(runCompiled(input, compiled), expected);
  };
  runCondition(
    'eq',
    null,
    '{"value":null}\n{"value":"wrong"}\n{}\n{"value":null}\n7',
    [{ value: null }, { value: null }]
  );
  runCondition(
    'startsWith',
    'pre',
    '{"value":"prefix"}\n{"value":7}\n{}\n{"value":null}\n7',
    [{ value: 'prefix' }]
  );
  runCondition(
    'endsWith',
    'fix',
    '{"value":"prefix"}\n{"value":7}\n{}\n{"value":null}\n7',
    [{ value: 'prefix' }]
  );
  runCondition(
    'contains',
    'bc',
    '{"value":"abcd"}\n{"value":7}\n{}\n{"value":null}\n7',
    [{ value: 'abcd' }]
  );
  runCondition(
    'contains',
    [2],
    '{"value":[1,2,3]}\n{"value":"wrong"}\n{}\n{"value":null}\n7',
    [{ value: [1, 2, 3] }]
  );
  runCondition(
    'contains',
    { b: 2 },
    '{"value":{"a":1,"b":2}}\n{"value":[2]}\n{}\n{"value":null}\n7',
    [{ value: { a: 1, b: 2 } }]
  );
});

test('ordering accepts same-type strings and ne rejects incompatible types', () => {
  const less = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a'], op: 'lt', value: 'm' }, steps: [], projection: null
  });
  assert.deepEqual(runCompiled('{"a":"a"}\n{"a":"z"}\n{"a":1}', less), [{ a: 'a' }]);
  const notEqual = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['a'], op: 'ne', value: 2 }, steps: [], projection: null
  });
  assert.deepEqual(runCompiled('{"a":"x"}\n{"a":1}\n{"a":2}', notEqual), [{ a: 1 }]);
});

test('empty any is false, empty all is true, and non-arrays do not match', () => {
  const make = (op) => JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: { kind: 'leaf', path: ['items'], op, child: { kind: 'leaf', path: [], op: 'eq', value: 1 } },
    steps: [], projection: null
  }).filter;
  assert.deepEqual(runCompiled('{"items":[]}\n{"items":[1,2]}\n{"items":1}', { filter: make('any') }), [{ items: [1, 2] }]);
  assert.deepEqual(runCompiled('{"items":[]}\n{"items":[1,2]}\n{"items":1}', { filter: make('all') }), [{ items: [] }]);
});

test('nested AND OR NOT filters mixed records and retains regex checks', () => {
  const compiled = JQCore.compileBuilder({
    source: { kind: 'root', path: [] },
    condition: {
      kind: 'group', op: 'and', children: [
        { kind: 'group', op: 'or', children: [
          { kind: 'leaf', path: ['kind'], op: 'eq', value: 'a' },
          { kind: 'leaf', path: ['kind'], op: 'eq', value: 'b' }
        ] },
        { kind: 'group', op: 'not', children: [{ kind: 'leaf', path: ['name'], op: 'regex', value: '^no', flags: 'i' }] }
      ]
    }, steps: [], projection: null
  });
  assert.deepEqual(runCompiled('{"kind":"a","name":"yes"}\n{"kind":"b","name":"nope"}\n{"kind":"c","name":"yes"}', compiled), [{ kind: 'a', name: 'yes' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(compiled.regexChecks)), [{ pattern: '^no', flags: 'i' }]);
});

test('capture update preserves zero, replaces one, and collects many', () => {
  const compile = (pattern, flags) => JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
    steps: [{ op: 'capture', path: ['text'], mode: 'update', pattern, flags }], projection: null
  }).filter;
  assert.deepEqual(runCompiled('{"id":1,"text":"zzz"}', { filter: compile('(?<x>a)', '') }), [{ id: 1, text: 'zzz' }]);
  assert.deepEqual(runCompiled('{"id":1,"text":"a"}', { filter: compile('(?<x>a)', '') }), [{ id: 1, text: { x: 'a' } }]);
  assert.deepEqual(runCompiled('{"id":1,"text":"aba"}', { filter: compile('(?<x>a)', 'g') }), [{ id: 1, text: [{ x: 'a' }, { x: 'a' }] }]);
});

test('emitted native values feed subsequent steps and projection is validated', () => {
  const emitted = JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
    steps: [
      { op: 'capture', path: ['text'], mode: 'emit', pattern: '(?<x>a)', flags: '' },
      { op: 'sub', path: ['x'], mode: 'update', pattern: 'a', flags: '', replacement: 'z' }
    ], projection: null
  });
  assert.deepEqual(runCompiled('{"text":"a"}', emitted), [{ x: 'z' }]);
  assert.throws(() => JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] }, steps: [],
    projection: [{ path: ['a'], name: 'x' }, { path: ['b'], name: 'x' }]
  }), /duplicate projection alias/);
  const projected = JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] }, steps: [],
    projection: [{ path: ['missing'], name: 'x' }]
  });
  assert.deepEqual(runCompiled('{}', projected), [{ x: null }]);
});

test('invalid transformation targets error while valid zero-match strings retain emit/update semantics', () => {
  for (const mode of ['emit', 'update']) {
    const invalid = JQCore.compileBuilder({
      source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
      steps: [{ op: 'capture', path: [], mode, pattern: '(?<x>a)', flags: '' }], projection: null
    });
    for (const input of ['null', '5', '{}']) {
      assert.match(jqError(input, JQCore.effectiveFilter(invalid.filter, false)), /transformation target must be a string/);
    }
  }
  const emitNoMatch = JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
    steps: [{ op: 'capture', path: [], mode: 'emit', pattern: '(?<x>a)', flags: '' }], projection: null
  });
  assert.deepEqual(runCompiled('"zzz"', emitNoMatch), []);
  const updateNoMatch = JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
    steps: [{ op: 'capture', path: [], mode: 'update', pattern: '(?<x>a)', flags: '' }], projection: null
  });
  assert.deepEqual(runCompiled('"zzz"', updateNoMatch), ['zzz']);
});

test('effective collection wraps the stream once and JSONL collection is one array', () => {
  assert.equal(JQCore.effectiveFilter('.', false), 'inputs | (.\n)');
  assert.equal(JQCore.effectiveFilter('.', true), '[inputs | (.\n)]');
  const normalized = JQCore.normalizeInput('1\n2', 'jsonl');
  assert.deepEqual(jq(normalized.text, JQCore.effectiveFilter('.', true)), [[1, 2]]);
});

test('effective filter terminates trailing comments before wrapper delimiters', () => {
  const filter = '1 # keep this filter comment';
  const stream = JQCore.effectiveFilter(filter, false);
  const collected = JQCore.effectiveFilter(filter, true);
  assert.match(stream, /comment\n\)$/);
  assert.match(collected, /comment\n\)\]$/);
  assert.deepEqual(jq('0', stream), [1]);
  assert.deepEqual(jq('0', collected), [[1]]);
});

test('replacement grammar serializes literal chunks and interpolates safe capture paths', () => {
  const compile = (replacement) => JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
    steps: [{ op: 'sub', path: [], mode: 'emit', pattern: '(?<x>a)', flags: '', replacement }], projection: null
  });
  const cases = [
    ['\\(.x)-\\\\(.x)', 'a-\\\\(.x)'],
    ['" | .', '" | .'],
    ['\\"', '\\"'],
    ['line\nnext', 'line\nnext'],
    ['line' + '\\' + 'nnext', 'line' + '\\' + 'nnext'],
    ['trailing\\', 'trailing\\'],
    ['{{x}}', '{{x}}']
  ];
  for (const [replacement, expected] of cases) assert.deepEqual(runCompiled('"a"', compile(replacement)), [expected]);
  assert.deepEqual(runCompiled('"a"', compile('\\(.["x"])')), ['a']);
  assert.deepEqual(runCompiled('"a"', compile('\\(.["x)"])')), ['null']);
  assert.throws(() => JQCore.compileBuilder({
    source: { kind: 'root', path: [] }, condition: { kind: 'group', op: 'and', children: [] },
    steps: [{ op: 'sub', path: [], mode: 'emit', pattern: '(?<x>a)', flags: '', replacement: '\\(.x + 1)' }], projection: null
  }), /replacement interpolation/);
  assert.deepEqual(runCompiled('"a"', compile('\\(.first.second["quoted)"].third)')), ['null']);
  for (const replacement of ['\\(.x | length)', '\\(.x.foo())']) {
    assert.throws(() => compile(replacement), /replacement interpolation/);
  }
});

test('recipes round-trip configurable state without revision or result data', () => {
  const state = {
    inputText: '{"items":[1]}',
    format: 'json',
    builder: {
      source: { kind: 'items', path: ['items'] },
      condition: { kind: 'leaf', path: ['__proto__'], op: 'eq', value: 'safe' },
      steps: [{ op: 'sub', path: ['name'], mode: 'update', pattern: 'a', flags: 'g', replacement: '\\(.first.second["quoted)"].third)' }],
      projection: [{ path: ['name'], name: 'display' }]
    },
    customFilter: '. + 1',
    mode: 'custom',
    collect: true,
    revision: 19,
    result: { status: 'ok', outputText: 'secret' }
  };
  const withoutInput = JSON.parse(JQCore.exportRecipe(state));
  assert.equal(withoutInput.inputText, undefined);
  assert.equal(withoutInput.revision, undefined);
  assert.equal(withoutInput.result, undefined);
  assert.equal(JSON.stringify(JQCore.importRecipe(JSON.stringify(withoutInput))), JSON.stringify(withoutInput));

  const withInput = JQCore.importRecipe(JQCore.exportRecipe(state, true));
  assert.equal(withInput.inputText, state.inputText);
  assert.equal(JSON.stringify(withInput.builder.condition.path), '["__proto__"]');
  assert.equal(withInput.builder.steps[0].replacement, state.builder.steps[0].replacement);
});

test('recipes reject unknown executable fields, unsupported versions, and pathological nesting', () => {
  const base = {
    version: 1,
    format: 'jsonl',
    builder: {
      source: { kind: 'root', path: [] },
      condition: { kind: 'group', op: 'and', children: [] },
      steps: [],
      projection: null
    },
    customFilter: '.',
    mode: 'builder',
    collect: false
  };
  assert.throws(() => JQCore.importRecipe(JSON.stringify({ ...base, version: 2 })), (error) => error.code === 'INVALID_RECIPE');
  assert.throws(() => JQCore.importRecipe(JSON.stringify({ ...base, unknown: true })), (error) => error.code === 'INVALID_RECIPE');
  const unsafeSource = { kind: 'root', path: [] };
  Object.defineProperty(unsafeSource, '__proto__', { value: 'bad', enumerable: true });
  assert.throws(() => JQCore.importRecipe(JSON.stringify({ ...base, builder: { ...base.builder, source: unsafeSource } })), (error) => error.code === 'INVALID_RECIPE');
  const deep = { kind: 'group', op: 'and', children: [] };
  let nested = deep;
  for (let i = 0; i < 80; i += 1) {
    const next = { kind: 'group', op: 'not', children: [nested] };
    nested = next;
  }
  assert.throws(() => JQCore.importRecipe(JSON.stringify({ ...base, builder: { ...base.builder, condition: nested } })), (error) => error.code === 'INVALID_RECIPE');
});

test('recipe validation matches compiler semantics for type values and replacements', () => {
  const state = {
    inputText: '{}',
    format: 'json',
    builder: {
      source: { kind: 'root', path: [] },
      condition: { kind: 'leaf', path: [], op: 'type', value: { expected: 'object' } },
      steps: [{ op: 'sub', path: ['name'], mode: 'emit', pattern: 'a', flags: '', replacement: 'literal' }],
      projection: null
    },
    customFilter: '.', mode: 'builder', collect: false
  };
  assert.doesNotThrow(() => JQCore.compileBuilder(state.builder));
  const text = JQCore.exportRecipe(state);
  assert.equal(JSON.parse(text).builder.condition.value.expected, 'object');
  assert.equal(JSON.stringify(JQCore.importRecipe(text).builder.condition.value), '{"expected":"object"}');
  const invalid = JSON.parse(text);
  invalid.builder.steps[0].replacement = '\\(.x + 1)';
  assert.throws(() => JQCore.importRecipe(JSON.stringify(invalid)), (error) => error.code === 'INVALID_RECIPE' && /replacement interpolation/.test(error.message));
});

test('shellCommand quotes the exact effective filter and filename for POSIX execution', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'jq-recipe-'));
  const filename = "file 'with\n$ dollar\\slash.json";
  const fullPath = path.join(temp, filename);
  const key = "q'\n$\\";
  fs.writeFileSync(fullPath, JSON.stringify({ [key]: 7 }) + '\n');
  const filter = JQCore.effectiveFilter('.["q\'\\n$\\\\"]', false);
  const command = JQCore.shellCommand(filter, fullPath);
  const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').map(JSON.parse), [7]);
  assert.match(command, /jq -n -c --/);
  const collected = spawnSync('sh', ['-c', JQCore.shellCommand(JQCore.effectiveFilter('.', true), fullPath)], { encoding: 'utf8' });
  assert.equal(collected.status, 0, collected.stderr);
  assert.deepEqual(JSON.parse(collected.stdout), [{ [key]: 7 }]);
});
