import { hostTests } from './harness';
import './extension.host';

export async function run(): Promise<void> {
  let failed = 0;
  for (const t of hostTests) {
    try { await t.fn(); console.log(`  ok   ${t.name}`); }
    catch (error) { failed++; console.error(`  FAIL ${t.name}\n       ${(error as Error).message}`); }
  }
  console.log(`host tests: ${hostTests.length - failed} passed, ${failed} failed, ${hostTests.length} total`);
  if (failed) throw new Error(`${failed} extension-host test(s) failed`);
}
