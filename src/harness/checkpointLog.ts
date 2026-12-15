/**
 * Checkpoint Log
 *
 * A checkpoint is stored as how the session's two lists changed since the one
 * before it, not as a copy of them. Each list (the model's transcript, the
 * AG-UI thread) is recorded as "keep the first N, then add these":
 *
 *   a normal step             keep is the old length
 *   a rewritten last message  keep is one less
 *   a rollback to turn start  keep is the length at turn start
 *
 * Loading a session folds its records in `seq` order. A store keeps the same
 * `save(snapshot)` / `load()` contract (./checkpoints.ts): it hands each
 * snapshot to a `CheckpointFolds`, stores the delta it gets back, and folds
 * its rows when asked for the session. A snapshot was the whole conversation
 * at every step of every turn, so a long run's storage grew with the square
 * of its length; a log grows with the conversation.
 *
 * Elements are compared and kept as their JSON text. A stored value that is a
 * plain array is a snapshot from before this format and reads as "keep
 * nothing, add all of it", so old rows need no rewrite.
 */

//@ declare-type ListDelta { keep: number, add: unknown[] }
/** One list's change: keep the first `keep` elements, then add `add`. */
export interface ListDelta<T = unknown> {
  keep: number;
  add: T[];
}

/** How one checkpoint changed the session's lists. */
export interface CheckpointDelta {
  transcript: ListDelta;
  thread: ListDelta;
}

/** A session's lists as they stand, each element as its JSON text. */
export interface FoldedLists {
  transcript: string[];
  thread: string[];
}

/** An element as its JSON text. */
//@ extern
function text(value: unknown): string {
  return JSON.stringify(value) ?? 'null';
}

/** A stored list value as a delta. An array is a pre-log snapshot: keep nothing, add it all. */
export function asListDelta(stored: unknown): ListDelta {
  if (Array.isArray(stored)) return { keep: 0, add: stored };
  const delta = stored as Partial<ListDelta> | null;
  if (
    !delta ||
    typeof delta !== 'object' ||
    !Number.isInteger(delta.keep) ||
    (delta.keep as number) < 0 ||
    !Array.isArray(delta.add)
  ) {
    throw new Error('Checkpoint record is neither a list nor a { keep, add } delta');
  }
  return { keep: delta.keep as number, add: delta.add };
}

/** `list` after `delta`. A delta that keeps more than there is means a record is missing. */
export function applyListDelta(list: readonly string[], delta: ListDelta): string[] {
  //@ verify
  //@ requires 0 <= delta.keep && delta.keep <= list.length
  if (delta.keep > list.length) {
    throw new Error(
      `Checkpoint log is missing a record: a delta keeps ${delta.keep} of ${list.length} elements`
    );
  }
  return [...list.slice(0, delta.keep), ...delta.add.map(text)];
}

/** The delta that turns one list into another, and the other as JSON text. */
export interface ListDiff {
  delta: ListDelta; //@ type ListDelta
  folded: string[];
}

/** The delta that turns `previous` into `next`, and `next` as JSON text. */
export function diffList(previous: readonly string[], next: readonly unknown[]): ListDiff {
  //@ verify
  const folded = next.map(text);
  const limit = Math.min(previous.length, folded.length);
  let keep = 0;
  while (keep < limit && previous[keep] === folded[keep]) keep++;
  return { delta: { keep, add: next.slice(keep) }, folded };
}

/** Fold stored records, oldest first, into the lists as they stand after the last. */
export function foldRecords(
  records: Iterable<{ transcript: unknown; thread: unknown }>
): FoldedLists {
  let transcript: string[] = [];
  let thread: string[] = [];
  for (const record of records) {
    transcript = applyListDelta(transcript, asListDelta(record.transcript));
    thread = applyListDelta(thread, asListDelta(record.thread));
  }
  return { transcript, thread };
}

/**
 * One list's elements as they stand, last to first, given its stored values
 * newest record first. Stops reading records once it has passed the start of
 * the list, so the tail of a long session costs its last record or two rather
 * than the whole log.
 */
export function* foldBackwards<T>(storedNewestFirst: Iterable<unknown>): Generator<T> {
  // Indices at or past `limit` were dropped by a later record.
  let limit: number | undefined;
  for (const stored of storedNewestFirst) {
    const delta = asListDelta(stored);
    const end = delta.keep + delta.add.length;
    const visible = limit === undefined ? end : Math.min(end, limit);
    for (let i = visible - 1; i >= delta.keep; i--) yield delta.add[i - delta.keep] as T;
    limit = limit === undefined ? delta.keep : Math.min(limit, delta.keep);
    if (limit === 0) return;
  }
}

/** Folded lists back as values. */
export function parseFolded<T>(list: readonly string[]): T[] {
  return list.map((element) => JSON.parse(element) as T);
}

interface CachedFold extends FoldedLists {
  seq: number;
}

/** How many sessions' folded lists are kept in memory between saves. */
const DEFAULT_FOLD_CACHE = 64;

/**
 * The folded lists of the sessions a store is saving, so a save compares the
 * new snapshot with memory rather than re-reading the session's rows. Each
 * entry is stamped with the `seq` it stands at; a store hands in the session's
 * last stored `seq`, and an entry that does not match it (another process
 * saved, or the entry was evicted) is rebuilt from the rows.
 */
export class CheckpointFolds {
  private readonly cache = new Map<string, CachedFold>();

  constructor(private readonly capacity = DEFAULT_FOLD_CACHE) {}

  /**
   * The delta to store for a snapshot about to be saved as `lastSeq + 1`.
   * `readRecords` is called only when the session is not in memory at `lastSeq`.
   */
  delta(
    sessionId: string,
    lastSeq: number,
    snapshot: { transcript: readonly unknown[]; thread: readonly unknown[] },
    readRecords: () => Iterable<{ transcript: unknown; thread: unknown }>
  ): CheckpointDelta {
    const cached = this.cache.get(sessionId);
    const current: FoldedLists =
      cached && cached.seq === lastSeq
        ? cached
        : lastSeq === 0
          ? { transcript: [], thread: [] }
          : foldRecords(readRecords());
    const transcript = diffList(current.transcript, snapshot.transcript);
    const thread = diffList(current.thread, snapshot.thread);
    this.remember(sessionId, {
      seq: lastSeq + 1,
      transcript: transcript.folded,
      thread: thread.folded,
    });
    return { transcript: transcript.delta, thread: thread.delta };
  }

  /** Forget a session: it was deleted, or its rows were replaced from elsewhere. */
  forget(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  private remember(sessionId: string, fold: CachedFold): void {
    // Re-inserted so the map's order is recency, and the oldest is evicted.
    this.cache.delete(sessionId);
    this.cache.set(sessionId, fold);
    if (this.cache.size > this.capacity) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}
