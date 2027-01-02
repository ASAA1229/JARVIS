/** X-21: owner token rotation re-encrypts everything, survives interruption at every step, and retires the old token. */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AuditLogger } from '../src/audit/audit.js';
import { DeviceSecurityService } from '../src/core/deviceSecurity.js';
import { EpisodeStore } from '../src/learning/episodeStore.js';
import { PersonalMemoryStore } from '../src/memory/personalMemoryStore.js';
import { rotationAwaitsSwitch, settleRotation } from '../src/ops/rotationMarker.js';
import { signOfLife } from '../src/ops/runningCheck.js';
import { replaceSettingsFile } from '../src/ops/settingsFile.js';
import { SOCIAL_CODEC, sealFile, STATE_CODECS, TELEGRAM_CODEC, type FileCodec } from '../src/ops/stateCodecs.js';
import { checkState, rotateOwnerToken, type RotationOptions } from '../src/ops/tokenRotation.js';
import { MongoDocStore } from '../src/persistence/mongoStore.js';
import { MySqlStore } from '../src/persistence/mysqlStore.js';
import { PostgresStore } from '../src/persistence/postgresStore.js';
import { ContentCipher } from '../src/rag/cipher.js';
import { LocalSqliteStore } from '../src/rag/stores/local.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import { JarvisServer } from '../src/server/server.js';
import { SqliteRepository } from '../src/storage/sqliteRepository.js';
import { StudioStore } from '../src/studio/studioStore.js';
import { freePort } from './helpers/freePort.js';
import { needs, openTestDatabases } from './helpers/testDatabases.js';

const OLD = 'rotation-test-old-owner-token-0123456789abcdef';
const NEW = 'rotation-test-new-owner-token-fedcba9876543210';
const NO_DATABASES = { mongoDb: 'jarvis_test_none', syncIntervalMs: 600_000 };
const dirs: string[] = [];
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), 'jarvis-rotate-')); dirs.push(dir); return dir; };
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Never the real environment: the integration secret stores default to LOCALAPPDATA. */
const envFor = (dir: string): NodeJS.ProcessEnv => ({ LOCALAPPDATA: join(dir, 'appdata') });

/** A small install written by the real stores. */
async function seedInstall(dir: string): Promise<{ statePath: string; chat: string }> {
  const statePath = join(dir, 'devices.json');
  writeFileSync(statePath, '{"devices":[]}');
  const studio = new StudioStore(`${statePath}.studio`, OLD);
  const chat = studio.create('Rotated chat');
  studio.appendMessage(chat.id, { role: 'user', content: 'rotated message' });
  new PersonalMemoryStore(`${statePath}.memory`, OLD).save('preference', 'Prefers tea in the morning');
  const repo = new SqliteRepository({ path: `${statePath}.sqlite`, ownerControlToken: OLD });
  for (let i = 0; i < 5; i++) repo.memoryItems.put({ id: `m${i}`, layer: 'project', content: `structured memory ${i}`, status: 'approved', createdAt: i, updatedAt: i });
  repo.close();
  const rag = new LocalSqliteStore({ path: `${statePath}.rag.sqlite`, cipher: new ContentCipher(OLD) });
  await rag.upsert([{ id: 'c1', documentId: 'd1', ordinal: 0, content: 'indexed chunk', meta: { collection: 'x', source: 's', type: 'note', date: 1 } as never }]);
  await rag.close();
  return { statePath, chat: chat.id };
}

function assertRotated(statePath: string, chat: string): void {
  assert.equal(new StudioStore(`${statePath}.studio`, NEW).get(chat)?.messages[0]?.content, 'rotated message');
  assert.equal(new PersonalMemoryStore(`${statePath}.memory`, NEW).list()[0]?.content, 'Prefers tea in the morning');
  const repo = new SqliteRepository({ path: `${statePath}.sqlite`, ownerControlToken: NEW });
  assert.equal(repo.memoryItems.list().length, 5);
  repo.close();
  assert.throws(() => new StudioStore(`${statePath}.studio`, OLD));
  assert.throws(() => new PersonalMemoryStore(`${statePath}.memory`, OLD));
  const old = checkState(statePath, OLD, envFor(resolve(statePath, '..')));
  assert.equal(old.readable, 0, 'the old token opens nothing');
}

