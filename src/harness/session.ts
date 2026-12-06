/**
 * Session
 *
 * One conversation with the agent, spoken in AG-UI. Holds two records of it
 * between turns:
 *
 * - the model's transcript, including the provider-native assistant payloads
 *   and tool results the next turn must replay;
 * - the AG-UI thread a client draws, kept with the same reducer a client
 *   uses (./ag-ui/reducer.ts), so a snapshot the session sends is exactly
 *   what the client would have built.
 *
 * Each user message is sent as operator text. A write that needs approval
 * ends the AG-UI run with an interrupt; `resume` answers it, and the turn
 * carries on in a new run.
 *
 * Turns run one at a time: a send while one is running waits its turn. A
 * session with background work (its subagents) also starts turns itself,
 * when that work has news: see `onAutoTurn`. While the work runs, the
 * model's copy of each opening message ends with its status.
 */
import type {
  AGUIEvent,
  AssistantMessage,
  Interrupt,
  Message,
  ResumeEntry,
  ToolMessage,
  UserMessage,
} from '@ag-ui/core';
import type { ToolVerdict } from '@elicollinson/solenoid-security';
import type { z } from 'zod';
import {
  type Agent,
  AgentAbortedError,
  type ApprovalHandler,
  type ApprovalRequest,
  type ChatImage,
  type ChatMessage,
  type ResumeStepOptions,
  type StepCheckpointEvent,
  type ToolSettledInfo,
} from '../core/index.js';
import { type EncoderSink, TurnEncoder } from './ag-ui/encoder.js';
import { SOLENOID_METADATA_KEY, applyEvent } from './ag-ui/reducer.js';
import type {
  CheckpointKind,
  PendingCheckpointState,
  PendingInterrupt,
  SavedCheckpointMeta,
  SessionStatus,
} from './checkpoints.js';
import { declinedMessage, describeRunError } from './messages.js';
import { type SkillCatalogRuntime, formatSkillInvocationContext } from './skills.js';
import type { ToolGroup } from './toolGroups.js';

/** The interrupt reason for a write waiting on a person. */
export const APPROVAL_REASON = 'tool_approval';

/** What an approval interrupt expects back: `{ approved: boolean }`. */
const APPROVAL_RESPONSE_SCHEMA = {
  type: 'object',
  properties: { approved: { type: 'boolean' } },
  required: ['approved'],
} as const;

export interface SendOptions {
  /** Every AG-UI event of the turn, in order. */
  onEvent: (event: AGUIEvent) => void;
  signal?: AbortSignal;
  /**
   * Who wrote the message, for the injection screen. A person typing to
   * their own agent by default; `agent` for a task one agent hands another;
   * `external` for a message that carries content somebody else wrote (a
   * headless run's input), where a flag stops the turn.
   */
  origin?: 'operator' | 'agent' | 'external';
  /** Images sent with the message. The model reads them; the thread shows the text. */
  images?: ChatImage[];
  /** Kept on the transcript's copy of the message (see ./references.ts). */
  metadata?: Record<string, unknown>;
  /** What the thread shows for this message, when the model's copy carries content a person should not be shown. */
  threadText?: string;
  /** What the turn's answer must match. The answer is then its JSON text. */
  schema?: z.ZodType;
  /** With `schema`: results that may fail it and be sent back before the turn fails. */
  schemaRepairs?: number;
}

/**
 * The turn stopped at a checkpoint and nothing was saved after it, so the
 * session can be opened again from that checkpoint and carried on: after an
 * interrupt its host chose not to wait on (`continueFromInterrupt`), or at a
 * step boundary it was asked to stop at (`continueTurn`).
 */
export class SessionSuspendedError extends Error {
  readonly code = 'SESSION_SUSPENDED';

  constructor(
    readonly at: 'interrupt' | 'step',
    readonly interrupt?: PendingInterrupt
  ) {
    super(
      at === 'interrupt'
        ? 'Session suspended at an interrupt'
        : 'Session suspended at a step boundary'
    );
    this.name = 'SessionSuspendedError';
  }
}

/** One turn's own stop signal, and whether the turn was suspended rather than stopped. */
interface TurnControl {
  signal: AbortSignal;
  suspended: SessionSuspendedError | undefined;
  suspend(at: 'interrupt' | 'step', interrupt?: PendingInterrupt): void;
  release(): void;
}

export interface ExternalTurnToolCall {
  id?: string;
  name: string;
  args: unknown;
  output: string;
  ok?: boolean;
  durationMs?: number;
  kind?: 'read' | 'write';
}

