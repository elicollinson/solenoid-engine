/**
 * The subagent queue
 *
 * Runs headless work: claims queued runs, gives each a session, and moves it
 * to wherever it comes to rest. One queue per process is the one limit on how
 * much goes to the model at once:
 *
 * - Slots: two for children and one for parents, so at most two children are
 *   ever in flight and a parent's turn never waits behind them. A sleeping
 *   parent holds no slot. Within each kind, first in, first out.
 * - `held` stops new claims while something else should have the model (a
 *   person talking to it); a run mid-call finishes that call.
 * - A model server that fails is not the item's fault: the run goes back in
 *   the queue with no attempt counted, and the queue backs off until a probe
 *   (or, without one, a single run) succeeds.
 * - A task failure counts against the item's key. After `maxAttempts` the
 *   item is dead and later runs skip it until its skill changes.
 *
 * A parent's lifecycle: its turn ends with children going, so it sleeps; when
 * they have all come to rest it is woken with a summary; a turn that ends
 * with none going and nothing unreported finishes the run. A parent that
 * fails, or runs out of steps, stops the run: its running children stop at
 * their next step and its queued ones are held, all keeping their
 * checkpoints, until a person continues or cancels it.
 *
 * A write that needs a person pauses the run at its checkpoint
 * (./session.ts `onInterrupt`): the slot is freed, and `answer` puts every
 * run paused on that capability back in the queue, or fails it.
 */