test('every token-keyed store in src/ is covered by the rotation list', () => {
  const covered = new Set([...Object.values(STATE_CODECS), SOCIAL_CODEC, TELEGRAM_CODEC].flatMap((codec) => ('purpose' in codec ? [codec.purpose] : [])));
  // Handled by their own code path, or not used to protect stored state.
  for (const other of ['JARVIS-SQLITE-V1', 'JARVIS-RAG-CONTENT-V1', 'JARVIS-DB-POSTGRES-V1', 'JARVIS-DB-MYSQL-V1', 'JARVIS-DB-MONGO-V1', 'JARVIS-STATE-BACKUP-V1', 'JARVIS-TOKEN-ROTATION-ID-V1']) covered.add(other);
  const files = (readdirSync('src', { recursive: true }) as string[]).filter((name) => name.endsWith('.ts')).map((name) => join('src', name));
  const missing: string[] = [];
  let stores = 0;
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const [, purpose] of source.matchAll(/'(JARVIS-[A-Z0-9-]+-V\d+)'/g)) if (!covered.has(purpose!)) missing.push(`${file}: ${purpose}`);
    for (const match of source.matchAll(/new EncryptedJsonFile(?:<[^(]*>)?\(([^;]*?)\)(?:;| :|\n)/g)) {
      const purpose = [...match[1]!.matchAll(/'([^']+)'/g)].at(-1)?.[1];
      stores += 1;
      if (!purpose || !covered.has(purpose)) missing.push(`${file}: ${purpose ?? 'purpose not found'}`);
    }
  }
  assert.deepEqual(missing, [], 'add the store to src/ops/stateCodecs.ts');
  assert.ok(stores >= 20, `the scan found only ${stores} stores`);
});

test('all file formats convert, including separately located secret stores; the copy made first still opens with the old token', async () => {
  const dir = scratch();
  const env = envFor(dir);
  const { statePath, chat } = await seedInstall(dir);
  const audit = new AuditLogger(join(dir, 'audit.log'));
  // Formats written by the real owners of the MAC and security files.
  const scheduler = new Scheduler(audit, async () => ({ taskId: 't', state: 'COMPLETED' }) as never, `${statePath}.schedules`, OLD);
  (scheduler as unknown as { persist(): boolean }).persist();
  const security = new DeviceSecurityService({} as never, audit, {} as never, OLD, `${statePath}.security`);
  (security as unknown as { enabledSecret: string; persist(): void }).enabledSecret = 'JBSWY3DPEHPK3PXP'; // RFC example secret
  (security as unknown as { persist(): void }).persist();
  // Every other listed file, so none is skipped.
  for (const [suffix, codec] of Object.entries(STATE_CODECS)) {
    if (!existsSync(statePath + suffix)) writeFileSync(statePath + suffix, sealFile(codec as FileCodec, Buffer.from(`{"probe":"${suffix}"}`), OLD));
  }
  mkdirSync(join(dir, 'appdata', 'JARVIS', 'secrets'), { recursive: true });
  writeFileSync(join(dir, 'appdata', 'JARVIS', 'secrets', 'social-accounts.enc'), sealFile(SOCIAL_CODEC as FileCodec, Buffer.from('{}'), OLD));
  writeFileSync(`${statePath}.ide-keys.json`, '{"keys":[]}');

  const total = Object.keys(STATE_CODECS).length + 1;
  assert.equal(checkState(statePath, OLD, env).readable, total);
  const result = await rotateOwnerToken({ statePath, oldToken: OLD, newToken: NEW, config: NO_DATABASES, env });
  assert.equal(result.files, total);
  assert.deepEqual(checkState(statePath, NEW, env), { readable: total, unreadable: [], unknown: [], plain: 2 });
  assertRotated(statePath, chat);
  assert.equal(new Scheduler(audit, async () => ({}) as never, `${statePath}.schedules`, NEW).healthy, true);
  assert.equal(new Scheduler(audit, async () => ({}) as never, `${statePath}.schedules`, OLD).healthy, false);
  assert.equal(new DeviceSecurityService({} as never, audit, {} as never, NEW, `${statePath}.security`).getTotpStatus(), 'ENABLED');
  assert.throws(() => new DeviceSecurityService({} as never, audit, {} as never, OLD, `${statePath}.security`), /unavailable/);

  const manifest = JSON.parse(readFileSync(join(result.backup, 'manifest.json'), 'utf8')) as { files: Array<{ copy: string; original: string }> };
  assert.equal(manifest.files.length, total);
  const studioCopy = manifest.files.find((file) => file.original.endsWith('.studio'))!;
  assert.ok(new StudioStore(join(result.backup, studioCopy.copy), OLD).get(chat));
});

