/**
 * Integration hub: routes policy-approved operations to the adapter that owns them ("whatsapp:send_message" ->
 * the "whatsapp" adapter) and combines the static registry with each adapter's live, verified status.
 * Adapters are independent: one failing or missing adapter never affects another.
 */
import { VerificationOutcome, type ExecutionResult } from '../core/types.js';
import { INTEGRATIONS } from './catalog.js';
import type { IntegrationAdapter, IntegrationDescriptor, IntegrationStatus } from './types.js';

export interface IntegrationView extends IntegrationDescriptor {
  /** Live connection state from the adapter; absent for integrations without an adapter. */
  readonly connection?: IntegrationStatus;
}

const STATUS_TIMEOUT_MS = 6000;

export class IntegrationHub {
  private readonly adapters = new Map<string, IntegrationAdapter>();

  register(adapter: IntegrationAdapter): void {
    if (this.adapters.has(adapter.id)) throw new Error(`Integration adapter ${adapter.id} is already registered.`);
    this.adapters.set(adapter.id, adapter);
  }

  owns(operation: string): boolean {
    return this.adapters.has(operation.split(':', 1)[0] ?? '');
  }

  async execute(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal): Promise<ExecutionResult> {
    const adapter = this.adapters.get(operation.split(':', 1)[0] ?? '');
    if (!adapter) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'No integration adapter handles this operation.', evidence: { operation } };
    }
    try {
      return await adapter.execute(operation, parameters, signal);
    } catch {
      return { success: false, outcome: VerificationOutcome.UNCERTAIN, error: `The ${adapter.id} integration failed unexpectedly; the outcome is unknown.`, evidence: { operation, integration: adapter.id } };
    }
  }

  private async statusOf(adapter: IntegrationAdapter): Promise<IntegrationStatus> {
    const timeout = new Promise<IntegrationStatus>((resolve) => {
      setTimeout(() => resolve({ state: 'error', detail: 'Status check timed out.', checkedAt: Date.now() }), STATUS_TIMEOUT_MS).unref?.();
    });
    return Promise.race([adapter.status().catch((): IntegrationStatus => ({ state: 'error', detail: 'Status check failed.', checkedAt: Date.now() })), timeout]);
  }

  /** The registry with live status, checked in parallel. */
  async list(): Promise<IntegrationView[]> {
    return Promise.all(INTEGRATIONS.map(async (entry) => {
      const adapter = this.adapters.get(entry.id);
      return adapter ? { ...entry, connection: await this.statusOf(adapter) } : entry;
    }));
  }

  async close(): Promise<void> {
    await Promise.all([...this.adapters.values()].map((adapter) => adapter.close().catch(() => undefined)));
  }
}
