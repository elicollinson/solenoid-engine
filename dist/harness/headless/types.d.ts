/**
 * Headless Runs
 *
 * A run with nobody watching: a session driven by a skill instead of a
 * conversation. A parent run fans work out by queueing child runs, one per
 * item (or group of items), and is put to sleep until they finish. Every run
 * is a row in a store the app provides, so it survives the process and can be
 * paused, stopped and carried on.
 *
 * A run's state:
 *
 *   queued      waiting for a slot
 *   running     a turn is in flight in some worker
 *   sleeping    a parent whose turn ended while its children were still going
 *   paused      stopped at a write that needs a person's answer
 *   stopped     held at a checkpoint: its parent stopped, and may be continued
 *   done        finished
 *   failed      a task failure; counted against the item
 *   cancelled   stopped by a person, or its skill was switched off
 *   dead        failed as many times as an item may; skipped until its skill changes
 */
import type { ListItem } from '../references.js';
import type { SkillParamValue } from '../skills.js';
export type Awaitable<T> = T | Promise<T>;
export declare const RUN_STATES: readonly ["queued", "running", "sleeping", "paused", "stopped", "done", "failed", "cancelled", "dead"];
export type RunState = (typeof RUN_STATES)[number];
export type RunRole = 'parent' | 'child';
/** States a run does not leave. */
export declare const TERMINAL_STATES: readonly RunState[];
/** States in which a child may still do work, so its parent keeps sleeping. */
export declare const LIVE_STATES: readonly RunState[];
/** States of a parent whose children may be claimed. */
export declare const OPEN_PARENT_STATES: readonly RunState[];
export declare const isTerminal: (state: RunState) => boolean;
/** What a run does when it is next claimed. Absent: it starts from its input. */
export type ResumePlan = 
/** Carry the turn on from its last checkpoint. */
{
    kind: 'continue';
}
/** Answer the write it paused on. */
 | {
    kind: 'answer';
    interruptId: string;
    allow: boolean;
}
/** Start a new turn with this message: news of its children, or a person's Continue. */
 | {
    kind: 'message';
    text: string;
};
/** The write a run paused on. */
export interface RunPause {
    capability: string;
    tool: string;
    interruptId: string;
    args?: unknown;
    at: string;
}
export interface HeadlessRun {
    id: string;
    role: RunRole;
    /** The parent run this belongs to; a parent's own id. */
    rootId: string;
    /** What the parent run is a run of (a workflow): grants, dedupe and lasting state hang off it. */
    scope: string;
    /** Children queued by one call share a batch. */
    batchId?: string;
    skill: string;
    /** The skill's revision when this was queued. A child is not run against another. */
    skillRevision: number;
    /** Stable name of the work within its scope: an item's own key, by default. */
    key: string;
    params: Record<string, SkillParamValue>;
    /** The content it works on, by reference. */
    items: ListItem[];
    state: RunState;
    /** Task failures of this key so far, across runs. */
    attempts: number;
    /** Set once it has a session whose checkpoints can be carried on. */
    sessionId?: string;
    resume?: ResumePlan;
    output?: unknown;
    error?: string;
    pause?: RunPause;
    /** True once a private source was resolved into it. */
    private?: boolean;
    /** A child whose result its parent has been told. */
    reported?: boolean;
    /** The worker that holds it while it is running. */
    worker?: string;
    createdAt: string;
    updatedAt: string;
    startedAt?: string;
    endedAt?: string;
}
export type NewRun = Pick<HeadlessRun, 'id' | 'role' | 'rootId' | 'scope' | 'skill' | 'skillRevision' | 'key' | 'params' | 'items'> & Partial<Pick<HeadlessRun, 'batchId' | 'attempts'>>;
/** Fields a transition may set. `null` clears a field. */
export type RunPatch = Partial<Pick<HeadlessRun, 'state' | 'attempts' | 'sessionId' | 'output' | 'private' | 'reported' | 'startedAt' | 'endedAt'>> & {
    error?: string | null;
    resume?: ResumePlan | null;
    pause?: RunPause | null;
    worker?: string | null;
};
export interface RunFilter {
    rootId?: string;
    role?: RunRole;
    states?: readonly RunState[];
    batchId?: string;
    skill?: string;
}
/** What is kept about a finished key after its run is gone, so later runs can skip it. */
export interface KeyRecord {
    scope: string;
    skill: string;
    key: string;
    outcome: 'done' | 'failed' | 'dead';
    attempts: number;
    /** The skill revision the outcome was reached under. */
    revision: number;
    updatedAt: string;
}
/**
 * Where runs are kept. The app provides it (a database); `InMemoryQueueStore`
 * is the reference. Every change of state goes through `update`, which is
 * compare-and-set, so an approval and a cancel arriving together cannot both
 * win.
 */
