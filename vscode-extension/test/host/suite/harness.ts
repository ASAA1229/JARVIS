// Minimal in-host test harness (no mocha dependency).
export interface HostTest { name: string; fn: () => Promise<void> | void }
export const hostTests: HostTest[] = [];
export function hostTest(name: string, fn: HostTest['fn']): void { hostTests.push({ name, fn }); }
