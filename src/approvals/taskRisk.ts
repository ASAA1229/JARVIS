/**
 * Risk classification for task approvals in bulk. High and critical items are excluded from "Approve all"
 * by default. The classifier is deliberately conservative: when unsure, an item counts as high risk.
 */
import type { RiskLevel } from './queueRegistry.js';

/** Operations that are destructive, reveal secrets, build models, mint credentials or reach outside the sandbox. */
export const HIGH_RISK_OPERATIONS: ReadonlySet<string> = new Set([
  'file:delete', 'workspace:delete', 'workspace:root_add', 'workspace:root_remove', 'memory:delete',
  'gateway:site_create', 'gateway:site_update', 'gateway:site_revoke', 'gateway:site_reveal', 'ai:model_build',
  'terminal:run', 'device:self-revoke', 'schedule:create',
]);

const HIGH_RISK_PATTERN = /(delete|remove|reveal|secret|credential|password|token|key|revoke|wipe|format|uninstall|shutdown|enroll|model_build|install)/i;
const WORKSPACE_WRITES = new Set(['workspace:write', 'workspace:create', 'workspace:rename', 'workspace:apply_diff', 'file:write', 'file:edit', 'file:restore']);

export interface TaskRiskInput {
  operation: string;
  /** The policy gateway's tier (LOW / MEDIUM / HIGH / CRITICAL), when known. */
  riskTier?: string | undefined;
  parameters?: Record<string, unknown> | undefined;
  /** Approved workspace root names, when known. A write naming another root is treated as high risk. */
  approvedRoots?: readonly string[] | undefined;
}

export interface TaskRisk { level: RiskLevel; reasons: string[] }

export function classifyTaskRisk(input: TaskRiskInput): TaskRisk {
  const reasons: string[] = [];
  let level: RiskLevel = 'medium';
  const tier = input.riskTier?.toUpperCase();
  if (tier === 'LOW') level = 'low';
  if (tier === 'HIGH') { level = 'high'; reasons.push('Policy marks this operation HIGH risk.'); }
  if (tier === 'CRITICAL') { level = 'critical'; reasons.push('Policy marks this operation CRITICAL.'); }
  const op = String(input.operation ?? '');
  if (!op) { level = 'high'; reasons.push('Unknown operation.'); }
  if (HIGH_RISK_OPERATIONS.has(op) || (HIGH_RISK_PATTERN.test(op) && tier !== 'LOW')) {
    if (level !== 'critical') level = 'high';
    reasons.push('Destructive, credential, model-build or key operation.');
  }
  if (WORKSPACE_WRITES.has(op)) {
    const params = input.parameters ?? {};
    const root = typeof params['root'] === 'string' ? params['root'] : undefined;
    const target = typeof params['path'] === 'string' ? params['path'] : '';
    if (input.approvedRoots && root !== undefined && !input.approvedRoots.includes(root)) {
      level = 'high'; reasons.push('Writes outside the approved workspace roots.');
    }
    if (/(^|[\\/])\.\.([\\/]|$)/.test(target) || /^([a-zA-Z]:|[\\/])/.test(target)) {
      level = 'high'; reasons.push('Path leaves the workspace root.');
    }
    if (input.approvedRoots && root === undefined) { level = 'high'; reasons.push('Workspace root is not named.'); }
  }
  return { level, reasons: [...new Set(reasons)] };
}
