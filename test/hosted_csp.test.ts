import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The hosted companion and HUD (src/companion/vercel.json) keep the policy the JARVIS server sends for the same files.
// test/browser-hosted-csp.mjs proves it in a real browser.
const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const parse = (text: string) => Object.fromEntries(text.split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources.join(' ')]));

test('the hosted policy is the server policy plus spoken answers (blob: audio) and a form rule', () => {
  const rule = JSON.parse(read('src/companion/vercel.json')).headers[0];
  assert.equal(rule.source, '/(.*)');
  const hosted = rule.headers.find((header: { key: string }) => header.key === 'Content-Security-Policy').value;
  const server = /'Content-Security-Policy', "([^"]+)"/.exec(read('src/server/server.ts'))?.[1];
  assert.ok(server, 'the server policy is a literal in server.ts');
  assert.deepEqual(parse(hosted), { ...parse(server), 'media-src': "'self' blob:", 'form-action': "'self'" });
  assert.doesNotMatch(hosted, /unsafe-inline|'unsafe-eval'|https?:|\*/);
});

test('the hosted pages carry no inline script, inline style or outside address', () => {
  for (const page of ['index.html', 'hud.html']) {
    const html = read('src/companion/' + page);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|<style|\sstyle=|\son[a-z]+=/i, page);
    assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//i, page);
  }
});
