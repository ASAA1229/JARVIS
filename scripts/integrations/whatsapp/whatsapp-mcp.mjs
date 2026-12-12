#!/usr/bin/env node
/**
 * Self-hosted WhatsApp MCP (lharries/whatsapp-mcp) for JARVIS: reproducible setup and bridge launcher.
 *
 *   node scripts/integrations/whatsapp/whatsapp-mcp.mjs setup    clone the pinned commit, apply hardening.patch, build
 *   node scripts/integrations/whatsapp/whatsapp-mcp.mjs bridge   run the bridge in this terminal (shows the pairing QR)
 *   node scripts/integrations/whatsapp/whatsapp-mcp.mjs bridge --phone +<country code><number>
 *        also link by phone number: prints an 8-character pairing code to enter on the phone under
 *        Linked devices > Link a device > "Link with phone number instead" (the QR code still works too)
 *   node scripts/integrations/whatsapp/whatsapp-mcp.mjs paths    print the local paths JARVIS uses (no secrets)
 *
 * Everything lives under %LOCALAPPDATA%\JARVIS (never in the repository or a synced folder): the WhatsApp session keys
 * and message history are in the bridge's store\ folder, and the bridge's shared secret is in secrets\.
 * hardening.patch makes the bridge listen on 127.0.0.1 only, require the shared secret on every call, refuse
 * browser-originated requests, confine attachments to the outbox folder, stop logging message text, and adds
 * /api/status and /api/logout. Requires Go, a C compiler (CGO, for SQLite) and uv.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const UPSTREAM = { repository: 'https://github.com/lharries/whatsapp-mcp.git', commit: '7d6a06dcdce1f01dfb24f60e1030d5efba9f3b88' };
const HERE = dirname(fileURLToPath(import.meta.url));

export function whatsappPaths(env = process.env) {
  const base = join(env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'JARVIS');
  const root = env.JARVIS_WHATSAPP_MCP_DIR || join(base, 'integrations', 'whatsapp-mcp');
  return {
    root,
    bridgeDir: join(root, 'whatsapp-bridge'),
    bridgeExe: join(root, 'whatsapp-bridge', process.platform === 'win32' ? 'whatsapp-bridge.exe' : 'whatsapp-bridge'),
    serverDir: join(root, 'whatsapp-mcp-server'),
    tokenFile: env.JARVIS_WHATSAPP_TOKEN_FILE || join(base, 'secrets', 'whatsapp-bridge.token'),
    outboxDir: env.WHATSAPP_OUTBOX_DIR || join(base, 'whatsapp-outbox'),
    port: Number(env.WHATSAPP_BRIDGE_PORT || 38080),
  };
}

/** Find a tool on PATH or in the per-user winget package folders (new installs are not on PATH until a restart). */
function findTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of (process.env.PATH || '').split(delimiter)) if (dir && existsSync(join(dir, exe))) return join(dir, exe);
  const candidates = [join('C:\\Program Files', 'Go', 'bin', exe)];
  const packages = join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  if (existsSync(packages)) {
    for (const pkg of readdirSync(packages)) candidates.push(join(packages, pkg, exe), join(packages, pkg, 'mingw64', 'bin', exe));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`${cmd} ${args[0] ?? ''} failed (exit ${result.status})`);
}