export interface ExternalTurnInput {
  userText?: string;
  assistantText?: string;
  toolCalls?: ExternalTurnToolCall[];
  /** Provenance stamped into `metadata.solenoid.source` (e.g. 'voice', 'deferred_settlement'). */
  source: 'voice' | 'deferred_settlement' | 'external';
  model?: string;
  /**
   * Whether external tool outputs were already screened. Defaults to `false` for voice
   * so unscreened voice tool results are never falsely marked screened.
   */
  screened?: boolean;
  timestamp?: string;
}

export interface SessionCheckpointer {
  save(input: {
    status: SessionStatus;
    kind: CheckpointKind;
    committed?: boolean;
    turnStartSeq?: number;
    transcript: readonly ChatMessage[];
    thread: readonly Message[];
    pending?: PendingCheckpointState | Record<string, unknown>;
  }): Promise<SavedCheckpointMeta>;
  clear?(): Promise<void>;
}

export interface SessionOptions {
  /**
   * Conversation thread ID. Defaults to a fresh UUID; set when resuming a
   * saved session from a checkpoint.
   */
  threadId?: string;
  /** Prior model transcript when resuming a saved session. */
  initialTranscript?: readonly ChatMessage[];
  /** Prior AG-UI message thread when resuming a saved session. */
  initialThread?: readonly Message[];
  /** Restored pending interrupt state when resuming from a Phase 2 `interrupt` checkpoint. */
  initialPending?: PendingCheckpointState;
  /** Restored committed flag when resuming from a Phase 2 `interrupt` checkpoint. */
  initialCommitted?: boolean;
  /** Optional durable checkpointer called at turn (and step) boundaries. */
  checkpoint?: SessionCheckpointer;
  /**
   * Who is asked about a write. By default each ask ends the AG-UI run with
   * an interrupt for the client to answer with `resume`; with nobody there to
   * answer (an unattended CLI run, a subagent) pass a handler instead, such
   * as `declineUnattended`.
   */
  approve?: ApprovalHandler;
  /**
   * What stands in front of whoever is asked: given that asker (`approve`,
   * else the interrupt), returns the handler the run uses. Wrap the asker,
   * never drop it. The harness puts its standing rules here
   * (./permissions.ts); to change who is asked, set `approve`.
   */
  policy?: (ask: ApprovalHandler) => ApprovalHandler;
  /**
   * Asked when a write stops for a person, once its interrupt checkpoint is
   * saved. `wait` (the default) holds the turn for `resume`. `suspend` ends
   * it there with SessionSuspendedError, leaving that checkpoint as the
   * session's last word: for a host with nobody at the other end, which
   * answers later by opening the session again (`continueFromInterrupt`).
   */
  onInterrupt?: (interrupt: PendingInterrupt) => 'wait' | 'suspend' | Promise<'wait' | 'suspend'>;
  /** Ephemeral per-turn context appended to latest user message (KV-cache friendly). */
  turnContext?: () => string | undefined;
  /** Optional runtime skill catalog enabling direct `/<skill-name>` slash invocation. */
  skillRuntime?: SkillCatalogRuntime;
  /** Profile's permitted tool groups, used to include paired briefings on `/<skill-name>`. */
  toolGroups?: readonly ToolGroup[];
  /** Hook fired when a tool settles. */
  onToolSettled?: (info: ToolSettledInfo) => void | Promise<void>;
  /** Called once by `close`, for whatever the session holds (its subagents). */
  onClose?: () => void;
  /** Work running beside the conversation that the model should hear about. */
  background?: Background;
}

/** Work a session runs beside the conversation: its subagents. */
export interface Background {
  /**
   * What has happened that the model has not been told yet (subagents that
   * finished), taken once: a later call does not return it again.
   * Undefined when there is none.
   */
  takeNews(): string | undefined;
  /** Settles once no work is left that could make news. */
  idle(): Promise<void>;
  /** Call `listener` whenever there may be news. */
  onNews(listener: () => void): void;
  /**
   * Where the work stands, while any runs: added to the model's copy of
   * every message that opens a turn, so its picture stays current.
   */
  status(): string | undefined;
}

type OpeningRole = 'user' | 'developer';

const noop = () => {};

/**
 * A turn the session starts itself, for its client to run as it runs
 * `send`: with its own event handler and stop signal. Call it straight away.
 */
export type AutoTurn = (options: Omit<SendOptions, 'origin'>) => Promise<string>;

