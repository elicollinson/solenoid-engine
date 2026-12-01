/**
 * In-memory stores
 *
 * The reference implementations of what an app provides to run headless work:
 * the queue, lists, scratch and idempotency. For tests, and for an app with
 * nothing to survive a restart. A database-backed store must behave the same.
 */
import { type ListItem, type ListReference, type ListStore, type NewList, type Reference, type ScratchEntry, type ScratchStore } from '../references.js';
import { type HeadlessRun, type IdempotencyStore, type KeyRecord, type NewRun, type QueueStore, type RunFilter, type RunPatch, type RunRole, type RunState } from './types.js';
export declare class InMemoryQueueStore implements QueueStore {
    private readonly now;
    private readonly runs;
    private readonly keys;
    private readonly states;
    private readonly staged;
    private order;
    private readonly inserted;
    constructor(now?: () => Date);
    insert(runs: readonly NewRun[]): void;
    get(id: string): HeadlessRun | undefined;
    list(filter: RunFilter): HeadlessRun[];
    claim(role: RunRole, worker: string): HeadlessRun | undefined;
    update(id: string, from: readonly RunState[] | undefined, patch: RunPatch): boolean;
    key(scope: string, skill: string, key: string): KeyRecord | undefined;
    putKey(record: KeyRecord): void;
    state(scope: string): unknown;
    stagedState(rootId: string): {
        value: unknown;
    } | undefined;
    stageState(rootId: string, value: unknown): void;
    commitState(rootId: string, scope: string): void;
}
export declare class InMemoryListStore implements ListStore {
    private readonly lists;
    private next;
    create(list: NewList): ListReference;
    read(id: string): ListItem[] | undefined;
}
export declare class InMemoryScratchStore implements ScratchStore {
    private readonly entries;
    put(entry: ScratchEntry): Reference;
    get(id: string): ScratchEntry | undefined;
}
export declare class InMemoryIdempotencyStore implements IdempotencyStore {
    private readonly results;
    get(key: string): {
        result: unknown;
    } | undefined;
    put(key: string, entry: {
        result: unknown;
    }): void;
}
//# sourceMappingURL=memory.d.ts.map