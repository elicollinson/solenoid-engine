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
import { type PermissionMode, withUnattendedPermissions } from '@elicollinson/solenoid-security';
import {
  AgentAbortedError,
  type AgentLogger,
  type AgentTool,
  LAST_TURN_NOTICE,
  ProviderStalledError,
  isTransientProviderError,
} from '../../core/index.js';
import type { Harness } from '../factory.js';
import { describeRunError } from '../messages.js';
import { capabilityFor } from '../permissions.js';
import type { AgentProfile } from '../profile.js';
import {
  type ListStore,
  type ReferenceRegistry,
  ReferenceResolutionError,
  type ResolvedItem,
  type ScratchStore,
  type SessionInput,
  composeInput,
  inputMetadata,
  mediaKindOf,
  resolveInput,
} from '../references.js';
import {
  type SendOptions,
  type Session,
  SessionSuspendedError,
  approvalAnswer,
} from '../session.js';
import {
  DEFAULT_SKILL_MAX_STEPS,
  type Skill,
  parseSkillParams,
  skillDefinitionProblems,
  skillOutputSchema,
} from '../skills.js';
import { withIdempotency } from './idempotency.js';
import { type ParentToolContext, liveChildren, parentTools } from './parentTools.js';
import {
  type HeadlessSkillSource,
  batchStatuses,
  continueMessage,
  reportBatches,
  wakeMessage,
} from './summary.js';
import {
  type Awaitable,
  type BatchStatus,
  type HeadlessRun,
  type IdempotencyStore,
  LIVE_STATES,
  type QueueStore,
  type RunOutcome,
  type RunPatch,
  type RunRole,
  type RunState,
  isTerminal,
} from './types.js';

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
  slots?: { parent?: number; child?: number };
  /** Task failures an item may have before it is dead. Three by default. */
  maxAttempts?: number;
  /** How long a pause waits for an answer before it fails. One hour by default. */
  pauseTimeoutMs?: number;
  backoff?: { firstMs?: number; maxMs?: number };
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
export class RunStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunStateError';
  }
}

interface InFlight {
  run: HeadlessRun;
  controller: AbortController;
  session?: Session;
  /** Asked to stop at its next step, possibly before it had a session. */
  suspend: boolean;
  settled: Promise<void>;
}

const noop = () => {};
/** Every state a run can still leave. */
const OPEN_STATES: readonly RunState[] = ['queued', 'running', 'sleeping', 'paused', 'stopped'];
const DEFAULT_SLOTS = { parent: 1, child: 2 };
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_PAUSE_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_BACKOFF = { firstMs: 5_000, maxMs: 5 * 60_000 };
/** Results that may fail a skill's output schema and be sent back before the child fails. */
const OUTPUT_REPAIRS = 2;

/** A model server that is down, slow or overloaded, anywhere down the cause chain. */
export function isProviderOutage(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    if (e instanceof ProviderStalledError || isTransientProviderError(e)) return true;
    e = e instanceof Error ? e.cause : undefined;
  }
  return false;
}