/** An approval policy for a session nobody is attending: decline every write, saying so. */
export function declineUnattended(request: ApprovalRequest): ToolVerdict {
  return { allow: false, tell: declinedMessage(request.tool, 'unattended') };
}

/**
 * The answer to an approval interrupt: allowed, declined by the person, or
 * left unanswered because nobody is there to ask (an unattended run).
 */
export function approvalAnswer(
  interruptId: string,
  answer: 'allow' | 'decline' | 'unattended'
): ResumeEntry {
  return answer === 'unattended'
    ? { interruptId, status: 'cancelled' }
    : { interruptId, status: 'resolved', payload: { approved: answer === 'allow' } };
}

/**
 * One agent run as an AG-UI turn: open it with `opening`, hand `run` the
 * encoder to feed the agent's events to, and end the stream the way the run
 * ended (answered, stopped or failed). The run's error is rethrown once the
 * stream has reported it.
 */
export async function encodeTurn<T>(
  threadId: string,
  sink: EncoderSink,
  opening: { text: string; role: OpeningRole },
  run: (encoder: TurnEncoder) => Promise<T>
): Promise<T> {
  const encoder = new TurnEncoder(threadId, sink);
  // Synchronous up to the run's first await, so a client draws the opening
  // message the moment the turn is asked for.
  encoder.startTurn({ id: crypto.randomUUID(), ...opening });
  try {
    const result = await run(encoder);
    encoder.complete();
    return result;
  } catch (error) {
    if (error instanceof AgentAbortedError || error instanceof SessionSuspendedError) {
      encoder.cancel();
    } else encoder.fail(describeRunError(error), (error as { code?: string }).code);
    throw error;
  }
}

/** A turn's answer as text: a structured answer is its JSON. */
const answerText = (output: unknown): string =>
  typeof output === 'string' ? output : JSON.stringify(output);

/**
 * A transcript without an assistant step whose tool calls were never all
 * answered, or anything after it: what a turn cut off mid-step is carried on
 * from, so the model asks for the step again.
 */
function withoutUnansweredCalls(transcript: readonly ChatMessage[]): ChatMessage[] {
  const answered = new Set(transcript.map((m) => m.toolCallId));
  const cut = transcript.findIndex(
    (m) => m.role === 'assistant' && m.toolCalls?.some((call) => !answered.has(call.id))
  );
  return (cut === -1 ? transcript : transcript.slice(0, cut)).map((m) => ({ ...m }));
}

export class Session {
  readonly threadId: string;
  private transcript: ChatMessage[] = [];
  private thread: Message[] = [];
  private readonly pending = new Map<string, (entry: ResumeEntry) => void>();
  private readonly activeInterrupts = new Map<string, PendingInterrupt>();
  private restoredPending: PendingCheckpointState | undefined;
  private restoredCommitted = false;

  private closed = false;
  /** Set by `requestSuspend`: the turn running now stops at its next step boundary. */
  private suspendRequested = false;
  /**
   * Settles once the turn running now has ended and any news turn after it
   * has started; undefined while no turn runs.
   */
  private running: Promise<void> | undefined;
  private autoTurn: ((turn: AutoTurn) => void) | undefined;

  constructor(
    private readonly agent: Agent,
    private readonly options: SessionOptions = {}
  ) {
    this.threadId = options.threadId ?? crypto.randomUUID();
    if (options.initialTranscript) {
      this.transcript = options.initialTranscript.map((m) => ({ ...m }));
    }
    if (options.initialThread) {
      this.thread = [...options.initialThread];
    }
    if (options.initialPending) {
      this.restoredPending = options.initialPending;
    }
    if (options.initialCommitted !== undefined) {
      this.restoredCommitted = options.initialCommitted;
    }
    options.background?.onNews(() => this.notify());
  }

  /** Names of every tool this session's agent can call: those it holds, then those in its groups. */
  get toolNames(): string[] {
    return this.agent.toolDefinitions.map((tool) => tool.function.name);
  }

  /** Release what the session holds. Once only. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.options.onClose?.();
  }

  /**
   * Run turns the session starts itself: when its background work has news
   * and no turn is running, `handler` is called with the turn to run.
   * Without a handler, news waits until one is set.
   * Returns the call that removes the handler.
   */
  onAutoTurn(handler: (turn: AutoTurn) => void): () => void {
    this.autoTurn = handler;
    this.notify();
    return () => {
      if (this.autoTurn === handler) this.autoTurn = undefined;
    };
  }

