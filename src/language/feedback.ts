/**
 * Learning from accepted and rejected corrections. Pure in-memory logic with an optional persistence hook
 * (an EncryptedJsonFile satisfies PersistentSlot). Words are compared lowercase.
 */
export interface PersistentSlot<T> {
  read(): T | undefined;
  write(value: T): void;
}

export interface FeedbackData {
  version: 1;
  accepted: Record<string, Record<string, number>>;
  rejected: Record<string, Record<string, number>>;
  /** Words the owner said to leave alone. */
  kept: string[];
}

const MAX_ENTRIES = 5000;

function bump(map: Record<string, Record<string, number>>, from: string, to: string): void {
  const inner = (map[from] ??= {});
  inner[to] = (inner[to] ?? 0) + 1;
}

export class CorrectionFeedback {
  private data: FeedbackData = { version: 1, accepted: {}, rejected: {}, kept: [] };

  constructor(private readonly slot?: PersistentSlot<FeedbackData>) {
    const stored = slot?.read();
    if (stored?.version === 1) this.data = { version: 1, accepted: stored.accepted ?? {}, rejected: stored.rejected ?? {}, kept: stored.kept ?? [] };
  }

  private save(): void {
    if (Object.keys(this.data.accepted).length + Object.keys(this.data.rejected).length > MAX_ENTRIES) {
      // Drop the oldest-inserted entries rather than grow without bound.
      for (const key of Object.keys(this.data.rejected).slice(0, 500)) delete this.data.rejected[key];
      for (const key of Object.keys(this.data.accepted).slice(0, 500)) delete this.data.accepted[key];
    }
    this.slot?.write(this.data);
  }

  /** The owner accepted from -> to. */
  accept(from: string, to: string): void {
    const f = from.trim().toLowerCase();
    const t = to.trim();
    if (!f || !t || f === t.toLowerCase()) return;
    bump(this.data.accepted, f, t);
    const rejected = this.data.rejected[f];
    if (rejected) delete rejected[t];
    this.data.kept = this.data.kept.filter((word) => word !== f);
    this.save();
  }

  /** The owner rejected from -> to: never propose that pair again, and leave `from` alone from now on. */
  reject(from: string, to: string): void {
    const f = from.trim().toLowerCase();
    const t = to.trim();
    if (!f || !t) return;
    bump(this.data.rejected, f, t);
    const accepted = this.data.accepted[f];
    if (accepted) delete accepted[t];
    if (!this.data.kept.includes(f)) this.data.kept.push(f);
    this.save();
  }

  /** Best learned replacement for a word, if the owner has accepted one. */
  preferred(from: string): { to: string; count: number } | undefined {
    const accepted = this.data.accepted[from.toLowerCase()];
    if (!accepted) return undefined;
    let best: { to: string; count: number } | undefined;
    for (const [to, count] of Object.entries(accepted)) if (!best || count > best.count) best = { to, count };
    return best;
  }

  acceptedCount(from: string, to: string): number {
    return this.data.accepted[from.toLowerCase()]?.[to] ?? 0;
  }

  isRejected(from: string, to: string): boolean {
    return (this.data.rejected[from.toLowerCase()]?.[to] ?? 0) > 0;
  }

  /** True when the owner told us to leave this word alone. */
  isKept(word: string): boolean {
    return this.data.kept.includes(word.toLowerCase());
  }

  snapshot(): FeedbackData {
    return JSON.parse(JSON.stringify(this.data)) as FeedbackData;
  }
}
