#!/usr/bin/env node
/**
 * First owner device for a JARVIS server that has no local browser (the cloud VM container).
 * Run ON the JARVIS server while JARVIS is running, e.g.
 *
 *   docker compose exec jarvis npm run owner-bootstrap-link
 *
 * It asks the loopback listener for a bootstrap enrollment challenge, authorized by
 * JARVIS_OWNER_CONTROL_TOKEN (never printed), and prints a single-use link and QR code for
 * JARVIS_PUBLIC_URL/companion. Open it on the device that should become the first owner device and
 * choose "Enroll This Browser" before it expires (two minutes). The server only issues bootstrap
 * challenges while no device is enrolled; afterwards new devices are added from an owner device
 * (create enrollment -> phone scans -> owner approves with the authenticator code).
 */
import { existsSync } from 'node:fs';
import QRCode from 'qrcode';

if (existsSync('.env')) process.loadEnvFile('.env');
const token = process.env.JARVIS_OWNER_CONTROL_TOKEN;
const port = Number(process.env.PORT || 3000);
const publicUrl = (process.env.JARVIS_PUBLIC_URL || '').trim().replace(/\/+$/, '');

if (!token || token.length < 32) {
  console.error('JARVIS_OWNER_CONTROL_TOKEN is not configured; bootstrap enrollment is unavailable.');
  process.exit(1);
}
if (!/^https:\/\/[^/?#@]+$/.test(publicUrl)) {
  console.error('JARVIS_PUBLIC_URL must be the public https:// origin (for example https://jarvis.203-0-113-5.sslip.io).');
  process.exit(1);
}

let response;
try {
  response = await fetch(`http://127.0.0.1:${port}/api/enrollment/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-owner-control-token': token },
    body: '{}',
  });
} catch {
  console.error(`Could not reach JARVIS on 127.0.0.1:${port}. Is the jarvis container running?`);
  process.exit(1);
}
const payload = await response.json().catch(() => ({}));
if (!response.ok || typeof payload.challengeToken !== 'string') {
  console.error(`Bootstrap enrollment refused (HTTP ${response.status}): ${payload.error ?? 'unknown error'}`);
  process.exit(1);
}

const link = `${publicUrl}/companion#challenge=${encodeURIComponent(payload.challengeToken)}&expires=${Number(payload.expiresAt) || ''}`;
const seconds = Math.max(0, Math.round((Number(payload.expiresAt) - Date.now()) / 1000));
console.log(await QRCode.toString(link, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }));
console.log(`Single-use owner bootstrap link (expires in ${seconds} s; do not share it):`);
console.log(link);