  /**
   * Settles once the session has nothing left to do: no turn running, no
   * background work, and no news waiting for a turn.
   */
  async idle(): Promise<void> {
    for (;;) {
      await this.running;
      await this.options.background?.idle();
      // Work that has just finished started its news turn as it finished.
      if (!this.running) return;
    }
  }

  /**
   * There may be news: start a turn for it, unless one is running, whose
   * end looks again.
   */
  private notify(): void {
    if (this.closed || this.running || !this.autoTurn) return;
    const news = this.options.background?.takeNews();
    if (!news) return;
    this.autoTurn((options) => this.run(news, 'developer', { ...options, origin: 'agent' }));
  }

  /** The AG-UI thread so far. */
  get messages(): readonly Message[] {
    return this.thread;
  }

  /** The model's conversation transcript so far. */
  get transcriptMessages(): readonly ChatMessage[] {
    return this.transcript;
  }

  /**
   * Run one turn. Resolves once the agent has answered, across any
   * interrupts in between; rejects with the error that ended it, after the
   * stream has reported it (RUN_ERROR, or a cancelled RUN_FINISHED).
   */
  send(text: string, options: SendOptions): Promise<string> {
    return this.run(text, 'user', options);
  }

  private async run(text: string, role: OpeningRole, options: SendOptions): Promise<string> {
    // Not awaited when idle, so the first turn still starts synchronously.
    while (this.running) await this.running;
    const turn = this.turn(text, role, options);
    this.running = turn.then(noop, noop).then(() => {
      this.running = undefined;
      this.notify();
    });
    return turn;
  }

  /**
   * Stop the turn running now at its next step boundary: once the tool calls
   * of the step in progress have finished and their checkpoint is saved. The
   * turn rejects with SessionSuspendedError and `continueTurn` carries it on.
   * A turn that ends before another step simply ends.
   */
  requestSuspend(): void {
    if (this.running) this.suspendRequested = true;
  }

  /** The turn's own signal, following the caller's, so the session can end the turn itself. */
  private openControl(signal?: AbortSignal): TurnControl {
    const controller = new AbortController();
    const forward = () => controller.abort(signal?.reason);
    if (signal?.aborted) forward();
    else signal?.addEventListener('abort', forward, { once: true });
    const control: TurnControl = {
      signal: controller.signal,
      suspended: undefined,
      suspend: (at, interrupt) => {
        control.suspended = new SessionSuspendedError(at, interrupt);
        this.suspendRequested = false;
        controller.abort();
      },
      release: () => signal?.removeEventListener('abort', forward),
    };
    return control;
  }

  /**
   * The context a turn's model calls carry: the profile's own, and the
   * instructions of the skill the person invoked with `/<skill-name>` when
   * `opening` is such a line.
   */
  private async turnContextFor(
    opening: string | undefined
  ): Promise<(() => string | undefined) | undefined> {
    const base = this.options.turnContext;
    const invoked = opening ? await this.options.skillRuntime?.resolveSlash(opening) : null;
    if (!invoked) return base;
    const groupsByName = new Map((this.options.toolGroups ?? []).map((g) => [g.name, g]));
    const pairedGroups = (invoked.skill.toolGroups ?? [])
      .map((name) => groupsByName.get(name))
      .filter((g): g is ToolGroup => Boolean(g));
    const skillContext = formatSkillInvocationContext(invoked.skill, invoked.args, pairedGroups);
    return () => [base?.(), skillContext].filter(Boolean).join('\n\n');
  }