test('interrupted at every step: JARVIS refuses to start, and the same command finishes the job', async () => {
  const template = scratch();
  await seedInstall(template);
  const chat = new StudioStore(join(template, 'devices.json.studio'), OLD).all()[0]!.id;
  const run = (dir: string, onStep?: (step: string) => void) => rotateOwnerToken({ statePath: join(dir, 'devices.json'), oldToken: OLD, newToken: NEW, config: NO_DATABASES, env: envFor(dir), ...(onStep ? { onStep } : {}) });
  const steps: string[] = [];
  const reference = scratch();
  cpSync(template, reference, { recursive: true });
  await run(reference, (step) => steps.push(step));
  assert.deepEqual(steps.filter((step) => !step.startsWith('file:')), ['marker', 'backup', 'begin', 'switch']);
  assert.equal(steps.length, 8);

  for (const [index, name] of steps.entries()) {
    const dir = scratch();
    cpSync(template, dir, { recursive: true });
    const statePath = join(dir, 'devices.json');
    let seen = 0;
    await assert.rejects(run(dir, () => { if (seen++ === index) throw new Error('power cut'); }), /power cut/, name);
    // Before the marker exists nothing was touched, so starting is still fine; afterwards neither token may start JARVIS.
    if (index === 0) assert.doesNotThrow(() => settleRotation(statePath, OLD));
    else { assert.throws(() => settleRotation(statePath, OLD), /interrupted/); assert.throws(() => settleRotation(statePath, NEW), /interrupted/); }
    if (index > 0) await assert.rejects(rotateOwnerToken({ statePath, oldToken: OLD, newToken: `${NEW}-other`, config: NO_DATABASES, env: envFor(dir) }), /different pair of tokens/);
    await run(dir);
    assertRotated(statePath, chat);
    assert.throws(() => settleRotation(statePath, OLD), /still holds a different value/);
    assert.equal(rotationAwaitsSwitch(statePath, NEW), true);
    settleRotation(statePath, NEW);
    settleRotation(statePath, NEW);
    assert.equal(readdirSync(dir).filter((file) => file.startsWith('before-token-rotation-')).length, 1, 'one complete copy, no partial ones');
  }
});

test('refuses before any change: wrong token, damaged file, unknown encrypted file, remote vector store, unreachable mirror', async () => {
  const dir = scratch();
  const { statePath } = await seedInstall(dir);
  const base: RotationOptions = { statePath, oldToken: OLD, newToken: NEW, config: NO_DATABASES, env: envFor(dir) };
  const before = readFileSync(`${statePath}.studio`);
  await assert.rejects(rotateOwnerToken({ ...base, oldToken: `${OLD}-wrong` }), /cannot open/);
  await assert.rejects(rotateOwnerToken({ ...base, newToken: OLD }), /must differ/);
  await assert.rejects(rotateOwnerToken({ ...base, newToken: 'short' }), /32-256/);
  await assert.rejects(rotateOwnerToken({ ...base, env: { ...base.env, JARVIS_RAG_STORE: 'qdrant' } }), /remote vector store/);
  await assert.rejects(rotateOwnerToken({ ...base, config: { ...NO_DATABASES, mongoUri: `mongodb://127.0.0.1:${await freePort()}/` } }), /mongo mirror is configured but not reachable/);
  writeFileSync(`${statePath}.new-store`, sealFile(SOCIAL_CODEC as FileCodec, Buffer.from('{}'), OLD));
  await assert.rejects(rotateOwnerToken(base), /not known to this tool: devices\.json\.new-store/);
  rmSync(`${statePath}.new-store`);
  writeFileSync(`${statePath}.tasks`, 'damaged');
  await assert.rejects(rotateOwnerToken(base), /cannot open: devices\.json\.tasks/);
  assert.deepEqual(readFileSync(`${statePath}.studio`), before);
  assert.doesNotThrow(() => settleRotation(statePath, OLD));
});

