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
/** A stored list value as a delta. An array is a pre-log snapshot: keep nothing, add it all. */
export declare function asListDelta(stored: unknown): ListDelta;
/** `list` after `delta`. A delta that keeps more than there is means a record is missing. */
export declare function applyListDelta(list: readonly string[], delta: ListDelta): string[];
/** The delta that turns one list into another, and the other as JSON text. */
export interface ListDiff {
    delta: ListDelta;
    folded: string[];
}
/** The delta that turns `previous` into `next`, and `next` as JSON text. */
export declare function diffList(previous: readonly string[], next: readonly unknown[]): ListDiff;
/** Fold stored records, oldest first, into the lists as they stand after the last. */
export declare function foldRecords(records: Iterable<{
    transcript: unknown;
    thread: unknown;
}>): FoldedLists;
/**
 * One list's elements as they stand, last to first, given its stored values
 * newest record first. Stops reading records once it has passed the start of
 * the list, so the tail of a long session costs its last record or two rather
 * than the whole log.
 */
export declare function foldBackwards<T>(storedNewestFirst: Iterable<unknown>): Generator<T>;
/** Folded lists back as values. */
export declare function parseFolded<T>(list: readonly string[]): T[];
/**
 * The folded lists of the sessions a store is saving, so a save compares the
 * new snapshot with memory rather than re-reading the session's rows. Each
 * entry is stamped with the `seq` it stands at; a store hands in the session's
 * last stored `seq`, and an entry that does not match it (another process
 * saved, or the entry was evicted) is rebuilt from the rows.
 */
export declare class CheckpointFolds {
    private readonly capacity;
    private readonly cache;
    constructor(capacity?: number);
    /**
     * The delta to store for a snapshot about to be saved as `lastSeq + 1`.
     * `readRecords` is called only when the session is not in memory at `lastSeq`.
     */
    delta(sessionId: string, lastSeq: number, snapshot: {
        transcript: readonly unknown[];
        thread: readonly unknown[];
    }, readRecords: () => Iterable<{
        transcript: unknown;
        thread: unknown;
    }>): CheckpointDelta;
    /** Forget a session: it was deleted, or its rows were replaced from elsewhere. */
    forget(sessionId: string): void;
    private remember;
}
//# sourceMappingURL=checkpointLog.d.ts.map