  private async turn(
    text: string,
    role: OpeningRole,
    {
      onEvent,
      signal,
      origin = 'operator',
      images,
      metadata,
      threadText,
      schema,
      schemaRepairs,
    }: SendOptions
  ): Promise<string> {
    // The model reads where the background work stands with this message,
    // in the same message rather than one of its own, since some chat
    // templates (Gemma's) refuse two user messages in a row. The transcript
    // keeps the words alone, so old snapshots never contradict the current.
    const status = this.options.background?.status();
    const user: ChatMessage = {
      role: 'user',
      content: text,
      origin,
      ...(images?.length ? { images } : {}),
      ...(metadata ? { metadata } : {}),
    };
    const sent: ChatMessage = status ? { ...user, content: `${text}\n\n${status}` } : user;
    // Resolve explicit `/<skill-name> [args]` slash invocations for user turns.
    // Instructions flow through ephemeral `turnContext` so static system prompts
    // stay KV-cache immutable and the saved transcript keeps the user's raw line.
    const composedTurnContext = await this.turnContextFor(role === 'user' ? text : undefined);
    // The agent copies its input, so the sent message is found by its text.
    const kept = (messages: readonly ChatMessage[]) => {
      const at = messages.findLastIndex((m) => m.role === 'user' && m.content === sent.content);
      return messages.map((m, i) => (i === at ? { ...m, content: text } : { ...m }));
    };
    const sink: EncoderSink = {
      emit: (event) => {
        this.thread = applyEvent(this.thread, event);
        onEvent(event);
      },
      thread: () => this.thread,
    };
    // Saved where the turn starts and however it ends, after the stream has
    // reported the end, so a resumed thread holds the whole turn. A turn that
    // never opened (the client's handler threw on an opening event) saves nothing.
    let opened = false;
    let turnStart: SavedCheckpointMeta | undefined;
    let turnCommitted = false;
    let lastCommittedTranscript: ChatMessage[] | undefined;
    let ended: SessionStatus = 'idle';
    const control = this.openControl(signal);
    this.suspendRequested = false;
    const opening = { text: threadText ?? text, role };
    try {
      return await encodeTurn(this.threadId, sink, opening, async (encoder) => {
        opened = true;
        turnStart = await this.saveCheckpoint({
          status: 'running',
          kind: 'turn_start',
          committed: false,
          transcript: [...this.transcript, user],
          thread: this.thread,
        });
        const turnStartSeq = turnStart?.turnStartSeq;
        const onStepCheckpoint = async (event: StepCheckpointEvent) => {
          turnCommitted = turnCommitted || event.committed;
          const snapshot = kept(event.messages);
          if (turnCommitted) lastCommittedTranscript = snapshot;
          if (event.kind === 'step_assistant' && !event.messages.at(-1)?.toolCalls?.length) {
            return;
          }
          const suspending = event.kind === 'step_tools' && this.suspendRequested;
          await this.saveCheckpoint({
            status: suspending ? 'idle' : 'running',
            kind: event.kind,
            committed: turnCommitted,
            turnStartSeq,
            transcript: snapshot,
            thread: this.thread,
          });
          if (suspending) control.suspend('step');
        };
        const ask: ApprovalHandler =
          this.options.approve ??
          ((request) => this.interrupt(request, encoder, control, turnStartSeq, kept));
        try {
          const result = await this.agent.runMessages([...this.transcript, sent], {
            signal: control.signal,
            onEvent: (event) => encoder.handle(event),
            approve: this.options.policy?.(ask) ?? ask,
            ...(composedTurnContext ? { turnContext: composedTurnContext } : {}),
            onToolSettled: this.options.onToolSettled,
            onStepCheckpoint,
            ...(schema ? { schema, schemaRepairs } : {}),
          });
          // It answered before it could stop: there is nothing left to carry on.
          control.suspended = undefined;
          this.transcript = kept(result.messages);
          return answerText(result.output);
        } catch (error) {
          // Suspended: the checkpoint it stopped at stands, and nothing is rolled back.
          if (control.suspended) throw control.suspended;
          // The turn's work is lost unless writes already committed, but what was asked
          // is kept so a follow-up ("try again", "continue") still has its context.
          this.transcript = lastCommittedTranscript ?? [...this.transcript, user];
          throw error;
        }
      });
    } catch (error) {
      if (!(error instanceof AgentAbortedError) && !(error instanceof SessionSuspendedError)) {
        ended = 'failed';
      }
      throw error;
    } finally {
      control.release();
      if (opened && !control.suspended) {
        await this.saveCheckpoint({
          status: ended,
          kind: 'turn_end',
          committed: turnCommitted,
          turnStartSeq: turnStart?.turnStartSeq,
          transcript: this.transcript,
          thread: this.thread,
        });
      }
    }
  }

  private async saveCheckpoint(
    input: Parameters<SessionCheckpointer['save']>[0]
  ): Promise<SavedCheckpointMeta | undefined> {
    if (!this.options.checkpoint) return undefined;
    try {
      return await this.options.checkpoint.save(input);
    } catch {
      return undefined;
    }
  }

  /** Pending interrupts: both live active interrupts and any restored from a durable checkpoint. */
  get pendingInterrupts(): readonly PendingInterrupt[] {
    const live = [...this.activeInterrupts.values()];
    const restored = this.restoredPending?.interrupts ?? [];
    if (!live.length) return restored;
    if (!restored.length) return live;
    const seen = new Set(live.map((item) => item.interruptId));
    return [...live, ...restored.filter((item) => !seen.has(item.interruptId))];
  }