test('command line: checks by default, then switches .env without printing a token; the old token no longer signs in', async () => {
  const dir = scratch();
  const state = join(dir, 'data');
  mkdirSync(state);
  const { statePath, chat } = await seedInstall(state);
  const port = await freePort();
  const envFile = join(dir, '.env');
  writeFileSync(envFile, `# settings\r\nPORT=${port}\r\nJARVIS_OWNER_CONTROL_TOKEN=${OLD}\r\nJARVIS_DEVICE_STATE_PATH=${statePath.replace(/\\/g, '/')}\r\nOTHER=kept\r\n`);
  // Asynchronous, because the server in this process has to answer while the tool runs.
  const cli = (...args: string[]) => {
    const { JARVIS_OWNER_CONTROL_TOKEN: _token, JARVIS_POSTGRES_URL: _pg, JARVIS_MYSQL_URL: _my, MONGODB_URI: _mo, ...clean } = process.env;
    return new Promise<{ status: number; stdout: string; stderr: string }>((done) => { execFile(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, resolve('src/ops/rotateOwnerTokenCli.ts'), ...args], { cwd: dir, encoding: 'utf8', env: { ...clean, LOCALAPPDATA: join(state, 'appdata') } }, (error, stdout, stderr) => done({ status: error ? Number(error.code ?? 1) : 0, stdout, stderr })); });
  };
  const dry = await cli();
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /"encryptedItems":4/);
  assert.match(readFileSync(envFile, 'utf8'), new RegExp(OLD));

  const applied = await cli('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const content = readFileSync(envFile, 'utf8');
  const token = /^JARVIS_OWNER_CONTROL_TOKEN=([0-9a-f]{64})\r$/m.exec(content)?.[1];
  assert.ok(token, 'a new random token was written');
  assert.ok(!content.includes('_NEXT') && !content.includes(OLD) && content.includes('OTHER=kept\r\n') && content.startsWith('# settings\r\n'));
  for (const output of [dry, applied]) assert.ok(!`${output.stdout}${output.stderr}`.includes(token) && !`${output.stdout}${output.stderr}`.includes(OLD));
  assert.ok(new StudioStore(`${statePath}.studio`, token).get(chat));
  assert.equal(existsSync(join(state, 'owner-token-rotation.json')), false);

  const previous = process.env.JARVIS_OWNER_CONTROL_TOKEN;
  process.env.JARVIS_OWNER_CONTROL_TOKEN = token;
  const server = new JarvisServer(port, join(state, 'audit.log'), statePath);
  try {
    await server.start();
    const login = (ownerToken: string) => fetch(`http://127.0.0.1:${port}/api/owner/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ownerToken }) });
    assert.equal((await login(OLD)).status, 401);
    assert.equal((await login(token)).status, 201);
    const refused = await cli('--apply');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /JARVIS is running/);
  } finally {
    await server.stop().catch(() => undefined);
    if (previous === undefined) delete process.env.JARVIS_OWNER_CONTROL_TOKEN; else process.env.JARVIS_OWNER_CONTROL_TOKEN = previous;
  }
});

test('a core counts as stopped only when its name does not exist or the connection is refused', async () => {
  const listen = (server: Server) => new Promise<string>((done) => { server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/status`)); });
  const refusing = createServer((_req, res) => { res.writeHead(403); res.end('{}'); });
  const hanging = createServer(() => { /* accepts the request and never answers */ });
  const dropping = createServer((req) => { req.socket.destroy(); });
  try {
    assert.equal(await signOfLife(await listen(refusing)), 'HTTP 403', 'the edge listener refuses strangers, which still proves it runs');
    assert.equal(await signOfLife(await listen(hanging), 300), 'TimeoutError');
    assert.ok(await signOfLife(await listen(dropping)));
    assert.equal(await signOfLife(`http://127.0.0.1:${await freePort()}/api/status`), undefined);
    assert.equal(await signOfLife('http://no-such-core.invalid:3000/api/status', 30_000), undefined);
  } finally { for (const server of [refusing, hanging, dropping]) { server.closeAllConnections(); server.close(); } }
  // The address asked in a container has to be the service and edge port of the compose file.
  const compose = readFileSync('deploy/oracle/compose.yaml', 'utf8');
  assert.match(compose, /^ {2}jarvis:$/m);
  assert.match(compose, /^ {6}JARVIS_EDGE_PORT: "3000"$/m);
  assert.match(readFileSync('src/ops/rotateOwnerTokenCli.ts', 'utf8'), /'http:\/\/jarvis:3000\/api\/status'/);
  assert.match(readFileSync('deploy/oracle/README.md', 'utf8'), /docker compose stop jarvis &&\r?\ndocker compose run --rm --no-deps jarvis node dist\/ops\/rotateOwnerTokenCli\.js/);
});

