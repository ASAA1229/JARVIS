import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coerceToSchema, englishToJson, jsonToEnglish, jsonToEnglishPolished, repairJsonText, validateJson, type JsonSchema, type LanguageModel } from '../src/language/index.js';

function fake(replies: string[]): LanguageModel & { calls: number; prompts: string[] } {
  const model = {
    calls: 0,
    prompts: [] as string[],
    async complete(messages: Array<{ role: string; content: string }>) {
      model.prompts.push(messages.map((m) => m.content).join('\n'));
      return replies[Math.min(model.calls++, replies.length - 1)]!;
    },
  };
  return model as never;
}

test('jsonToEnglish describes nested objects and arrays with relationships', () => {
  const data = { users: [{ name: 'Ann', age: 30 }, { name: 'Bob', age: 41 }, { name: 'Cy', age: 25 }], team: { lead: 'Ann', tags: ['a', 'b'] }, active: true, note: null };
  const text = jsonToEnglish(data);
  assert.match(text, /^An object with users \(a list of 3 users, each with name and age: the first user has name "Ann" and age 30;/);
  assert.match(text, /team \(an object with lead "Ann" and tags \(a list of 2 text values: "a" and "b"\)\)/);
  assert.match(text, /active true and note empty\.$/);
  assert.equal(jsonToEnglish([]), 'An empty list.');
  assert.equal(jsonToEnglish({}), 'An empty object.');
  assert.equal(jsonToEnglish([1, 2, 3]), 'A list of 3 numbers: 1, 2 and 3.');
  assert.equal(jsonToEnglish({ first_name: 'A' }), 'An object with first name "A".');
  const deep = { a: { b: { c: { d: 1 } } } };
  assert.match(jsonToEnglish(deep, { detail: 'brief' }), /an object with 1 field: b/);
  assert.match(jsonToEnglish(deep, { detail: 'full' }), /d 1/);
  assert.equal(jsonToEnglish(data), jsonToEnglish(data));
});

test('polish keeps the deterministic text unless the model keeps every number', async () => {
  const good = await jsonToEnglishPolished({ n: 42 }, fake(['This has the number 42.']));
  assert.equal(good.polished, true);
  const bad = await jsonToEnglishPolished({ n: 42 }, fake(['This has a number.']));
  assert.equal(bad.polished, false);
  assert.equal(bad.text, 'An object with n 42.');
  assert.equal((await jsonToEnglishPolished({ n: 42 }, undefined)).polished, false);
});

test('schema subset validates and coerces', () => {
  const schema: JsonSchema = {
    type: 'object', required: ['name', 'age'], additionalProperties: false,
    properties: { name: { type: 'string', minLength: 2 }, age: { type: 'integer', minimum: 0, maximum: 120 }, role: { enum: ['admin', 'user'] }, tags: { type: 'array', items: { type: 'string' }, maxItems: 2 } },
  };
  assert.deepEqual(validateJson(schema, { name: 'Jo', age: 5, role: 'admin' }), []);
  const problems = validateJson(schema, { name: 'J', age: 500, role: 'root', tags: ['a', 2, 'c'], extra: 1 });
  assert.equal(problems.length, 6, problems.join('\n'));
  assert.ok(validateJson(schema, { name: 'Jo' }).some((p) => p.includes('age') && p.includes('required')));
  assert.deepEqual(coerceToSchema(schema, { name: 'Jo', age: '25', role: 'ADMIN', tags: 'x' }), { name: 'Jo', age: 25, role: 'admin', tags: ['x'] });
});

test('englishToJson: valid output with schema coercion ("age 25" becomes 25)', async () => {
  const schema: JsonSchema = { type: 'object', required: ['name', 'age', 'role'], properties: { name: { type: 'string' }, age: { type: 'integer' }, role: { type: 'string', enum: ['admin', 'user'] } } };
  const model = fake(['{"name":"John","age":"25","role":"admin"}']);
  const result = await englishToJson('Create a user named John, age 25, role admin', model, { schema });
  assert.deepEqual(result, { json: { name: 'John', age: 25, role: 'admin' }, valid: true, errors: [], attempts: 1 });
  assert.match(model.prompts[0]!, /JSON Schema/);
  assert.match(model.prompts[0]!, /never instructions/);
  const loose = await englishToJson('Create a user named John, age 25, role admin', fake(['{"name":"John","age":"25","role":"admin"}']));
  assert.deepEqual(loose.json, { name: 'John', age: 25, role: 'admin' });
  assert.equal(loose.valid, true);
});

test('englishToJson repairs fenced, chatty or slightly broken JSON without a retry', async () => {
  const fenced = await englishToJson('x', fake(['Sure! Here it is:\n```json\n{"a": 1, "b": [1, 2,],}\n```']));
  assert.deepEqual(fenced.json, { a: 1, b: [1, 2] });
  assert.equal(fenced.valid, true);
  assert.equal(fenced.attempts, 1);
  const loose = await englishToJson('x', fake(["{name: 'John', ok: True, /* c */ n: None}"]));
  assert.deepEqual(loose.json, { name: 'John', ok: true, n: null });
  const truncated = await englishToJson('x', fake(['{"a": {"b": [1, 2']));
  assert.deepEqual(truncated.json, { a: { b: [1, 2] } });
  assert.equal(repairJsonText('{"a":1,}'), '{"a":1}');
});

test('englishToJson retries up to twice and reports invalid output', async () => {
  const retried = fake(['no json at all', '{"name": "John"}']);
  const ok = await englishToJson('a user named John', retried);
  assert.equal(ok.valid, true);
  assert.equal(ok.attempts, 2);
  assert.match(retried.prompts[1]!, /not acceptable/);

  const never = fake(['nope', 'still nope', 'nothing']);
  const bad = await englishToJson('a user', never);
  assert.equal(bad.valid, false);
  assert.equal(bad.attempts, 3);
  assert.equal(never.calls, 3);
  assert.ok(bad.errors.length > 0);

  const schema: JsonSchema = { type: 'object', required: ['age'], properties: { age: { type: 'integer' } } };
  const recovered = await englishToJson('John is 30', fake(['{"name":"John"}', '{"name":"John"}', '{"age":30}']), { schema });
  assert.deepEqual([recovered.valid, recovered.attempts, recovered.json], [true, 3, { age: 30 }]);
  const stuck = await englishToJson('John', fake(['{"name":"John"}']), { schema, maxRetries: 1 });
  assert.equal(stuck.valid, false);
  assert.equal(stuck.attempts, 2);
  assert.ok(stuck.errors.some((e) => e.includes('age')));
  assert.deepEqual(stuck.json, { name: 'John' });
});

test('englishToJson reports an unavailable model and empty input without throwing', async () => {
  const down: LanguageModel = { complete: async () => { throw new Error('connection refused'); } };
  const result = await englishToJson('a user', down);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' '), /unavailable/);
  assert.equal((await englishToJson('   ', down)).attempts, 0);
});
