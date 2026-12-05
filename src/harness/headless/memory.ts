/**
 * In-memory stores
 *
 * The reference implementations of what an app provides to run headless work:
 * the queue, lists, scratch and idempotency. For tests, and for an app with
 * nothing to survive a restart. A database-backed store must behave the same.
 */
import {
  type ListItem,
  type ListReference,
  type ListStore,
  type NewList,
  type Reference,
  SCRATCH_KIND,
  type ScratchEntry,
  type ScratchStore,
  contentHash,
} from '../references.js';
import {
  type HeadlessRun,
  type IdempotencyStore,
  type KeyRecord,
  type NewRun,
  OPEN_PARENT_STATES,
  type QueueStore,
  type RunFilter,
  type RunPatch,
  type RunRole,
  type RunState,
} from './types.js';

export class InMemoryQueueStore implements QueueStore {
  private readonly runs = new Map<string, HeadlessRun>();
  private readonly keys = new Map<string, KeyRecord>();
  private readonly states = new Map<string, unknown>();
  private readonly staged = new Map<string, { value: unknown }>();
  private order = 0;
  private readonly inserted = new Map<string, number>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  insert(runs: readonly NewRun[]): void {
    for (const run of runs) {
      if (this.runs.has(run.id)) throw new Error(`Run ${run.id} already exists`);
    }
    const at = this.now().toISOString();
    for (const run of runs) {
      this.inserted.set(run.id, this.order++);
      this.runs.set(run.id, {
        ...run,
        attempts: run.attempts ?? 0,
        state: 'queued',
        createdAt: at,
        updatedAt: at,
      });
    }
  }

  get(id: string): HeadlessRun | undefined {
    const run = this.runs.get(id);
    return run ? structuredClone(run) : undefined;
  }

  list(filter: RunFilter): HeadlessRun[] {
    return [...this.runs.values()]
      .filter(
        (run) =>
          (filter.rootId === undefined || run.rootId === filter.rootId) &&
          (filter.role === undefined || run.role === filter.role) &&
          (filter.batchId === undefined || run.batchId === filter.batchId) &&
          (filter.skill === undefined || run.skill === filter.skill) &&
          (filter.states === undefined || filter.states.includes(run.state))
      )
      .sort((a, b) => this.inserted.get(a.id)! - this.inserted.get(b.id)!)
      .map((run) => structuredClone(run));
  }

  claim(role: RunRole, worker: string): HeadlessRun | undefined {
    const next = this.list({ role, states: ['queued'] }).find((run) => {
      if (role === 'parent') return true;
      const parent = this.runs.get(run.rootId);
      return Boolean(parent && OPEN_PARENT_STATES.includes(parent.state));
    });
    if (!next) return undefined;
    this.update(next.id, ['queued'], {
      state: 'running',
      worker,
      startedAt: next.startedAt ?? this.now().toISOString(),
    });
    return this.get(next.id);
  }

  update(id: string, from: readonly RunState[] | undefined, patch: RunPatch): boolean {
    const run = this.runs.get(id);
    if (!run || (from && !from.includes(run.state))) return false;
    const next: Record<string, unknown> = { ...run, updatedAt: this.now().toISOString() };
    for (const [field, value] of Object.entries(patch)) {
      if (value === null) delete next[field];
      else if (value !== undefined) next[field] = value;
    }
    this.runs.set(id, next as unknown as HeadlessRun);
    return true;
  }

  key(scope: string, skill: string, key: string): KeyRecord | undefined {
    return this.keys.get(JSON.stringify([scope, skill, key]));
  }

  putKey(record: KeyRecord): void {
    this.keys.set(JSON.stringify([record.scope, record.skill, record.key]), record);
  }

  state(scope: string): unknown {
    return this.states.get(scope);
  }

  stagedState(rootId: string): { value: unknown } | undefined {
    return this.staged.get(rootId);
  }

  stageState(rootId: string, value: unknown): void {
    this.staged.set(rootId, { value });
  }

  commitState(rootId: string, scope: string): void {
    const staged = this.staged.get(rootId);
    if (!staged) return;
    this.states.set(scope, staged.value);
    this.staged.delete(rootId);
  }
}

export class InMemoryListStore implements ListStore {
  private readonly lists = new Map<string, ListItem[]>();
  private next = 1;

  create(list: NewList): ListReference {
    const id = `list-${this.next++}`;
    this.lists.set(
      id,
      list.items.map((item) => ({ key: item.key, ref: { ...item.ref } }))
    );
    return { kind: 'list', id, count: list.items.length };
  }

  read(id: string): ListItem[] | undefined {
    return this.lists.get(id)?.map((item) => ({ key: item.key, ref: { ...item.ref } }));
  }
}

export class InMemoryScratchStore implements ScratchStore {
  private readonly entries = new Map<string, ScratchEntry>();

  put(entry: ScratchEntry): Reference {
    const id = contentHash(entry.text);
    const existing = this.entries.get(id);
    // The same text written twice is one entry; once private, it stays private.
    this.entries.set(id, {
      text: entry.text,
      private: entry.private || Boolean(existing?.private),
    });
    return { kind: SCRATCH_KIND, id };
  }

  get(id: string): ScratchEntry | undefined {
    return this.entries.get(id);
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly results = new Map<string, { result: unknown }>();

  get(key: string): { result: unknown } | undefined {
    return this.results.get(key);
  }

  put(key: string, entry: { result: unknown }): void {
    this.results.set(key, { result: entry.result });
  }
}
