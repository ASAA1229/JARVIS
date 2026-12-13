import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REQUEST_ID_PATTERN } from '../src/gateway/siteAiGateway.js';
import { validateSchema } from './helpers/jsonSchemaSubset.js';

// Drift guard for the vendored ASAA ecosystem registry: the same file is vendored in ASAA, JARVIS, Templates,
// Configuration and cloud, and every project checks its copy against the shared registry schema.
const read = (name: string) => JSON.parse(readFileSync(new URL(`../contracts/asaa-ecosystem/v1/${name}`, import.meta.url), 'utf8')) as Record<string, any>;
const registry = read('ecosystem-registry.json');
const ALL_PROJECTS = ['ASAA', 'CLOUD', 'CONFIGURATION', 'JARVIS', 'PORTFOLIO', 'TEMPLATES'];

test('vendored ecosystem registry is valid against the registry schema', () => {
  assert.deepEqual(validateSchema(read('ecosystem-registry.schema.json'), registry), []);
  assert.equal(registry.schema, 'asaa.ecosystem-registry.v1');
  assert.equal(registry.contracts.correlationHeader, 'X-Request-ID');
});

test('registry lists every ecosystem project once, each with a reachable service entry', () => {
  const codes = (registry.projects as Array<{ code: string }>).map((p) => p.code);
  assert.deepEqual([...codes].sort(), ALL_PROJECTS);
  const services = (registry.projects as Array<{ services: Array<Record<string, string>> }>).flatMap((p) => p.services);
  assert.equal(new Set(services.map((s) => s.service)).size, services.length, 'service ids are unique');
  for (const s of services) assert.ok(s.devBaseUrl || s.localProdBaseUrl, `${s.service} has a base URL`);
  for (const name of ['service-manifest.schema.json', 'event-envelope.schema.json']) {
    assert.deepEqual([...read(name).properties.project.enum].sort(), ALL_PROJECTS, name);
  }
});

test('JARVIS entries match what this server serves', () => {
  const jarvis = (registry.projects as Array<{ code: string; services: Array<Record<string, string>> }>).find((p) => p.code === 'JARVIS');
  const main = jarvis?.services.find((s) => s.service === 'jarvis');
  assert.equal(main?.manifestPath, '/.well-known/asaa-service');
  assert.equal(main?.devBaseUrl, 'http://127.0.0.1:3000');
  // The correlation id rule JARVIS applies to incoming X-Request-ID matches the envelope's correlationId rule.
  assert.equal(read('event-envelope.schema.json').properties.correlationId.pattern, REQUEST_ID_PATTERN.source);
});
