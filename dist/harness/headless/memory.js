/**
 * In-memory stores
 *
 * The reference implementations of what an app provides to run headless work:
 * the queue, lists, scratch and idempotency. For tests, and for an app with
 * nothing to survive a restart. A database-backed store must behave the same.
 */
import { SCRATCH_KIND, contentHash, } from '../references.js';
import { OPEN_PARENT_STATES, } from './types.js';
export class InMemoryQueueStore {
    now;
    runs = new Map();
    keys = new Map();
    states = new Map();
    staged = new Map();
    order = 0;
    inserted = new Map();
    constructor(now = () => new Date()) {
        this.now = now;
    }
    insert(runs) {
        for (const run of runs) {
            if (this.runs.has(run.id))
                throw new Error(`Run ${run.id} already exists`);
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
    get(id) {
        const run = this.runs.get(id);
        return run ? structuredClone(run) : undefined;
    }
    list(filter) {
        return [...this.runs.values()]
            .filter((run) => (filter.rootId === undefined || run.rootId === filter.rootId) &&
            (filter.role === undefined || run.role === filter.role) &&
            (filter.batchId === undefined || run.batchId === filter.batchId) &&
            (filter.skill === undefined || run.skill === filter.skill) &&
            (filter.states === undefined || filter.states.includes(run.state)))
            .sort((a, b) => this.inserted.get(a.id) - this.inserted.get(b.id))
            .map((run) => structuredClone(run));
    }
    claim(role, worker) {
        const next = this.list({ role, states: ['queued'] }).find((run) => {
            if (role === 'parent')
                return true;
            const parent = this.runs.get(run.rootId);
            return Boolean(parent && OPEN_PARENT_STATES.includes(parent.state));
        });
        if (!next)
            return undefined;
        this.update(next.id, ['queued'], {
            state: 'running',
            worker,
            startedAt: next.startedAt ?? this.now().toISOString(),
        });
        return this.get(next.id);
    }
    update(id, from, patch) {
        const run = this.runs.get(id);
        if (!run || (from && !from.includes(run.state)))
            return false;
        const next = { ...run, updatedAt: this.now().toISOString() };
        for (const [field, value] of Object.entries(patch)) {
            if (value === null)
                delete next[field];
            else if (value !== undefined)
                next[field] = value;
        }
        this.runs.set(id, next);
        return true;
    }
    key(scope, skill, key) {
        return this.keys.get(JSON.stringify([scope, skill, key]));
    }
    putKey(record) {
        this.keys.set(JSON.stringify([record.scope, record.skill, record.key]), record);
    }
    state(scope) {
        return this.states.get(scope);
    }
    stagedState(rootId) {
        return this.staged.get(rootId);
    }
    stageState(rootId, value) {
        this.staged.set(rootId, { value });
    }
    commitState(rootId, scope) {
        const staged = this.staged.get(rootId);
        if (!staged)
            return;
        this.states.set(scope, staged.value);
        this.staged.delete(rootId);
    }
}
export class InMemoryListStore {
    lists = new Map();
    next = 1;
    create(list) {
        const id = `list-${this.next++}`;
        this.lists.set(id, list.items.map((item) => ({ key: item.key, ref: { ...item.ref } })));
        return { kind: 'list', id, count: list.items.length };
    }
    read(id) {
        return this.lists.get(id)?.map((item) => ({ key: item.key, ref: { ...item.ref } }));
    }
}
export class InMemoryScratchStore {
    entries = new Map();
    put(entry) {
        const id = contentHash(entry.text);
        const existing = this.entries.get(id);
        // The same text written twice is one entry; once private, it stays private.
        this.entries.set(id, {
            text: entry.text,
            private: entry.private || Boolean(existing?.private),
        });
        return { kind: SCRATCH_KIND, id };
    }
    get(id) {
        return this.entries.get(id);
    }
}
export class InMemoryIdempotencyStore {
    results = new Map();
    get(key) {
        return this.results.get(key);
    }
    put(key, entry) {
        this.results.set(key, { result: entry.result });
    }
}
//# sourceMappingURL=memory.js.map