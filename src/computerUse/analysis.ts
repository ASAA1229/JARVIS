/**
 * Pure computer-use logic: parameter validation, target resolution, change
 * detection and expectation checks. Nothing here touches the screen, so every
 * rule is unit-tested without Windows.
 */
import { isPaymentTarget } from '../policy/exclusions.js';
import { ActionExpectation, ChangeAssessment, Rect, ResolvedTarget, ScreenElement, ScreenObservation, TargetSelector, TextLine } from './types.js';

export const FINGERPRINT_SIZE = 32;
/** Mean-gray difference (0-255) above which a thumbnail cell counts as changed. A blinking caret stays below it. */
export const CELL_CHANGE_THRESHOLD = 12;
const MAX_TEXT = 120;
const PROCESS_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Element types a person would normally click; preferred when a name matches several elements. */
const CLICKABLE_TYPES = new Set(['button', 'menuitem', 'hyperlink', 'listitem', 'tabitem', 'checkbox', 'radiobutton', 'treeitem', 'splitbutton', 'combobox', 'edit', 'dataitem']);

export class ComputerUseInputError extends Error {}

function fail(message: string): never {
  throw new ComputerUseInputError(message);
}

function plainText(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001F\u007F]/.test(value)) {
    fail(`${field} must be 1-${max} printable characters.`);
  }
  return value.trim();
}

export function validateExpectProcess(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !PROCESS_PATTERN.test(value)) fail('expectProcess must be a plain process name.');
  return value.replace(/\.exe$/i, '');
}

export function validatePoint(x: unknown, y: unknown): { x: number; y: number } {
  // Virtual-screen coordinates can be negative on monitors left of / above the primary one.
  if (!Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x as number) > 32_000 || Math.abs(y as number) > 32_000) {
    fail('x and y must be integer screen coordinates taken from an observation.');
  }
  return { x: x as number, y: y as number };
}

export function validateSelector(raw: Record<string, unknown>): TargetSelector {
  const selector: TargetSelector = {};
  if (raw.name !== undefined) selector.name = plainText(raw.name, 'name');
  if (raw.automationId !== undefined) selector.automationId = plainText(raw.automationId, 'automationId');
  if (raw.controlType !== undefined) {
    if (typeof raw.controlType !== 'string' || !/^[A-Za-z]{2,32}$/.test(raw.controlType)) fail('controlType must be a UI Automation type such as Button or Edit.');
    selector.controlType = raw.controlType;
  }
  if (raw.text !== undefined) selector.text = plainText(raw.text, 'text');
  if (raw.index !== undefined) {
    if (!Number.isInteger(raw.index) || (raw.index as number) < 1 || (raw.index as number) > 50) fail('index must be an integer from 1 to 50.');
    selector.index = raw.index as number;
  }
  if (!selector.name && !selector.automationId && !selector.text) fail('Name the target by name, automationId or visible text.');
  for (const label of [selector.name, selector.text, selector.automationId]) {
    if (label && isPaymentTarget(label)) fail('JARVIS policy blocks interaction with financial/payment controls.');
  }
  return selector;
}