export interface QueueStore {
    /** Add runs as `queued`, all or none. */
    insert(runs: readonly NewRun[]): Awaitable<void>;
    get(id: string): Awaitable<HeadlessRun | undefined>;
    /** Matching runs, oldest first. */
    list(filter: RunFilter): Awaitable<HeadlessRun[]>;
    /**
     * Move the longest-queued run of `role` to `running` under `worker`, or
     * answer undefined. A child whose parent is not in OPEN_PARENT_STATES is
     * passed over: it is held while its run is stopped.
     */
    claim(role: RunRole, worker: string): Awaitable<HeadlessRun | undefined>;
    /** Apply `patch` if the run is in one of `from` (any state when omitted). Answers whether it did. */
    update(id: string, from: readonly RunState[] | undefined, patch: RunPatch): Awaitable<boolean>;
    key(scope: string, skill: string, key: string): Awaitable<KeyRecord | undefined>;
    putKey(record: KeyRecord): Awaitable<void>;
    /** A scope's lasting state, as last committed. */
    state(scope: string): Awaitable<unknown>;
    /** What a run has staged, if anything. */
    stagedState(rootId: string): Awaitable<{
        value: unknown;
    } | undefined>;
    stageState(rootId: string, value: unknown): Awaitable<void>;
    /** Make a run's staged state the scope's state. Does nothing when none was staged. */
    commitState(rootId: string, scope: string): Awaitable<void>;
}
/** What a write's key answered with, kept so a repeat returns it instead of running again. */
export interface IdempotencyStore {
    get(key: string): Awaitable<{
        result: unknown;
    } | undefined>;
    put(key: string, entry: {
        result: unknown;
        tool: string;
        rootId: string;
    }): Awaitable<void>;
}
/** How one claimed run came to rest. */
export type RunOutcome = 
/** A child finished with this answer. */
{
    kind: 'done';
    output: unknown;
}
/** A parent's turn ended. `stepCap`: on its last allowed model call, so it may not have finished. */
 | {
    kind: 'turn_ended';
    output: string;
    stepCap: boolean;
} | {
    kind: 'paused';
    pause: RunPause;
}
/** Stopped at a step boundary because it was asked to. */
 | {
    kind: 'suspended';
}
/** Its signal fired: whoever raised it has already moved the run on. */
 | {
    kind: 'aborted';
}
/** Not run at all: its skill is gone or switched off. */
 | {
    kind: 'cancelled';
    reason: string;
} | {
    kind: 'failed';
    error: string;
    /** The model server was at fault: the run goes back in the queue and no attempt is counted. */
    provider?: boolean;
    /** False for a failure that is not the item's doing, such as a skill edited mid-batch. */
    countAttempt?: boolean;
};
/** One batch of a run's children, counted. */
export interface BatchStatus {
    batchId: string;
    skill: string;
    total: number;
    counts: Partial<Record<RunState, number>>;
    /** How often each value of each enum output field was answered. */
    tally: Record<string, Record<string, number>>;
}
//# sourceMappingURL=types.d.ts.map