test('replacing the settings file keeps its owner-only access rules', { skip: process.platform !== 'win32' && 'Windows access rules' }, () => {
  const dir = scratch();
  const path = join(dir, '.env');
  const plain = join(dir, 'plain.env');
  const icacls = (file: string, ...args: string[]) => execFileSync('icacls.exe', [file, ...args], { encoding: 'utf8' }).replaceAll(file, '').trim();
  writeFileSync(path, 'A=1');
  writeFileSync(plain, 'A=1');
  // The rule deploy/local/install.ps1 sets.
  icacls(path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(F)`);
  // Where new files start with rules of their own (CI), that command leaves SYSTEM and Administrators in place: remove them.
  icacls(path, '/remove:g', '*S-1-5-18', '*S-1-5-32-544');
  const rules = icacls(path);
  assert.equal(rules.match(/:\(/g)?.length, 1, `only the owner may open the file before the test: ${rules}`);
  // Who may do what, whether the rule is the file's own or inherited (Windows may record the same rule either way).
  const access = (file: string) => [...new Set(icacls(file).split('\n').map((line) => line.replace('(I)', '').trim()))].sort();
  const inherited = access(plain);
  assert.notDeepEqual(access(path), inherited);
  replaceSettingsFile(path, 'A=2');
  replaceSettingsFile(plain, 'A=2');
  assert.equal(readFileSync(path, 'utf8'), 'A=2');
  assert.equal(icacls(path), rules);
  assert.deepEqual(access(plain), inherited, 'an ordinary file gains and loses nobody');
  replaceSettingsFile(join(dir, 'new.env'), 'A=3');
  assert.deepEqual(readdirSync(dir).sort(), ['.env', 'new.env', 'plain.env']);
});

for (const sql of ['postgres', 'mysql'] as const) {
  test(`${sql} + MongoDB: mirror rows and mirrored files convert too, also after an interruption`, { skip: needs(sql, 'mongo') }, async () => {
    const db = await openTestDatabases(sql, OLD);
    try {
      const dir = scratch();
      const { statePath, chat } = await seedInstall(dir);
      const studio = new StudioStore(`${statePath}.studio`, OLD);
      await db.relational.upsertConversation(studio.get(chat)!);
      await db.relational.upsertApproval({ id: 'a1', queue: 'q', itemId: 'i', status: 'approved', summary: 'approval text', createdAt: 1 });
      await db.relational.upsertApproval({ id: 'a2', queue: 'q', itemId: 'i', status: 'approved', createdAt: 1 });
      await db.relational.upsertCapture({ id: 'c1', status: 'approved', receivedAt: 'x', prompt: 'capture text' });
      await db.relational.putFile('devices.json.studio', readFileSync(`${statePath}.studio`), 1);
      await db.relational.putFile('devices.json.episodes', (() => { new EpisodeStore(join(dir, 'other'), OLD).setAllowAssistantContentInExport(true); return readFileSync(join(dir, 'other')); })(), 1); // exists only in the mirror
      await db.relational.putFile('devices.json', readFileSync(statePath), 1);
      await db.mongo.put('memory_items', 'only-in-mongo', { status: 'approved', createdAt: 1, version: '1' }, { content: 'only copy' });
      await db.mongo.put('batches', randomUUID(), { status: 'applied', createdAt: 1, version: '1' }, { items: [] });

      const options: RotationOptions = { statePath, oldToken: OLD, newToken: NEW, config: db.config, env: envFor(dir) };
      for (const stopAt of [`row:${sql}`, `blob:${sql}`, 'row:mongo']) {
        let seen = 0;
        await assert.rejects(rotateOwnerToken({ ...options, onStep: (step) => { if (step === stopAt && ++seen === 2) throw new Error('power cut'); } }), /power cut/, stopAt);
        assert.throws(() => settleRotation(statePath, OLD), /interrupted/);
      }
      // A core that is still running writes with the old token behind the conversion: the final check has to notice it.
      await assert.rejects(rotateOwnerToken({ ...options, onStep: async (step) => { if (step === `verify:${sql}`) await db.relational.upsertApproval({ id: 'a1', queue: 'q', itemId: 'i', status: 'approved', summary: 'approval text', createdAt: 1 }); } }),
        /1 mirror row\(s\) do not open with the new token/);
      assert.throws(() => settleRotation(statePath, NEW), /interrupted/, 'the switch is not offered');
      const result = await rotateOwnerToken(options);
      assert.equal(readFileSync(join(result.backup, `mirror-${sql}.jsonl`), 'utf8').trim().split('\n').length, 7, '4 text values and 3 mirrored files');
      assertRotated(statePath, chat);

      const relational = sql === 'postgres' ? new PostgresStore(db.config.postgresUrl!, NEW) : new MySqlStore(db.config.mysqlUrl!, NEW);
      const mongo = new MongoDocStore(db.config.mongoUri!, db.config.mongoDb, NEW);
      await relational.connect();
      await mongo.connect();
      try {
        assert.equal((await relational.listConversations())[0]?.title, 'Rotated chat');
        assert.equal((await relational.listMessages(chat))[0]?.content, 'rotated message');
        assert.equal((await relational.listCaptures())[0]?.prompt, 'capture text');
        assert.deepEqual((await mongo.list('memory_items'))[0]?.content, { content: 'only copy' });
        writeFileSync(join(dir, 'from-mirror'), (await relational.getFile('devices.json.episodes'))!);
        assert.equal(new EpisodeStore(join(dir, 'from-mirror'), NEW).settings.allowAssistantContentInExport, true);
        assert.equal((await relational.getFile('devices.json'))!.toString(), '{"devices":[]}');
      } finally { await relational.close(); await mongo.close(); }
      await assert.rejects(db.relational.listConversations(), 'the old token no longer opens the mirror');
      await assert.rejects(db.mongo.list('memory_items'));

      // A row from an even older token stops a rotation unless the owner accepts leaving it.
      const foreign = new MongoDocStore(db.config.mongoUri!, db.config.mongoDb, `${OLD}-ancient`);
      await foreign.connect();
      await foreign.put('episodes', 'ancient', { createdAt: 1 }, {});
      await foreign.close();
      settleRotation(statePath, NEW);
      const again: RotationOptions = { ...options, oldToken: NEW, newToken: `${NEW}-third` };
      await assert.rejects(rotateOwnerToken(again), /1 mirror row\(s\) open with neither token/);
      assert.equal((await rotateOwnerToken({ ...again, leaveUnreadableRows: true })).unreadableRows, 1);
    } finally { await db.drop(); }
  });
}