/** Create the shared secret once; it never leaves %LOCALAPPDATA% and is never printed. */
export function ensureToken(paths = whatsappPaths()) {
  if (!existsSync(paths.tokenFile)) {
    mkdirSync(dirname(paths.tokenFile), { recursive: true });
    writeFileSync(paths.tokenFile, randomBytes(32).toString('base64url'), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { chmodSync(paths.tokenFile, 0o600); } catch { /* Windows: the file inherits the per-user profile ACL */ }
  }
  return readFileSync(paths.tokenFile, 'utf8').trim();
}

function setup() {
  const paths = whatsappPaths();
  const git = findTool('git'); const go = findTool('go'); const gcc = findTool('gcc'); const uv = findTool('uv');
  const missing = Object.entries({ git, go, gcc, uv }).filter(([, path]) => !path).map(([name]) => name);
  if (missing.length) throw new Error(`missing tools: ${missing.join(', ')} (install Go, a CGO C compiler and uv)`);
  if (!existsSync(paths.root)) {
    mkdirSync(dirname(paths.root), { recursive: true });
    run(git, ['clone', '--quiet', UPSTREAM.repository, paths.root]);
  }
  const patch = join(HERE, 'hardening.patch');
  const head = spawnSync(git, ['-C', paths.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const alreadyPatched = head === UPSTREAM.commit &&
    spawnSync(git, ['-C', paths.root, 'apply', '--reverse', '--check', '--whitespace=nowarn', patch], { stdio: 'ignore' }).status === 0;
  if (alreadyPatched) {
    console.log('Pinned commit with the current hardening patch is already in place.');
  } else {
    // Only tracked source files are reset; untracked data (store\ with the WhatsApp session, .venv) is never touched.
    run(git, ['-C', paths.root, 'fetch', '--quiet', 'origin']);
    run(git, ['-C', paths.root, 'checkout', '--quiet', '--force', UPSTREAM.commit]);
    run(git, ['-C', paths.root, 'apply', '--whitespace=nowarn', patch]);
  }
  const buildEnv = { ...process.env, CGO_ENABLED: '1', PATH: [dirname(go), dirname(gcc), process.env.PATH].join(delimiter) };
  run(go, ['build', '-o', paths.bridgeExe, '.'], { cwd: paths.bridgeDir, env: buildEnv });
  run(uv, ['sync', '--frozen'], { cwd: paths.serverDir });
  mkdirSync(paths.outboxDir, { recursive: true });
  ensureToken(paths);
  console.log(`WhatsApp MCP ready (pinned ${UPSTREAM.commit.slice(0, 7)} + JARVIS hardening). Next: node ${join('scripts', 'integrations', 'whatsapp', 'whatsapp-mcp.mjs')} bridge`);
}

/**
 * Validate a phone number for WhatsApp phone-number linking (same rules as the bridge): international format,
 * digits only after removing a leading +, spaces, dashes, dots and brackets; 7 to 15 digits; no leading 0.
 * Returns the digits, or null when no number was given. Throws with a plain-language reason otherwise.
 */
export function normalizePairPhone(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (!/^\+?[\d\s\-.()]+$/.test(text)) throw new Error('the phone number may contain only digits, a leading +, spaces and dashes');
  const digits = text.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) throw new Error('use the full international number with country code (7 to 15 digits)');
  if (digits.startsWith('0')) throw new Error('start with the country code (for example 91 for India), not 0');
  return digits;
}

/** Parse the bridge command's options: [--phone <number>] or [--phone=<number>]. */
export function parseBridgeArgs(args) {
  let phone = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--phone') { phone = args[i + 1] ?? ''; i += 1; }
    else if (arg.startsWith('--phone=')) phone = arg.slice('--phone='.length);
    else throw new Error(`unknown option ${arg} (usage: bridge [--phone +<country code><number>])`);
  }
  if (phone !== null && !String(phone).trim()) throw new Error('--phone needs a number, for example --phone +919876543210');
  return { phone: normalizePairPhone(phone) };
}

function bridge(args = []) {
  const { phone } = parseBridgeArgs(args);
  const paths = whatsappPaths();
  if (!existsSync(paths.bridgeExe)) throw new Error('bridge is not built; run the setup command first');
  mkdirSync(paths.outboxDir, { recursive: true });
  const env = { ...process.env, WHATSAPP_BRIDGE_TOKEN: ensureToken(paths), WHATSAPP_BRIDGE_PORT: String(paths.port), WHATSAPP_OUTBOX_DIR: paths.outboxDir };
  delete env.WHATSAPP_PAIR_PHONE;
  if (phone) env.WHATSAPP_PAIR_PHONE = phone;
  console.log('Starting the WhatsApp bridge on 127.0.0.1. On first run, scan the QR code with WhatsApp > Settings > Linked devices > Link a device.');
  if (phone) console.log(`A pairing code for the number ending ${phone.slice(-4)} will also be shown, to enter on that phone with "Link with phone number instead". If this computer is already linked, the number is not used.`);
  const child = spawn(paths.bridgeExe, [], { cwd: paths.bridgeDir, env, stdio: 'inherit' });
  child.on('exit', (code) => { process.exitCode = code ?? 0; });
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/').replace(/^\//, '')}` || process.argv[1]?.endsWith('whatsapp-mcp.mjs')) {
  const command = process.argv[2];
  try {
    if (command === 'setup') setup();
    else if (command === 'bridge') bridge(process.argv.slice(3));
    else if (command === 'paths') { const { root, bridgeDir, serverDir, outboxDir, port } = whatsappPaths(); console.log(JSON.stringify({ root, bridgeDir, serverDir, outboxDir, port }, null, 2)); }
    else { console.error('usage: whatsapp-mcp.mjs setup | bridge [--phone +<country code><number>] | paths'); process.exitCode = 2; }
  } catch (error) {
    console.error(`whatsapp-mcp: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