  /**
   * Append an externally-produced turn (e.g. Gemini Live voice or deferred subagent
   * write settlement) serialized behind the session's turn queue and persisted via
   * checkpoint with `metadata.solenoid.source`.
   */
  async appendExternalTurn(input: ExternalTurnInput): Promise<void> {
    while (this.running) await this.running;
    const work = this.commitExternalTurn(input);
    this.running = work.then(noop, noop).then(() => {
      this.running = undefined;
      this.notify();
    });
    return work;
  }

  private async commitExternalTurn(input: ExternalTurnInput): Promise<void> {
    const solenoid: Record<string, unknown> = {
      source: input.source,
      ...(input.model ? { model: input.model } : {}),
      ...(input.timestamp ? { timestamp: input.timestamp } : {}),
    };
    const metadata: Record<string, unknown> = { [SOLENOID_METADATA_KEY]: solenoid };
    const toolScreened = input.screened ?? false;

    if (input.userText) {
      const userChat: ChatMessage = {
        role: 'user',
        content: input.userText,
        origin: 'operator',
        ...(input.screened !== undefined ? { screened: input.screened } : {}),
        metadata,
      };
      const userThread: UserMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content: input.userText,
        metadata,
      };
      this.transcript.push(userChat);
      this.thread.push(userThread);
    }