import { type PermissionMode } from '@elicollinson/solenoid-security';
import { type AgentLogger } from '../../core/index.js';
import type { Harness } from '../factory.js';
import type { AgentProfile } from '../profile.js';
import { type ListStore, type ReferenceRegistry, type ResolvedItem, type ScratchStore } from '../references.js';
import { type Skill } from '../skills.js';
import { type HeadlessSkillSource } from './summary.js';
import { type Awaitable, type BatchStatus, type HeadlessRun, type IdempotencyStore, type QueueStore, type RunState } from './types.js';
/** What `around` is told about the run it wraps. */
export interface RunSurroundings {
    /** True when the run holds content from a private source: it must not be traced or logged. */
    private: boolean;
    /** What was resolved into the opening message. Empty when the run is carried on from a checkpoint. */
    resolved: readonly ResolvedItem[];
}
export interface SubagentQueueOptions {
    /**
     * Where sessions come from and where their checkpoints are kept. A
     * `commandOnly` queue uses `checkpoints` alone.
     */
    harness: Pick<Harness, 'checkpoints' | 'createSession' | 'resumeSession'>;
    /**
     * This queue gives commands (start, cancel, continue, answer) and never
     * claims a run: for a process a person talks to, beside the one process
     * that does the work. What it changes, the working queue acts on at its
     * next tick.
     */
    commandOnly?: boolean;
    store: QueueStore;
    /** The skills work is defined by. Must answer for a disabled skill too. */
    skills: HeadlessSkillSource;
    references: ReferenceRegistry;
    lists: ListStore;
    scratch: ScratchStore;
    /**
     * The profile a skill runs with: its prompt and the tools it holds, built
     * for this run. Not its permissions: the queue puts the unattended table
     * in front of every write, and adds the parent's tools itself.
     */
    profileFor: (skill: Skill, run: HeadlessRun) => Awaitable<AgentProfile>;
    /** The person's standing answer for a capability in this run, read at each write. */
    grant: (run: HeadlessRun, capability: string) => Awaitable<PermissionMode | undefined>;
    /**
     * The host's own reason a parent may not queue a skill now, if it has one:
     * the sentence the parent is told, or undefined to let it through. For a
     * rule the queue cannot know, such as a skill edited since a person last
     * approved the workflow it belongs to.
     */
    mayQueue?: (parent: HeadlessRun, skill: Skill) => Awaitable<string | undefined>;
    /** Kept results of writes, so a repeat answers from here. Without it, writes are not deduplicated. */
    idempotency?: IdempotencyStore;
    /** Run `fn` as this run: a tracing session, log context, trace suppression for a private one. */
    around?: <T>(run: HeadlessRun, surroundings: RunSurroundings, fn: () => Promise<T>) => Promise<T>;
    /** True while new claims should wait. Runs in flight are left to finish their call. */
    held?: () => Awaitable<boolean>;
    /** Whether the model server answers. Asked while the queue is backing off. */
    probe?: () => Promise<boolean>;
    /** Whether an error is the model server's doing rather than the task's. */
    isProviderOutage?: (error: unknown) => boolean;
    slots?: {
        parent?: number;
        child?: number;
    };
    /** Task failures an item may have before it is dead. Three by default. */
    maxAttempts?: number;
    /** How long a pause waits for an answer before it fails. One hour by default. */
    pauseTimeoutMs?: number;
    backoff?: {
        firstMs?: number;
        maxMs?: number;
    };
    /** This process's name on the runs it holds. */
    worker?: string;
    now?: () => Date;
    newId?: () => string;
    logger?: AgentLogger;
    /** Told after every change of a run's state, with the state it left (undefined when it is new). */
    onChange?: (run: HeadlessRun, previous: RunState | undefined) => Awaitable<void>;
}
export interface StartRun {
    /** The run's id, for a host that has its own record of it. */
    id?: string;
    /** What this is a run of. */
    scope: string;
    skill: string;
    params?: Record<string, unknown>;
}
/** The run is not in a state the request applies to. */
export declare class RunStateError extends Error {
    constructor(message: string);
}
/** A model server that is down, slow or overloaded, anywhere down the cause chain. */
export declare function isProviderOutage(error: unknown): boolean;
export declare class SubagentQueue {
    private readonly options;
    private readonly inFlight;
    private readonly worker;
    private readonly slots;
    private readonly maxAttempts;
    private readonly pauseTimeoutMs;
    private readonly backoff;
    private readonly log;
    private outage;
    /** State changes run one at a time, so two children finishing together wake their parent once. */
    private chain;
    private timer;
    private ticking;
    private kicked;
    private stopped;
    constructor(options: SubagentQueueOptions);
    private now;
    private newId;
    private exclusive;
    /** Apply a transition and, if it took, tell the host. */
    private move;
    /** Open a parent run. It waits in the queue for the parent slot. */
    start(input: StartRun): Promise<HeadlessRun>;
    /** Claim on a timer, and whenever something changes. */
    startLoop(intervalMs?: number): void;
    /**
     * Stop claiming and stop what is in flight. Runs in flight are left as
     * `running`: the next process to call `recover` carries them on.
     */
    stopLoop(): Promise<void>;
    /** Look for work soon. */
    kick(): void;
    /** Settles once nothing is in flight and nothing can be claimed. For tests and one-shot runs. */
    idle(): Promise<void>;
    /** One pass: expire old pauses, then fill free slots. Answers how many runs it claimed. */
    tick(): Promise<number>;
    /**
     * Stop what is in flight here for a run another process has moved on: a
     * cancel given by the process a person talks to.
     */
    private releaseMoved;
    private claimWork;
    private count;
    private noteOutage;
    private launch;
    private parentContext;
    /** The skill's profile as the queue runs it: writes keyed, the table in front of them, pausing on ask. */
    private profile;
    private execute;
    private settle;
    /** A finished child keeps no checkpoints. */
    private discard;
    private failChild;
    /** A child came to rest: if its parent is asleep and none are left going, wake it. */
    private childRested;
    /**
     * Wake every sleeping parent none of whose children is live. A parent is
     * woken by the childRested after its last child comes to rest; this pass,
     * each tick and at recover, wakes one whose childRested never ran to the
     * end (the store failed, or the process running it stopped).
     */
    private wakeSleepers;
    private wake;
    /**
     * Stop a run where it is: the parent is `stopped`, its running children are
     * asked to stop at their next step, and its queued ones cannot be claimed
     * until it is continued.
     */
    private stopRun;
    /** Counts for a run's batches. */
    status(rootId: string): Promise<BatchStatus[]>;
    /** Cancel a run and everything under it. Answers how many runs it cancelled. */
    cancel(rootId: string, reason?: string): Promise<number>;
    /** Cancel a run's unfinished children, or those of one batch, and let the parent hear of it. */
    cancelChildren(rootId: string, batchId?: string): Promise<number>;
    private cancelChildrenOf;
    private cancelOne;
    /** Continue a stopped run: its held children are released and its parent gets a fresh budget. */
    continueRun(rootId: string): Promise<void>;
    /**
     * Answer every run of `rootId` paused on `capability`. Allowed, each goes
     * back in the queue to make its write. Denied, a child fails as not
     * approved, and a parent is told no and carries on.
     */
    answer(rootId: string, capability: string, allow: boolean): Promise<number>;
    private answerOne;
    /** A pause nobody answered in time fails, as not approved. */
    private expirePauses;
    /**
     * Take back the runs a stopped process left `running`. Call once, before
     * the loop starts, in the only process that runs this queue.
     *
     * What a run does next is read off its last checkpoint:
     *
     * - Killed mid-turn after a child made a change: the child is failed rather
     *   than carried on, since nothing says whether the change landed. It
     *   appears in its parent's failed list, and a retry is safe because its
     *   writes are keyed.
     * - Killed mid-turn otherwise, or stopped cleanly (a deploy): it goes back
     *   in the queue and carries on from that checkpoint.
     * - Stopped before the plan it was claimed with began (an answer to a
     *   pause, a wake message): that plan still stands.
     */
    recover(): Promise<{
        requeued: number;
        failed: number;
    }>;
    /** Whether a run has come to rest for good. */
    static isFinished(run: HeadlessRun): boolean;
}
//# sourceMappingURL=queue.d.ts.map