export function validateExpectation(raw: unknown): ActionExpectation | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('expect must be an object.');
  const allowed = ['titleContains', 'elementVisible', 'elementGone', 'focusedName', 'textVisible'] as const;
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!(allowed as readonly string[]).includes(key)) fail(`Unsupported expectation '${key}'.`);
  const expectation: ActionExpectation = {};
  for (const key of allowed) if (input[key] !== undefined) expectation[key] = plainText(input[key], `expect.${key}`);
  if (!Object.keys(expectation).length) fail('expect must name at least one condition.');
  return expectation;
}

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
const center = (r: Rect) => ({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
const readingOrder = (a: Rect, b: Rect) => (Math.abs(a.y - b.y) > 8 ? a.y - b.y : a.x - b.x);

export function rectContains(r: Rect, p: { x: number; y: number }): boolean {
  return p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
}

function union(rects: Rect[]): Rect {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

export type Resolution =
  | { ok: true; target: ResolvedTarget; candidates: number }
  | { ok: false; reason: 'not_found' | 'ambiguous' | 'disabled' | 'blocked'; message: string; candidates: string[]; needsText?: boolean };

function pick<T extends { bounds: Rect }>(matches: T[], index: number | undefined): T | 'ambiguous' | undefined {
  const sorted = [...matches].sort((a, b) => readingOrder(a.bounds, b.bounds));
  if (index !== undefined) return sorted[index - 1];
  return sorted.length === 1 ? sorted[0] : 'ambiguous';
}

function describe(element: ScreenElement): string {
  return `${element.controlType} "${element.name || element.automationId}" at ${center(element.bounds).x},${center(element.bounds).y}`;
}

function matchElements(elements: ScreenElement[], selector: TargetSelector, window: Rect): ScreenElement[] {
  // Only controls whose centre is inside the visible window can be clicked safely.
  let matches = elements.filter((e) => e.bounds.width > 0 && e.bounds.height > 0 && rectContains(window, center(e.bounds)));
  if (selector.controlType) matches = matches.filter((e) => norm(e.controlType) === norm(selector.controlType!));
  if (selector.automationId) return matches.filter((e) => e.automationId === selector.automationId);
  if (!selector.name) return [];
  const wanted = norm(selector.name);
  const exact = matches.filter((e) => norm(e.name) === wanted);
  if (exact.length) return exact;
  // Contains-matching only for meaningful labels, so "OK" never matches "Look".
  return wanted.length >= 3 ? matches.filter((e) => norm(e.name).includes(wanted)) : [];
}

/** Locate the words of `text` inside OCR lines, returning one box per occurrence. */
export function findText(lines: TextLine[], text: string): Array<{ label: string; bounds: Rect }> {
  // Words compare exactly once punctuation is stripped, so "OK" never matches "Look" but "Save," matches "save".
  const bare = (value: string) => norm(value).replace(/[^\p{L}\p{N}]/gu, '');
  const wanted = norm(text).split(' ').map(bare).filter(Boolean);
  const found: Array<{ label: string; bounds: Rect }> = [];
  if (!wanted.length) return found;
  for (const line of lines) {
    const words = line.words.map((w) => bare(w.text));
    for (let i = 0; i + wanted.length <= words.length; i++) {
      const hit = wanted.every((w, k) => words[i + k] === w);
      if (hit) found.push({ label: line.text, bounds: union(line.words.slice(i, i + wanted.length).map((w) => w.bounds)) });
    }
  }
  return found;
}

/**
 * Resolve a selector against one observation. Semantic UI Automation matches win;
 * OCR text is the fallback for controls that are not exposed to accessibility.
 * Several equally good matches are never guessed between: the caller gets the
 * candidates and must add `index` or a more specific selector.
 */
export function resolveTarget(observation: ScreenObservation, selector: TargetSelector): Resolution {
  const semantic = matchElements(observation.elements, selector, observation.window.bounds);
  if (semantic.length) {
    const enabled = semantic.filter((e) => e.enabled);
    if (!enabled.length) return { ok: false, reason: 'disabled', message: 'The matching control is disabled.', candidates: semantic.slice(0, 5).map(describe) };
    const clickable = enabled.filter((e) => CLICKABLE_TYPES.has(norm(e.controlType)));
    const pool = selector.controlType || clickable.length === 0 ? enabled : clickable;
    const chosen = pick(pool, selector.index);
    if (chosen === 'ambiguous') {
      return { ok: false, reason: 'ambiguous', message: `${pool.length} controls match; add index (1-${pool.length}) or a more specific name.`, candidates: pool.slice(0, 5).map(describe) };
    }
    if (!chosen) return { ok: false, reason: 'not_found', message: `index ${selector.index} is past the ${pool.length} matching controls.`, candidates: pool.slice(0, 5).map(describe) };
    if (isPaymentTarget(chosen.name)) return { ok: false, reason: 'blocked', message: 'JARVIS policy blocks interaction with financial/payment controls.', candidates: [] };
    return { ok: true, candidates: pool.length, target: { source: 'uia', label: chosen.name || chosen.automationId, point: center(chosen.bounds), bounds: chosen.bounds, element: chosen } };
  }
  const text = selector.text ?? (selector.automationId ? undefined : selector.name);
  if (!text) return { ok: false, reason: 'not_found', message: 'No accessible control has that automationId.', candidates: [] };
  if (!observation.text) return { ok: false, reason: 'not_found', message: 'No accessible control matches; visible text has not been read yet.', candidates: [], needsText: true };
  const hits = findText(observation.text, text).filter((h) => rectContains(observation.window.bounds, center(h.bounds)));
  if (!hits.length) return { ok: false, reason: 'not_found', message: `Nothing named or showing "${text}" was found in the ${observation.window.process} window.`, candidates: [] };
  const chosen = pick(hits, selector.index);
  if (chosen === 'ambiguous') {
    return { ok: false, reason: 'ambiguous', message: `"${text}" appears ${hits.length} times; add index (1-${hits.length}).`, candidates: hits.slice(0, 5).map((h) => `"${h.label}" at ${center(h.bounds).x},${center(h.bounds).y}`) };
  }
  if (!chosen) return { ok: false, reason: 'not_found', message: `index ${selector.index} is past the ${hits.length} text matches.`, candidates: [] };
  if (isPaymentTarget(chosen.label)) return { ok: false, reason: 'blocked', message: 'JARVIS policy blocks interaction with financial/payment controls.', candidates: [] };
  return { ok: true, candidates: hits.length, target: { source: 'ocr', label: chosen.label, point: center(chosen.bounds), bounds: chosen.bounds } };
}

/** Compare two thumbnails; returns changed-cell count and their box in screen space. */
export function diffFingerprints(before: string, after: string, window: Rect): { changedCells: number; region?: Rect } {
  const a = Buffer.from(before, 'base64');
  const b = Buffer.from(after, 'base64');
  const cells = FINGERPRINT_SIZE * FINGERPRINT_SIZE;
  if (a.length !== cells || b.length !== cells) return { changedCells: cells, region: window };
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1, changed = 0;
  for (let i = 0; i < cells; i++) {
    if (Math.abs(a[i] - b[i]) <= CELL_CHANGE_THRESHOLD) continue;
    changed++;
    const cx = i % FINGERPRINT_SIZE, cy = Math.floor(i / FINGERPRINT_SIZE);
    minX = Math.min(minX, cx); minY = Math.min(minY, cy); maxX = Math.max(maxX, cx); maxY = Math.max(maxY, cy);
  }
  if (!changed) return { changedCells: 0 };
  const cw = window.width / FINGERPRINT_SIZE, ch = window.height / FINGERPRINT_SIZE;
  return {
    changedCells: changed,
    region: { x: Math.round(window.x + minX * cw), y: Math.round(window.y + minY * ch), width: Math.round((maxX - minX + 1) * cw), height: Math.round((maxY - minY + 1) * ch) },
  };
}

const elementKey = (e: ScreenElement) => `${e.controlType}|${e.name}|${e.automationId}`;

/** What visibly changed between two observations of the same window. */
export function assessChange(before: ScreenObservation, after: ScreenObservation): ChangeAssessment {
  const signals: string[] = [];
  if (before.window.pid !== after.window.pid) signals.push('foreground_window');
  if (before.window.title !== after.window.title) signals.push('title');
  const r1 = before.window.bounds, r2 = after.window.bounds;
  const sameBounds = r1.x === r2.x && r1.y === r2.y && r1.width === r2.width && r1.height === r2.height;
  if (!sameBounds) signals.push('window_bounds');
  const f1 = before.focused, f2 = after.focused;
  if ((f1?.name ?? '') !== (f2?.name ?? '') || (f1?.automationId ?? '') !== (f2?.automationId ?? '') || (f1?.controlType ?? '') !== (f2?.controlType ?? '')) signals.push('focus');
  const k1 = new Set(before.elements.map(elementKey));
  const k2 = new Set(after.elements.map(elementKey));
  const elementDelta = [...k1].filter((k) => !k2.has(k)).length + [...k2].filter((k) => !k1.has(k)).length;
  if (elementDelta > 0) signals.push('elements');
  const pixels = sameBounds ? diffFingerprints(before.fingerprint, after.fingerprint, after.window.bounds) : { changedCells: FINGERPRINT_SIZE * FINGERPRINT_SIZE, region: after.window.bounds };
  if (pixels.changedCells > 0) signals.push('pixels');
  return { changed: signals.length > 0, signals, changedCells: pixels.changedCells, ...(pixels.region ? { changedRegion: pixels.region } : {}) };
}

/** Check every stated condition against the after-observation; returns the unmet ones. */
export function unmetExpectations(after: ScreenObservation, expectation: ActionExpectation): string[] {
  const unmet: string[] = [];
  const names = after.elements.map((e) => norm(e.name));
  if (expectation.titleContains && !norm(after.window.title).includes(norm(expectation.titleContains))) unmet.push('titleContains');
  if (expectation.elementVisible && !names.some((n) => n.includes(norm(expectation.elementVisible!)))) unmet.push('elementVisible');
  if (expectation.elementGone && names.some((n) => n.includes(norm(expectation.elementGone!)))) unmet.push('elementGone');
  if (expectation.focusedName && !norm(after.focused?.name ?? '').includes(norm(expectation.focusedName))) unmet.push('focusedName');
  if (expectation.textVisible) {
    const seen = (after.text ?? []).some((line) => norm(line.text).includes(norm(expectation.textVisible!)));
    if (!seen) unmet.push('textVisible');
  }
  return unmet;
}

/** Cursor moved by the person (not by JARVIS) between steps: manual takeover. */
export function cursorMovedByUser(expected: { x: number; y: number } | undefined, observed: { x: number; y: number }, tolerance = 4): boolean {
  if (!expected) return false;
  return Math.abs(expected.x - observed.x) > tolerance || Math.abs(expected.y - observed.y) > tolerance;
}

/** Observation summary safe to return to the planner/HUD: no thumbnail bytes. */
export function summarizeObservation(observation: ScreenObservation, includeText: boolean): Record<string, unknown> {
  return {
    window: observation.window,
    monitorIndex: observation.monitorIndex,
    cursor: observation.cursor,
    focused: observation.focused,
    elements: observation.elements.map((e) => ({ ref: e.ref, name: e.name, controlType: e.controlType, automationId: e.automationId || undefined, enabled: e.enabled, focused: e.focused || undefined, password: e.password || undefined, bounds: e.bounds, center: center(e.bounds) })),
    elementsTruncated: observation.elementsTruncated,
    ...(includeText && observation.text ? { text: observation.text.map((l) => ({ text: l.text, bounds: l.bounds })) } : {}),
  };
}