    if (input.toolCalls?.length) {
      const normalized = input.toolCalls.map((tc) => ({
        id: tc.id ?? crypto.randomUUID(),
        tc,
      }));
      const callerChat: ChatMessage = {
        role: 'assistant',
        content: '',
        toolCalls: normalized.map(({ id, tc }) => ({
          id,
          name: tc.name,
          arguments: tc.args,
        })),
        ...(input.screened !== undefined ? { screened: input.screened } : {}),
        metadata,
      };
      const callerThread: AssistantMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        toolCalls: normalized.map(({ id, tc }) => ({
          id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {}),
          },
        })),
        metadata,
      };
      this.transcript.push(callerChat);
      this.thread.push(callerThread);

      for (const { id, tc } of normalized) {
        const toolChat: ChatMessage = {
          role: 'tool',
          toolCallId: id,
          toolName: tc.name,
          content: tc.output,
          screened: toolScreened,
          metadata,
        };
        const toolThread: ToolMessage = {
          id: `${id}:result`,
          role: 'tool',
          toolCallId: id,
          content: tc.output,
          ...(tc.ok === false ? { error: tc.output } : {}),
          metadata: {
            [SOLENOID_METADATA_KEY]: {
              ...solenoid,
              ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
            },
          },
        };
        this.transcript.push(toolChat);
        this.thread.push(toolThread);
      }
    }

    if (input.assistantText) {
      const assistantChat: ChatMessage = {
        role: 'assistant',
        content: input.assistantText,
        ...(input.screened !== undefined ? { screened: input.screened } : {}),
        metadata,
      };
      const assistantThread: AssistantMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: input.assistantText,
        metadata,
      };
      this.transcript.push(assistantChat);
      this.thread.push(assistantThread);
    }

    const committed = Boolean(input.toolCalls?.some((tc) => tc.kind === 'write'));
    await this.saveCheckpoint({
      status: 'idle',
      kind: 'turn_end',
      committed,
      transcript: this.transcript,
      thread: this.thread,
    });
  }

  /**
   * Continue a session that was resumed from a durable Phase 2 `interrupt` checkpoint
   * after a process restart (no in-memory waiter exists).
   */
  async continueFromInterrupt(entries: ResumeEntry[], options: SendOptions): Promise<string> {
    return this.queueResumedTurn(options, entries);
  }

  /**
   * Carry on a turn that was cut off at a checkpoint (a suspension at a step
   * boundary, a restart, a model server that went away): no message is added,
   * and the model is asked again from where the transcript stands. A step
   * whose tool calls never all finished is dropped first, so the model asks
   * for it again; with nothing committed in the turn, nothing is repeated
   * that changed anything.
   */
  async continueTurn(options: SendOptions): Promise<string> {
    return this.queueResumedTurn(options);
  }

  private async queueResumedTurn(options: SendOptions, entries?: ResumeEntry[]): Promise<string> {
    while (this.running) await this.running;
    const turn = this.resumeTurn(options, entries);
    this.running = turn.then(noop, noop).then(() => {
      this.running = undefined;
      this.notify();
    });
    return turn;
  }

  private async resumeTurn(
    { onEvent, signal, schema, schemaRepairs }: SendOptions,
    entries?: ResumeEntry[]
  ): Promise<string> {
    let resumeStep: ResumeStepOptions | undefined;
    let turnStartSeq: number | undefined;
    let turnCommitted = this.restoredCommitted;
    if (entries) {
      const restored = this.restoredPending;
      if (!restored?.interrupts.length) {
        throw new Error('No restored pending interrupt to continue');
      }
      const entry = entries[0];
      if (!entry) {
        throw new Error('At least one resume entry is required to continue from interrupt');
      }
      const pendingInterrupt = restored.interrupts.find(
        (item) => item.interruptId === entry.interruptId
      );
      if (!pendingInterrupt) {
        throw new Error(`No restored interrupt waiting with id ${entry.interruptId}`);
      }
      turnStartSeq = restored.turnStartSeq;
      turnCommitted = Boolean(restored.committed || this.restoredCommitted);
      resumeStep = {
        toolCallId: pendingInterrupt.toolCallId,
        verdict: verdictFor(entry, pendingInterrupt.tool),
        completedResults: restored.completedResults,
        committed: turnCommitted,
      };
    } else {
      const transcript = withoutUnansweredCalls(this.transcript);
      const last = transcript.at(-1);
      if (!last || (last.role === 'assistant' && !last.toolCalls?.length)) {
        throw new Error('Nothing to continue: this session has no turn in progress');
      }
      this.transcript = transcript;
    }
    let lastCommittedTranscript: ChatMessage[] | undefined;
    // A turn that paused on an approval is still the turn the person opened
    // with `/<skill-name>`, so it continues with that skill's instructions.
    const opener = this.transcript.findLast((m) => m.role === 'user');
    const resumedTurnContext = await this.turnContextFor(
      opener?.origin === 'operator' && typeof opener.content === 'string'
        ? opener.content
        : undefined
    );

    this.restoredPending = undefined;
    this.restoredCommitted = false;

    const sink: EncoderSink = {
      emit: (event) => {
        this.thread = applyEvent(this.thread, event);
        onEvent(event);
      },
      thread: () => this.thread,
    };
    const encoder = new TurnEncoder(this.threadId, sink);
    const control = this.openControl(signal);
    this.suspendRequested = false;
    let opened = false;
    let ended: SessionStatus = 'idle';

    try {
      encoder.startRun();
      opened = true;

      const onStepCheckpoint = async (event: StepCheckpointEvent) => {
        turnCommitted = turnCommitted || event.committed;
        const snapshot = event.messages.map((m) => ({ ...m }));
        if (turnCommitted) lastCommittedTranscript = snapshot;
        if (event.kind === 'step_assistant' && !event.messages.at(-1)?.toolCalls?.length) {
          return;
        }
        const suspending = event.kind === 'step_tools' && this.suspendRequested;
        await this.saveCheckpoint({
          status: suspending ? 'idle' : 'running',
          kind: event.kind,
          committed: turnCommitted,
          turnStartSeq,
          transcript: snapshot,
          thread: this.thread,
        });
        if (suspending) control.suspend('step');
      };

      const ask: ApprovalHandler =
        this.options.approve ??
        ((request) => this.interrupt(request, encoder, control, turnStartSeq));

      const result = await this.agent.runMessages(this.transcript, {
        signal: control.signal,
        onEvent: (event) => encoder.handle(event),
        approve: this.options.policy?.(ask) ?? ask,
        ...(resumedTurnContext ? { turnContext: resumedTurnContext } : {}),
        onToolSettled: this.options.onToolSettled,
        onStepCheckpoint,
        ...(resumeStep ? { resumeStep } : {}),
        ...(schema ? { schema, schemaRepairs } : {}),
      });

      control.suspended = undefined;
      this.transcript = result.messages;
      encoder.complete();
      return answerText(result.output);
    } catch (error) {
      if (control.suspended) {
        encoder.cancel();
        throw control.suspended;
      }
      if (lastCommittedTranscript) this.transcript = lastCommittedTranscript;
      if (error instanceof AgentAbortedError) {
        encoder.cancel();
      } else {
        ended = 'failed';
        encoder.fail(describeRunError(error), (error as { code?: string }).code);
      }
      throw error;
    } finally {
      control.release();
      if (opened && !control.suspended) {
        await this.saveCheckpoint({
          status: ended,
          kind: 'turn_end',
          committed: turnCommitted,
          turnStartSeq,
          transcript: this.transcript,
          thread: this.thread,
        });
      }
    }
  }

  /** Answer interrupts the last run ended on. Each opens the run that continues it. */
  resume(entries: ResumeEntry[]): void {
    for (const entry of entries) {
      const answer = this.pending.get(entry.interruptId);
      if (!answer) throw new Error(`No interrupt is waiting with id ${entry.interruptId}`);
      answer(entry);
    }
  }

  clear(): void {
    this.transcript = [];
    this.thread = [];
    this.restoredPending = undefined;
    this.restoredCommitted = false;
    this.activeInterrupts.clear();
    void this.options.checkpoint?.clear?.().catch(noop);
  }

  /**
   * A write waiting on a person: persist a durable interrupt checkpoint, end the
   * AG-UI run with an interrupt, and hold the agent's call until `resume` answers
   * it or the turn is stopped.
   */
  private async interrupt(
    request: ApprovalRequest,
    encoder: TurnEncoder,
    control: TurnControl,
    turnStartSeq?: number,
    normalize: (messages: readonly ChatMessage[]) => ChatMessage[] = (m) => m.map((x) => ({ ...x }))
  ): Promise<ToolVerdict> {
    const interrupt: Interrupt = {
      id: `approval:${request.toolCallId}`,
      reason: APPROVAL_REASON,
      message: `Allow ${request.tool}? ${request.description.split('\n')[0] ?? ''}`.trim(),
      toolCallId: request.toolCallId,
      responseSchema: APPROVAL_RESPONSE_SCHEMA,
    };
    const pendingInterrupt: PendingInterrupt = {
      interruptId: interrupt.id,
      toolCallId: request.toolCallId,
      tool: request.tool,
      args: request.args,
      description: request.description,
    };
    const snapshot = request.checkpointSnapshot;
    const committed = snapshot?.committed ?? false;
    const pendingState: PendingCheckpointState = {
      interrupts: [pendingInterrupt],
      completedResults: [...(snapshot?.completedResults ?? [])],
      committed,
      ...(turnStartSeq !== undefined ? { turnStartSeq } : {}),
    };
    const transcript = snapshot ? normalize(snapshot.messages) : this.transcript;

    this.activeInterrupts.set(interrupt.id, pendingInterrupt);
    await this.saveCheckpoint({
      status: 'waiting_approval',
      kind: 'interrupt',
      committed,
      turnStartSeq,
      transcript,
      thread: this.thread,
      pending: pendingState,
    });

    if (request.signal.aborted) {
      this.activeInterrupts.delete(interrupt.id);
      return { allow: false, tell: declinedMessage(request.tool, 'declined') };
    }

    // Nobody to wait on: the checkpoint just saved is where the session
    // stops. The refusal below never reaches the model, since the turn ends
    // before its step does; it is answered when the session is opened again.
    if ((await this.options.onInterrupt?.(pendingInterrupt)) === 'suspend') {
      this.activeInterrupts.delete(interrupt.id);
      control.suspend('interrupt', pendingInterrupt);
      return { allow: false, tell: declinedMessage(request.tool, 'unattended') };
    }

    return new Promise<ToolVerdict>((resolve) => {
      const settle = (verdict: ToolVerdict) => {
        request.signal.removeEventListener('abort', onAbort);
        this.pending.delete(interrupt.id);
        this.activeInterrupts.delete(interrupt.id);
        resolve(verdict);
      };
      // Stopped while waiting: nothing ran, and the loop sees the abort next.
      const onAbort = () =>
        settle({ allow: false, tell: declinedMessage(request.tool, 'declined') });
      request.signal.addEventListener('abort', onAbort, { once: true });
      // Registered before the run ends, so a client may answer from inside
      // its RUN_FINISHED handler.
      this.pending.set(interrupt.id, (entry) => {
        encoder.startRun();
        settle(verdictFor(entry, request.tool));
      });
      encoder.pause([interrupt]);
    });
  }
}

/** The reading of `approvalAnswer`: only a resolved `approved: true` allows the call. */
function verdictFor(entry: ResumeEntry, tool: string): ToolVerdict {
  if (entry.status === 'resolved' && (entry.payload as { approved?: unknown })?.approved === true) {
    return { allow: true };
  }
  return {
    allow: false,
    tell: declinedMessage(tool, entry.status === 'cancelled' ? 'unattended' : 'declined'),
  };
}