/** What a session's first message says before any content: the task and its parameters. */
function openingHead(skill: Skill, run: HeadlessRun): string {
  const params = Object.entries(run.params);
  return [
    `Run the "${skill.name}" task now.`,
    params.length
      ? `Parameters:\n${params.map(([name, value]) => `- ${name}: ${JSON.stringify(value)}`).join('\n')}`
      : '',
    run.items.length
      ? `${run.items.length === 1 ? 'The item' : `The ${run.items.length} items`} to work on ${run.items.length === 1 ? 'follows' : 'follow'}.`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export class SubagentQueue {
  private readonly inFlight = new Map<string, InFlight>();
  private readonly worker: string;
  private readonly slots: { parent: number; child: number };
  private readonly maxAttempts: number;
  private readonly pauseTimeoutMs: number;
  private readonly backoff: { firstMs: number; maxMs: number };
  private readonly log: AgentLogger;
  private outage: { failures: number; retryAt: number } | undefined;
  /** State changes run one at a time, so two children finishing together wake their parent once. */
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<number> | undefined;
  private kicked = false;
  private stopped = false;

  constructor(private readonly options: SubagentQueueOptions) {
    this.worker = options.worker ?? `worker-${crypto.randomUUID().slice(0, 8)}`;
    this.slots = { ...DEFAULT_SLOTS, ...options.slots };
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.pauseTimeoutMs = options.pauseTimeoutMs ?? DEFAULT_PAUSE_TIMEOUT_MS;
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.log = options.logger ?? { info() {}, warn() {} };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private newId(): string {
    return this.options.newId?.() ?? crypto.randomUUID();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn);
    this.chain = result.then(noop, noop);
    return result;
  }

  /** Apply a transition and, if it took, tell the host. */
  private async move(
    run: HeadlessRun,
    from: readonly RunState[] | undefined,
    patch: RunPatch
  ): Promise<boolean> {
    const moved = await this.options.store.update(run.id, from, patch);
    if (!moved) return false;
    const next = await this.options.store.get(run.id);
    if (next && this.options.onChange) {
      try {
        await this.options.onChange(next, run.state);
      } catch (error) {
        this.log.warn({ run: run.id, error: String(error) }, '[queue] onChange threw');
      }
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Starting, and the loop
  // -------------------------------------------------------------------------

  /** Open a parent run. It waits in the queue for the parent slot. */
  async start(input: StartRun): Promise<HeadlessRun> {
    const skill = await this.options.skills.get(input.skill);
    if (!skill || skill.enabled === false) {
      throw new RunStateError(`The skill "${input.skill}" does not exist or is switched off`);
    }
    const problems = skillDefinitionProblems(skill);
    if (problems.length) throw new RunStateError(`Skill "${skill.name}": ${problems.join('; ')}`);
    const parsed = parseSkillParams(skill, input.params);
    if (!parsed.ok) throw new RunStateError(`Parameters for "${skill.name}": ${parsed.error}`);
    const id = input.id ?? this.newId();
    await this.options.store.insert([
      {
        id,
        role: 'parent',
        rootId: id,
        scope: input.scope,
        skill: skill.name,
        skillRevision: skill.revision ?? 1,
        key: 'parent',
        params: parsed.params,
        items: [],
      },
    ]);
    const run = (await this.options.store.get(id))!;
    await this.options.onChange?.(run, undefined);
    this.kick();
    return run;
  }

  /** Claim on a timer, and whenever something changes. */
  startLoop(intervalMs = 2_000): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => this.kick(), intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
    this.kick();
  }

  /**
   * Stop claiming and stop what is in flight. Runs in flight are left as
   * `running`: the next process to call `recover` carries them on.
   */
  async stopLoop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const settling = [...this.inFlight.values()].map((entry) => entry.settled);
    for (const entry of this.inFlight.values()) entry.controller.abort();
    await Promise.allSettled(settling);
    await this.chain;
  }

  /** Look for work soon. */
  kick(): void {
    if (this.stopped || this.kicked) return;
    this.kicked = true;
    queueMicrotask(() => {
      this.kicked = false;
      void this.tick().catch((error) =>
        this.log.warn({ error: String(error) }, '[queue] tick failed')
      );
    });
  }

  /** Settles once nothing is in flight and nothing can be claimed. For tests and one-shot runs. */
  async idle(): Promise<void> {
    for (;;) {
      const claimed = await this.tick();
      await this.chain;
      if (!this.inFlight.size && !claimed) return;
      if (this.inFlight.size) {
        await Promise.race([...this.inFlight.values()].map((entry) => entry.settled));
      }
    }
  }

  /** One pass: expire old pauses, then fill free slots. Answers how many runs it claimed. */
  tick(): Promise<number> {
    if (this.ticking) return this.ticking;
    this.ticking = this.claimWork().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  /**
   * Stop what is in flight here for a run another process has moved on: a
   * cancel given by the process a person talks to.
   */
  private async releaseMoved(): Promise<void> {
    for (const [id, entry] of this.inFlight) {
      if (entry.controller.signal.aborted) continue;
      const run = await this.options.store.get(id);
      if (!run || run.state !== 'running') entry.controller.abort();
    }
  }

  private async claimWork(): Promise<number> {
    if (this.stopped || this.options.commandOnly) return 0;
    await this.releaseMoved();
    await this.exclusive(() => this.expirePauses());
    await this.exclusive(() => this.wakeSleepers());
    if (await this.options.held?.()) return 0;

    let budget = Number.POSITIVE_INFINITY;
    if (this.outage) {
      if (this.now().getTime() < this.outage.retryAt) return 0;
      if (this.options.probe) {
        if (!(await this.options.probe().catch(() => false))) {
          this.noteOutage();
          return 0;
        }
        this.outage = undefined;
      } else {
        // No probe: one run finds out. Its success clears the outage; its failure lengthens it.
        budget = this.inFlight.size ? 0 : 1;
      }
    }

    let claimed = 0;
    for (const role of ['parent', 'child'] as const) {
      while (budget > 0 && this.count(role) < this.slots[role]) {
        const run = await this.options.store.claim(role, this.worker);
        if (!run) break;
        this.launch(run);
        claimed++;
        budget--;
      }
    }
    return claimed;
  }

  private count(role: RunRole): number {
    let n = 0;
    for (const entry of this.inFlight.values()) if (entry.run.role === role) n++;
    return n;
  }

  private noteOutage(): void {
    const failures = (this.outage?.failures ?? 0) + 1;
    const delay = Math.min(this.backoff.firstMs * 2 ** (failures - 1), this.backoff.maxMs);
    this.outage = { failures, retryAt: this.now().getTime() + delay };
    this.log.warn({ failures, retryInMs: delay }, '[queue] model server unavailable; backing off');
  }

  private launch(run: HeadlessRun): void {
    const entry: InFlight = {
      run,
      controller: new AbortController(),
      suspend: false,
      settled: Promise.resolve(),
    };
    this.inFlight.set(run.id, entry);
    entry.settled = (async () => {
      try {
        await this.options.onChange?.(run, 'queued');
      } catch (error) {
        this.log.warn({ run: run.id, error: String(error) }, '[queue] onChange threw');
      }
      let outcome: RunOutcome;
      try {
        outcome = await this.execute(run, entry);
      } catch (error) {
        outcome = { kind: 'failed', error: describeRunError(error) };
      }
      await this.exclusive(() => this.settle(run.id, outcome)).catch((error) =>
        this.log.warn({ run: run.id, error: String(error) }, '[queue] could not record an outcome')
      );
    })().finally(() => {
      this.inFlight.delete(run.id);
      this.kick();
    });
  }

  // -------------------------------------------------------------------------
  // One run
  // -------------------------------------------------------------------------

  private parentContext(run: HeadlessRun, skill: Skill): ParentToolContext {
    return {
      run,
      skill,
      store: this.options.store,
      lists: this.options.lists,
      scratch: this.options.scratch,
      skills: this.options.skills,
      references: this.options.references,
      maxAttempts: this.maxAttempts,
      newId: () => this.newId(),
      status: () => this.status(run.id),
      cancel: (batchId) => this.cancelChildren(run.id, batchId),
      queued: () => this.kick(),
      ...(this.options.mayQueue
        ? { mayQueue: async (child: Skill) => this.options.mayQueue?.(run, child) }
        : {}),
    };
  }

  /** The skill's profile as the queue runs it: writes keyed, the table in front of them, pausing on ask. */
  private async profile(skill: Skill, run: HeadlessRun): Promise<AgentProfile> {
    const base = await this.options.profileFor(skill, run);
    const store = this.options.idempotency;
    const keyed = (tool: AgentTool) =>
      store
        ? withIdempotency(tool, store, {
            scope: run.scope,
            runKey: `${run.skill}:${run.key}`,
            rootId: run.rootId,
          })
        : tool;
    const { approve: _approve, permissions: _permissions, ...rest } = base;
    return {
      ...rest,
      tools: [
        ...(base.tools ?? []).map(keyed),
        ...(run.role === 'parent' ? parentTools(this.parentContext(run, skill)) : []),
      ],
      ...(base.toolGroups
        ? { toolGroups: base.toolGroups.map((g) => ({ ...g, tools: g.tools.map(keyed) })) }
        : {}),
      // Depth stays at one: only the queue's own tools start more work.
      canSpawn: false,
      maxTurns: skill.maxSteps ?? base.maxTurns ?? DEFAULT_SKILL_MAX_STEPS,
      policy: (ask) =>
        withUnattendedPermissions(
          {
            declared: () => skill.capabilities ?? [],
            grant: (capability) => this.options.grant(run, capability),
          },
          ask
        ),
      onInterrupt: () => 'suspend',
    };
  }

  private async execute(claimed: HeadlessRun, entry: InFlight): Promise<RunOutcome> {
    let run = claimed;
    const { store, harness, references } = this.options;
    const skill = await this.options.skills.get(run.skill);
    if (!skill) return { kind: 'cancelled', reason: `the skill "${run.skill}" no longer exists` };
    if (skill.enabled === false) {
      return { kind: 'cancelled', reason: `the skill "${run.skill}" is switched off` };
    }
    // No earlier revision is kept, so work queued against one cannot be run as it was meant.
    if (run.role === 'child' && (skill.revision ?? 1) !== run.skillRevision) {
      return { kind: 'failed', error: 'skill changed', countAttempt: false };
    }

    const sessionId = run.sessionId ?? run.id;
    let plan = run.resume;
    // Nothing was ever saved, so there is nothing to carry on: it starts.
    if (plan?.kind === 'continue' && !(await harness.checkpoints?.load(sessionId)))
      plan = undefined;

    const input: SessionInput = { head: openingHead(skill, run), items: run.items };
    let resolved: ResolvedItem[] = [];
    if (!plan) {
      try {
        resolved = await resolveInput(input, references);
      } catch (error) {
        // Before any model time is spent: the input is at fault, not the model.
        if (error instanceof ReferenceResolutionError)
          return { kind: 'failed', error: error.message };
        throw error;
      }
      if (resolved.some((item) => item.resolved.private) && !run.private) {
        await store.update(run.id, undefined, { private: true });
        run = { ...run, private: true };
      }
    }

    const body = async (): Promise<RunOutcome> => {
      const profile = await this.profile(skill, run);
      let session: Session;
      try {
        if (plan) {
          session = (await harness.resumeSession(sessionId, profile)).session;
        } else {
          await harness.checkpoints?.delete(sessionId);
          session = harness.createSession(profile, {
            threadId: sessionId,
            ...(run.role === 'child' ? { parentId: run.rootId } : {}),
          });
          await store.update(run.id, undefined, { sessionId });
        }
      } catch (error) {
        if (error instanceof ReferenceResolutionError)
          return { kind: 'failed', error: error.message };
        throw error;
      }
      entry.session = session;
      if (entry.suspend) session.requestSuspend();

      const schema = run.role === 'child' ? skillOutputSchema(skill) : undefined;
      const send: SendOptions = {
        onEvent: noop,
        signal: entry.controller.signal,
        ...(schema ? { schema, schemaRepairs: OUTPUT_REPAIRS } : {}),
      };
      const before = session.transcriptMessages.length;
      try {
        let answer: string;
        if (!plan) {
          const composed = composeInput(input.head, resolved);
          // Text somebody else wrote is screened as theirs; a task with none is this system's own.
          const external = resolved.some(
            (item) => mediaKindOf(item.resolved.mediaType) === 'text' && item.resolved.text
          );
          answer = await session.send(composed.text, {
            ...send,
            origin: external ? 'external' : 'agent',
            images: composed.images,
            metadata: inputMetadata(input, resolved),
            threadText: composed.threadText,
          });
        } else if (plan.kind === 'message') {
          answer = await session.send(plan.text, { ...send, origin: 'agent' });
        } else if (plan.kind === 'answer') {
          answer = await session.continueFromInterrupt(
            [approvalAnswer(plan.interruptId, plan.allow ? 'allow' : 'decline')],
            send
          );
        } else {
          answer = await session.continueTurn(send);
        }
        const stepCap = session.transcriptMessages
          .slice(before)
          .some((m) => m.role === 'user' && m.content === LAST_TURN_NOTICE);
        if (run.role === 'parent') return { kind: 'turn_ended', output: answer, stepCap };
        if (!schema) {
          return stepCap
            ? {
                kind: 'failed',
                error: `Ran out of steps (${skill.maxSteps ?? DEFAULT_SKILL_MAX_STEPS}) before finishing`,
              }
            : { kind: 'done', output: answer };
        }
        return { kind: 'done', output: JSON.parse(answer) };
      } catch (error) {
        if (error instanceof SessionSuspendedError) {
          const interrupt = error.interrupt;
          if (error.at === 'interrupt' && interrupt) {
            return {
              kind: 'paused',
              pause: {
                capability: capabilityFor(interrupt.tool),
                tool: interrupt.tool,
                interruptId: interrupt.interruptId,
                args: interrupt.args,
                at: this.now().toISOString(),
              },
            };
          }
          return { kind: 'suspended' };
        }
        if (entry.controller.signal.aborted || error instanceof AgentAbortedError) {
          return { kind: 'aborted' };
        }
        if (error instanceof ReferenceResolutionError)
          return { kind: 'failed', error: error.message };
        if ((this.options.isProviderOutage ?? isProviderOutage)(error)) {
          return { kind: 'failed', error: describeRunError(error), provider: true };
        }
        // Carried on from a checkpoint whose turn had in fact ended: the worker
        // stopped between the answer and its record.
        if (error instanceof Error && error.message.startsWith('Nothing to continue')) {
          const last = session.transcriptMessages.at(-1)?.content ?? '';
          if (run.role === 'parent') return { kind: 'turn_ended', output: last, stepCap: false };
          return schema
            ? {
                kind: 'failed',
                error: 'The worker stopped as the answer was being recorded',
                countAttempt: false,
              }
            : { kind: 'done', output: last };
        }
        return { kind: 'failed', error: describeRunError(error) };
      } finally {
        entry.session = undefined;
        session.close();
      }
    };

    const surroundings: RunSurroundings = { private: Boolean(run.private), resolved };
    return this.options.around ? this.options.around(run, surroundings, body) : body();
  }

  // -------------------------------------------------------------------------
  // Where a run comes to rest
  // -------------------------------------------------------------------------

  private async settle(id: string, outcome: RunOutcome): Promise<void> {
    const run = await this.options.store.get(id);
    // Moved on while it ran (cancelled), or stopped with the process: nothing to record.
    if (!run || run.state !== 'running' || outcome.kind === 'aborted') return;
    const at = this.now().toISOString();
    if (!(outcome.kind === 'failed' && outcome.provider)) this.outage = undefined;

    switch (outcome.kind) {
      case 'cancelled':
        await this.move(run, ['running'], {
          state: 'cancelled',
          error: outcome.reason,
          endedAt: at,
          worker: null,
          resume: null,
        });
        await this.discard(run);
        if (run.role === 'child') await this.childRested(run.rootId);
        else await this.cancelChildrenOf(run.id, outcome.reason);
        return;

      case 'suspended':
        await this.move(run, ['running'], {
          state: 'stopped',
          resume: { kind: 'continue' },
          worker: null,
        });
        return;

      case 'paused':
        await this.move(run, ['running'], { state: 'paused', pause: outcome.pause, worker: null });
        return;

      case 'failed':
        if (outcome.provider) {
          this.noteOutage();
          await this.move(run, ['running'], {
            state: 'queued',
            resume: { kind: 'continue' },
            error: outcome.error,
            worker: null,
          });
          return;
        }
        if (run.role === 'parent') {
          // What it had done stands at its last checkpoint; Continue carries the turn on.
          await this.stopRun(run, outcome.error, { resume: { kind: 'continue' } });
          return;
        }
        await this.failChild(run, outcome.error, outcome.countAttempt !== false);
        return;

      case 'done':
        await this.move(run, ['running'], {
          state: 'done',
          output: outcome.output,
          error: null,
          endedAt: at,
          worker: null,
          resume: null,
        });
        await this.options.store.putKey({
          scope: run.scope,
          skill: run.skill,
          key: run.key,
          outcome: 'done',
          attempts: run.attempts,
          revision: run.skillRevision,
          updatedAt: at,
        });
        await this.discard(run);
        await this.childRested(run.rootId);
        return;

      case 'turn_ended': {
        if (outcome.stepCap) {
          await this.stopRun(run, 'it ran out of steps before finishing', {
            output: outcome.output,
          });
          return;
        }
        const children = await this.options.store.list({ rootId: run.id, role: 'child' });
        if (children.some((child) => LIVE_STATES.includes(child.state))) {
          await this.move(run, ['running'], {
            state: 'sleeping',
            output: outcome.output,
            error: null,
            worker: null,
            resume: null,
          });
          // They may all have finished while its turn was ending.
          await this.childRested(run.id);
          return;
        }
        if (children.some((child) => !child.reported)) {
          await this.wake(run, children);
          return;
        }
        await this.move(run, ['running'], {
          state: 'done',
          output: outcome.output,
          error: null,
          endedAt: at,
          worker: null,
          resume: null,
        });
        await this.options.store.commitState(run.id, run.scope);
        return;
      }
    }
  }

  /** A finished child keeps no checkpoints. */
  private async discard(run: HeadlessRun): Promise<void> {
    if (run.role !== 'child') return;
    try {
      await this.options.harness.checkpoints?.delete(run.sessionId ?? run.id);
    } catch (error) {
      this.log.warn({ run: run.id, error: String(error) }, '[queue] could not delete checkpoints');
    }
  }

  private async failChild(run: HeadlessRun, error: string, counted: boolean): Promise<void> {
    const at = this.now().toISOString();
    const attempts = run.attempts + (counted ? 1 : 0);
    const dead = counted && attempts >= this.maxAttempts;
    const moved = await this.move(run, ['running', 'paused', 'queued', 'stopped'], {
      state: dead ? 'dead' : 'failed',
      error,
      attempts,
      endedAt: at,
      worker: null,
      resume: null,
      pause: null,
    });
    if (!moved) return;
    if (counted) {
      await this.options.store.putKey({
        scope: run.scope,
        skill: run.skill,
        key: run.key,
        outcome: dead ? 'dead' : 'failed',
        attempts,
        revision: run.skillRevision,
        updatedAt: at,
      });
    }
    await this.discard(run);
    await this.childRested(run.rootId);
  }

  /** A child came to rest: if its parent is asleep and none are left going, wake it. */
  private async childRested(rootId: string): Promise<void> {
    const parent = await this.options.store.get(rootId);
    if (!parent || parent.state !== 'sleeping') return;
    const children = await this.options.store.list({ rootId, role: 'child' });
    if (children.some((child) => LIVE_STATES.includes(child.state))) return;
    await this.wake(parent, children);
  }

  /**
   * Wake every sleeping parent none of whose children is live. A parent is
   * woken by the childRested after its last child comes to rest; this pass,
   * each tick and at recover, wakes one whose childRested never ran to the
   * end (the store failed, or the process running it stopped).
   */
  private async wakeSleepers(): Promise<void> {
    try {
      for (const parent of await this.options.store.list({
        role: 'parent',
        states: ['sleeping'],
      })) {
        await this.childRested(parent.id);
      }
    } catch (error) {
      // Tried again next tick; claiming goes on meanwhile.
      this.log.warn({ error: String(error) }, '[queue] could not wake sleeping parents');
    }
  }

  private async wake(parent: HeadlessRun, children: readonly HeadlessRun[]): Promise<void> {
    const reports = await reportBatches(
      children,
      this.options.skills,
      this.options.lists,
      parent.id
    );
    const moved = await this.move(parent, [parent.state], {
      state: 'queued',
      resume: { kind: 'message', text: wakeMessage(reports) },
      worker: null,
    });
    if (!moved) return;
    for (const child of children) {
      if (!child.reported) await this.options.store.update(child.id, undefined, { reported: true });
    }
    this.kick();
  }

  /**
   * Stop a run where it is: the parent is `stopped`, its running children are
   * asked to stop at their next step, and its queued ones cannot be claimed
   * until it is continued.
   */
  private async stopRun(
    parent: HeadlessRun,
    reason: string,
    rest: { resume?: { kind: 'continue' }; output?: string } = {}
  ): Promise<void> {
    const moved = await this.move(parent, ['running'], {
      state: 'stopped',
      error: reason,
      worker: null,
      resume: rest.resume ?? null,
      ...(rest.output !== undefined ? { output: rest.output } : {}),
    });
    if (!moved) return;
    for (const entry of this.inFlight.values()) {
      if (entry.run.rootId !== parent.id || entry.run.role !== 'child') continue;
      entry.suspend = true;
      entry.session?.requestSuspend();
    }
  }

  // -------------------------------------------------------------------------
  // What a person, or the clock, does to a run
  // -------------------------------------------------------------------------

  /** Counts for a run's batches. */
  async status(rootId: string): Promise<BatchStatus[]> {
    return batchStatuses(
      await this.options.store.list({ rootId, role: 'child' }),
      this.options.skills
    );
  }

  /** Cancel a run and everything under it. Answers how many runs it cancelled. */
  cancel(rootId: string, reason = 'cancelled'): Promise<number> {
    return this.exclusive(async () => {
      const parent = await this.options.store.get(rootId);
      if (!parent) throw new RunStateError(`There is no run ${rootId}`);
      let cancelled = await this.cancelChildrenOf(rootId, reason);
      if (await this.cancelOne(parent, reason)) cancelled++;
      return cancelled;
    });
  }

  /** Cancel a run's unfinished children, or those of one batch, and let the parent hear of it. */
  cancelChildren(rootId: string, batchId?: string): Promise<number> {
    return this.exclusive(async () => {
      const cancelled = await this.cancelChildrenOf(rootId, 'cancelled by its parent', batchId);
      await this.childRested(rootId);
      return cancelled;
    });
  }

  private async cancelChildrenOf(
    rootId: string,
    reason: string,
    batchId?: string
  ): Promise<number> {
    let cancelled = 0;
    for (const child of await liveChildren(this.options.store, rootId, batchId)) {
      if (await this.cancelOne(child, reason)) cancelled++;
    }
    return cancelled;
  }

  private async cancelOne(run: HeadlessRun, reason: string): Promise<boolean> {
    const moved = await this.move(run, OPEN_STATES, {
      state: 'cancelled',
      error: reason,
      endedAt: this.now().toISOString(),
      worker: null,
      resume: null,
      pause: null,
    });
    if (!moved) return false;
    this.inFlight.get(run.id)?.controller.abort();
    await this.discard(run);
    return true;
  }

  /** Continue a stopped run: its held children are released and its parent gets a fresh budget. */
  continueRun(rootId: string): Promise<void> {
    return this.exclusive(async () => {
      const parent = await this.options.store.get(rootId);
      if (!parent || parent.role !== 'parent') throw new RunStateError(`There is no run ${rootId}`);
      if (parent.state !== 'stopped') {
        throw new RunStateError(`Run ${rootId} is ${parent.state}, not stopped`);
      }
      const statuses = await this.status(rootId);
      for (const child of await this.options.store.list({
        rootId,
        role: 'child',
        states: ['stopped'],
      })) {
        await this.move(child, ['stopped'], { state: 'queued' });
      }
      await this.move(parent, ['stopped'], {
        state: 'queued',
        error: null,
        // A turn that failed is carried on; one that ran out of steps had ended, and is told to go on.
        resume: parent.resume ?? {
          kind: 'message',
          text: continueMessage(statuses, parent.error),
        },
      });
      this.kick();
    });
  }

  /**
   * Answer every run of `rootId` paused on `capability`. Allowed, each goes
   * back in the queue to make its write. Denied, a child fails as not
   * approved, and a parent is told no and carries on.
   */
  answer(rootId: string, capability: string, allow: boolean): Promise<number> {
    return this.exclusive(async () => {
      const paused = (await this.options.store.list({ rootId, states: ['paused'] })).filter(
        (run) => run.pause?.capability === capability
      );
      let answered = 0;
      for (const run of paused) {
        if (await this.answerOne(run, allow, 'not approved')) answered++;
      }
      await this.childRested(rootId);
      this.kick();
      return answered;
    });
  }

  private async answerOne(run: HeadlessRun, allow: boolean, refusal: string): Promise<boolean> {
    if (!run.pause) return false;
    if (allow || run.role === 'parent') {
      return this.move(run, ['paused'], {
        state: 'queued',
        resume: { kind: 'answer', interruptId: run.pause.interruptId, allow },
        pause: null,
      });
    }
    const moved = await this.move(run, ['paused'], {
      state: 'failed',
      error: refusal,
      endedAt: this.now().toISOString(),
      pause: null,
      resume: null,
    });
    if (moved) await this.discard(run);
    return moved;
  }

  /** A pause nobody answered in time fails, as not approved. */
  private async expirePauses(): Promise<void> {
    const cutoff = this.now().getTime() - this.pauseTimeoutMs;
    const roots = new Set<string>();
    for (const run of await this.options.store.list({ states: ['paused'] })) {
      if (!run.pause || new Date(run.pause.at).getTime() > cutoff) continue;
      const minutes = Math.round(this.pauseTimeoutMs / 60_000);
      const waited = `${minutes} minute${minutes === 1 ? '' : 's'}`;
      if (await this.answerOne(run, false, `not approved: nobody answered within ${waited}`)) {
        roots.add(run.rootId);
      }
    }
    for (const rootId of roots) await this.childRested(rootId);
  }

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
  recover(): Promise<{ requeued: number; failed: number }> {
    return this.exclusive(async () => {
      let requeued = 0;
      let failed = 0;
      for (const run of await this.options.store.list({ states: ['running'] })) {
        if (this.inFlight.has(run.id)) continue;
        const saved = run.sessionId
          ? await this.options.harness.checkpoints?.load(run.sessionId)
          : undefined;
        let resume: RunPatch['resume'];
        if (saved) {
          const status = saved.session.status;
          if (status === 'running' && run.role === 'child' && saved.checkpoint.committed) {
            await this.failChild(
              run,
              'The worker restarted after this run had made a change. It was not carried on, so the change is not made twice.',
              false
            );
            failed++;
            continue;
          }
          const last = saved.checkpoint.transcript.at(-1);
          const turnOver = !last || (last.role === 'assistant' && !last.toolCalls?.length);
          const planned = run.resume?.kind === 'message' || run.resume?.kind === 'answer';
          // A plan that never began is kept; anything else carries on from the checkpoint.
          resume =
            planned && status !== 'running' && (turnOver || status === 'waiting_approval')
              ? run.resume
              : { kind: 'continue' };
        }
        const moved = await this.move(run, ['running'], {
          state: 'queued',
          worker: null,
          ...(resume ? { resume } : {}),
        });
        if (moved) requeued++;
      }
      // A parent left asleep whose last child finished as the process stopped.
      await this.wakeSleepers();
      this.kick();
      return { requeued, failed };
    });
  }

  /** Whether a run has come to rest for good. */
  static isFinished(run: HeadlessRun): boolean {
    return isTerminal(run.state);
  }
}
