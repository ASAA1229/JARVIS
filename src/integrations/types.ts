/**
 * Universal application integration contracts.
 *
 * An integration adapter connects JARVIS to one application or service through whatever mechanism that application
 * really supports (official API, MCP server, local API, browser or desktop automation, OS facilities, a phone
 * companion). Adapters never decide whether an action is allowed: every operation they expose is declared in the
 * policy tool registry and runs only through the PolicyGateway (default deny, approval for consequential actions,
 * tamper-evident audit). Adapters report connection state they have verified, never assumed state.
 */
import type { ExecutionResult } from '../core/types.js';

export type IntegrationCategory =
  | 'communication' | 'email-productivity' | 'social' | 'browser-internet' | 'files-media'
  | 'device-communication' | 'entertainment' | 'system';

export type IntegrationMethod =
  | 'official-api' | 'oauth2' | 'mcp' | 'webhook' | 'local-api' | 'browser-automation' | 'desktop-gui'
  | 'android-companion' | 'ios' | 'filesystem' | 'os' | 'mailto-handoff' | 'none';

export type IntegrationPlatform = 'windows' | 'linux' | 'macos' | 'android' | 'ios' | 'web';

/** implemented: code exists and is tested; partial: some operations only; planned: designed, no code; blocked: no
 * acceptable integration path exists today (platform or vendor restriction). */
export type ImplementationStatus = 'implemented' | 'partial' | 'planned' | 'blocked';

/** Testing evidence, separate from implementation: 'live' means verified against the real service with a real account. */
export type TestingStatus = 'untested' | 'unit' | 'integration' | 'live';

/** Verified connection state. 'connected' is only reported after the adapter confirmed it with the service. */
export type ConnectionState = 'not_configured' | 'not_running' | 'awaiting_authentication' | 'connected' | 'error';

/** read: no side effects outside JARVIS; write: changes local state; consequential: visible to others or irreversible. */
export type OperationImpact = 'read' | 'write' | 'consequential';

export interface IntegrationOperation {
  /** Policy tool-registry operation id, e.g. "whatsapp:send_message". */
  readonly operation: string;
  readonly description: string;
  readonly impact: OperationImpact;
}

export interface IntegrationDescriptor {
  readonly id: string;
  readonly name: string;
  readonly category: IntegrationCategory;
  readonly platforms: readonly IntegrationPlatform[];
  /** Preferred method first; alternatives follow. */
  readonly methods: readonly IntegrationMethod[];
  readonly status: ImplementationStatus;
  readonly testing: TestingStatus;
  readonly operations: readonly IntegrationOperation[];
  /** What the owner must grant (account scopes, OS permissions). */
  readonly permissions: readonly string[];
  readonly limitations: readonly string[];
  readonly remainingWork: readonly string[];
}

export interface IntegrationStatus {
  readonly state: ConnectionState;
  /** Short, non-sensitive explanation; never contains credentials, tokens, phone numbers or message content. */
  readonly detail: string;
  readonly checkedAt: number;
}

export interface IntegrationAdapter {
  readonly id: string;
  /** Verify and report the live connection state. Must not throw. */
  status(signal?: AbortSignal): Promise<IntegrationStatus>;
  /** Run one operation already authorized by the PolicyGateway. Must validate its own parameters. */
  execute(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal): Promise<ExecutionResult>;
  /** Release local resources (child processes, sockets). Does not unlink accounts. */
  close(): Promise<void>;
}
