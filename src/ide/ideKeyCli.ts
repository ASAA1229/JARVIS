/**
 * Owner CLI for IDE keys (local machine).
 *   npm run ide-key -- create <name> [--rpm 60] [--device <owner-device-id>]
 *   npm run ide-key -- list
 *   npm run ide-key -- revoke <name|id>
 * Keys created here have no owner device unless --device is given, so memory/document retrieval needs a
 * device-bound key: create it from JARVIS Studio (Learning page) to bind it to your owner device automatically.
 */
import { loadLocalEnvironmentFile } from '../config/runtimeConfig.js';
import { IdeKeyStore } from './ideKeys.js';

loadLocalEnvironmentFile();
const store = new IdeKeyStore(process.env.JARVIS_IDE_KEYS_PATH || './data/ide-keys.json');
const [command, target, ...rest] = process.argv.slice(2);
const option = (flag: string) => { const index = rest.indexOf(flag); return index >= 0 ? rest[index + 1] : undefined; };
try {
  if (command === 'create' && target) {
    const rpm = option('--rpm');
    const device = option('--device');
    const { key, ideKey } = store.create(target, { ...(rpm ? { requestsPerMinute: Number(rpm) } : {}), ...(device ? { ownerDeviceId: device } : {}) });
    console.log(`Created IDE key "${key.name}" (id ${key.id}); scope ${key.scope}, ${key.requestsPerMinute}/min${key.ownerDeviceId ? ', device-bound' : ', no owner device (episodes and standards only)'}.`);
    console.log('\nIDE key (shown once; paste it into VS Code via "JARVIS: Set IDE key"):\n');
    console.log(ideKey);
  } else if (command === 'list') {
    const keys = store.list();
    if (!keys.length) console.log('No IDE keys yet. Create one with: npm run ide-key -- create <name>');
    for (const key of keys) {
      console.log(`${key.id}  ${key.name.padEnd(24)} ${key.revokedAt ? 'REVOKED ' + key.revokedAt : 'active'}  ${key.requestsPerMinute}/min  accepted ${key.usage.accepted}  rejected ${key.usage.rejected}`);
    }
  } else if (command === 'revoke' && target) {
    const key = store.revoke(target);
    console.log(`Revoked "${key.name}" (id ${key.id}). A running server rejects it on the next request.`);
  } else {
    console.log('Usage:\n  npm run ide-key -- create <name> [--rpm N] [--device <id>]\n  npm run ide-key -- list\n  npm run ide-key -- revoke <name|id>');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'IDE key command failed.');
  process.exitCode = 1;
}
