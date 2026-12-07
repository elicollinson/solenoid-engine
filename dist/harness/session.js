import { AgentAbortedError, } from '../core/index.js';
import { TurnEncoder } from './ag-ui/encoder.js';
import { SOLENOID_METADATA_KEY, applyEvent } from './ag-ui/reducer.js';
import { declinedMessage, describeRunError } from './messages.js';
import { formatSkillInvocationContext } from './skills.js';
/** The interrupt reason for a write waiting on a person. */
export const APPROVAL_REASON = 'tool_approval';
/** What an approval interrupt expects back: `{ approved: boolean }`. */
const APPROVAL_RESPONSE_SCHEMA = {
    type: 'object',
    properties: { approved: { type: 'boolean' } },
    required: ['approved'],
};
/**
 * The turn stopped at a checkpoint and nothing was saved after it, so the
 * session can be opened again from that checkpoint and carried on: after an
 * interrupt its host chose not to wait on (`continueFromInterrupt`), or at a
 * step boundary it was asked to stop at (`continueTurn`).
 */
export class SessionSuspendedError extends Error {
    at;
    interrupt;
    code = 'SESSION_SUSPENDED';
    constructor(at, interrupt) {
        super(at === 'interrupt'
            ? 'Session suspended at an interrupt'
            : 'Session suspended at a step boundary');
        this.at = at;
        this.interrupt = interrupt;
        this.name = 'SessionSuspendedError';
    }
}
const noop = () => { };
/** An approval policy for a session nobody is attending: decline every write, saying so. */
export function declineUnattended(request) {
    return { allow: false, tell: declinedMessage(request.tool, 'unattended') };
}
/**
 * The answer to an approval interrupt: allowed, declined by the person, or
 * left unanswered because nobody is there to ask (an unattended run).
 */
export function approvalAnswer(interruptId, answer) {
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
export async function encodeTurn(threadId, sink, opening, run) {
    const encoder = new TurnEncoder(threadId, sink);
    // Synchronous up to the run's first await, so a client draws the opening
    // message the moment the turn is asked for.
    encoder.startTurn({ id: crypto.randomUUID(), ...opening });
    try {
        const result = await run(encoder);
        encoder.complete();
        return result;
    }
    catch (error) {
        if (error instanceof AgentAbortedError || error instanceof SessionSuspendedError) {
            encoder.cancel();
        }
        else
            encoder.fail(describeRunError(error), error.code);
        throw error;
    }
}
/** A turn's answer as text: a structured answer is its JSON. */
const answerText = (output) => typeof output === 'string' ? output : JSON.stringify(output);
/**
 * A transcript without an assistant step whose tool calls were never all
 * answered, or anything after it: what a turn cut off mid-step is carried on
 * from, so the model asks for the step again.
 */
function withoutUnansweredCalls(transcript) {
    const answered = new Set(transcript.map((m) => m.toolCallId));
    const cut = transcript.findIndex((m) => m.role === 'assistant' && m.toolCalls?.some((call) => !answered.has(call.id)));
    return (cut === -1 ? transcript : transcript.slice(0, cut)).map((m) => ({ ...m }));
}
export class Session {
    agent;
    options;
    threadId;
    transcript = [];
    thread = [];
    pending = new Map();
    activeInterrupts = new Map();
    restoredPending;
    restoredCommitted = false;
    closed = false;
    /** Set by `requestSuspend`: the turn running now stops at its next step boundary. */
    suspendRequested = false;
    /**
     * Settles once the turn running now has ended and any news turn after it
     * has started; undefined while no turn runs.
     */
    running;
    autoTurn;
    constructor(agent, options = {}) {
        this.agent = agent;
        this.options = options;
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
    get toolNames() {
        return this.agent.toolDefinitions.map((tool) => tool.function.name);
    }
    /** Release what the session holds. Once only. */
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.options.onClose?.();
    }
    /**
     * Run turns the session starts itself: when its background work has news
     * and no turn is running, `handler` is called with the turn to run.
     * Without a handler, news waits until one is set.
     * Returns the call that removes the handler.
     */
    onAutoTurn(handler) {
        this.autoTurn = handler;
        this.notify();
        return () => {
            if (this.autoTurn === handler)
                this.autoTurn = undefined;
        };
    }
    /**
     * Settles once the session has nothing left to do: no turn running, no
     * background work, and no news waiting for a turn.
     */
    async idle() {
        for (;;) {
            await this.running;
            await this.options.background?.idle();
            // Work that has just finished started its news turn as it finished.
            if (!this.running)
                return;
        }
    }
    /**
     * There may be news: start a turn for it, unless one is running, whose
     * end looks again.
     */
    notify() {
        if (this.closed || this.running || !this.autoTurn)
            return;
        const news = this.options.background?.takeNews();
        if (!news)
            return;
        this.autoTurn((options) => this.run(news, 'developer', { ...options, origin: 'agent' }));
    }
    /** The AG-UI thread so far. */
    get messages() {
        return this.thread;
    }
    /** The model's conversation transcript so far. */
    get transcriptMessages() {
        return this.transcript;
    }
    /**
     * Run one turn. Resolves once the agent has answered, across any
     * interrupts in between; rejects with the error that ended it, after the
     * stream has reported it (RUN_ERROR, or a cancelled RUN_FINISHED).
     */
    send(text, options) {
        return this.run(text, 'user', options);
    }
    async run(text, role, options) {
        // Not awaited when idle, so the first turn still starts synchronously.
        while (this.running)
            await this.running;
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
    requestSuspend() {
        if (this.running)
            this.suspendRequested = true;
    }
    /** The turn's own signal, following the caller's, so the session can end the turn itself. */
    openControl(signal) {
        const controller = new AbortController();
        const forward = () => controller.abort(signal?.reason);
        if (signal?.aborted)
            forward();
        else
            signal?.addEventListener('abort', forward, { once: true });
        const control = {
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
    async turnContextFor(opening) {
        const base = this.options.turnContext;
        const invoked = opening ? await this.options.skillRuntime?.resolveSlash(opening) : null;
        if (!invoked)
            return base;
        const groupsByName = new Map((this.options.toolGroups ?? []).map((g) => [g.name, g]));
        const pairedGroups = (invoked.skill.toolGroups ?? [])
            .map((name) => groupsByName.get(name))
            .filter((g) => Boolean(g));
        const skillContext = formatSkillInvocationContext(invoked.skill, invoked.args, pairedGroups);
        return () => [base?.(), skillContext].filter(Boolean).join('\n\n');
    }
    async turn(text, role, { onEvent, signal, origin = 'operator', images, metadata, threadText, schema, schemaRepairs, }) {
        // The model reads where the background work stands with this message,
        // in the same message rather than one of its own, since some chat
        // templates (Gemma's) refuse two user messages in a row. The transcript
        // keeps the words alone, so old snapshots never contradict the current.
        const status = this.options.background?.status();
        const user = {
            role: 'user',
            content: text,
            origin,
            ...(images?.length ? { images } : {}),
            ...(metadata ? { metadata } : {}),
        };
        const sent = status ? { ...user, content: `${text}\n\n${status}` } : user;
        // Resolve explicit `/<skill-name> [args]` slash invocations for user turns.
        // Instructions flow through ephemeral `turnContext` so static system prompts
        // stay KV-cache immutable and the saved transcript keeps the user's raw line.
        const composedTurnContext = await this.turnContextFor(role === 'user' ? text : undefined);
        // The agent copies its input, so the sent message is found by its text.
        const kept = (messages) => {
            const at = messages.findLastIndex((m) => m.role === 'user' && m.content === sent.content);
            return messages.map((m, i) => (i === at ? { ...m, content: text } : { ...m }));
        };
        const sink = {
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
        let turnStart;
        let turnCommitted = false;
        let lastCommittedTranscript;
        let ended = 'idle';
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
                const onStepCheckpoint = async (event) => {
                    turnCommitted = turnCommitted || event.committed;
                    const snapshot = kept(event.messages);
                    if (turnCommitted)
                        lastCommittedTranscript = snapshot;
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
                    if (suspending)
                        control.suspend('step');
                };
                const ask = this.options.approve ??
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
                }
                catch (error) {
                    // Suspended: the checkpoint it stopped at stands, and nothing is rolled back.
                    if (control.suspended)
                        throw control.suspended;
                    // The turn's work is lost unless writes already committed, but what was asked
                    // is kept so a follow-up ("try again", "continue") still has its context.
                    this.transcript = lastCommittedTranscript ?? [...this.transcript, user];
                    throw error;
                }
            });
        }
        catch (error) {
            if (!(error instanceof AgentAbortedError) && !(error instanceof SessionSuspendedError)) {
                ended = 'failed';
            }
            throw error;
        }
        finally {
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
    async saveCheckpoint(input) {
        if (!this.options.checkpoint)
            return undefined;
        try {
            return await this.options.checkpoint.save(input);
        }
        catch {
            return undefined;
        }
    }
    /** Pending interrupts: both live active interrupts and any restored from a durable checkpoint. */
    get pendingInterrupts() {
        const live = [...this.activeInterrupts.values()];
        const restored = this.restoredPending?.interrupts ?? [];
        if (!live.length)
            return restored;
        if (!restored.length)
            return live;
        const seen = new Set(live.map((item) => item.interruptId));
        return [...live, ...restored.filter((item) => !seen.has(item.interruptId))];
    }
    /**
     * Append an externally-produced turn (e.g. Gemini Live voice or deferred subagent
     * write settlement) serialized behind the session's turn queue and persisted via
     * checkpoint with `metadata.solenoid.source`.
     */
    async appendExternalTurn(input) {
        while (this.running)
            await this.running;
        const work = this.commitExternalTurn(input);
        this.running = work.then(noop, noop).then(() => {
            this.running = undefined;
            this.notify();
        });
        return work;
    }
    async commitExternalTurn(input) {
        const solenoid = {
            source: input.source,
            ...(input.model ? { model: input.model } : {}),
            ...(input.timestamp ? { timestamp: input.timestamp } : {}),
        };
        const metadata = { [SOLENOID_METADATA_KEY]: solenoid };
        const toolScreened = input.screened ?? false;
        if (input.userText) {
            const userChat = {
                role: 'user',
                content: input.userText,
                origin: 'operator',
                ...(input.screened !== undefined ? { screened: input.screened } : {}),
                metadata,
            };
            const userThread = {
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
            const callerChat = {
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
            const callerThread = {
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
                const toolChat = {
                    role: 'tool',
                    toolCallId: id,
                    toolName: tc.name,
                    content: tc.output,
                    screened: toolScreened,
                    metadata,
                };
                const toolThread = {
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
            const assistantChat = {
                role: 'assistant',
                content: input.assistantText,
                ...(input.screened !== undefined ? { screened: input.screened } : {}),
                metadata,
            };
            const assistantThread = {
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
    async continueFromInterrupt(entries, options) {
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
    async continueTurn(options) {
        return this.queueResumedTurn(options);
    }
    async queueResumedTurn(options, entries) {
        while (this.running)
            await this.running;
        const turn = this.resumeTurn(options, entries);
        this.running = turn.then(noop, noop).then(() => {
            this.running = undefined;
            this.notify();
        });
        return turn;
    }
    async resumeTurn({ onEvent, signal, schema, schemaRepairs }, entries) {
        let resumeStep;
        let turnStartSeq;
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
            const pendingInterrupt = restored.interrupts.find((item) => item.interruptId === entry.interruptId);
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
        }
        else {
            const transcript = withoutUnansweredCalls(this.transcript);
            const last = transcript.at(-1);
            if (!last || (last.role === 'assistant' && !last.toolCalls?.length)) {
                throw new Error('Nothing to continue: this session has no turn in progress');
            }
            this.transcript = transcript;
        }
        let lastCommittedTranscript;
        // A turn that paused on an approval is still the turn the person opened
        // with `/<skill-name>`, so it continues with that skill's instructions.
        const opener = this.transcript.findLast((m) => m.role === 'user');
        const resumedTurnContext = await this.turnContextFor(opener?.origin === 'operator' && typeof opener.content === 'string'
            ? opener.content
            : undefined);
        this.restoredPending = undefined;
        this.restoredCommitted = false;
        const sink = {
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
        let ended = 'idle';
        try {
            encoder.startRun();
            opened = true;
            const onStepCheckpoint = async (event) => {
                turnCommitted = turnCommitted || event.committed;
                const snapshot = event.messages.map((m) => ({ ...m }));
                if (turnCommitted)
                    lastCommittedTranscript = snapshot;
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
                if (suspending)
                    control.suspend('step');
            };
            const ask = this.options.approve ??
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
        }
        catch (error) {
            if (control.suspended) {
                encoder.cancel();
                throw control.suspended;
            }
            if (lastCommittedTranscript)
                this.transcript = lastCommittedTranscript;
            if (error instanceof AgentAbortedError) {
                encoder.cancel();
            }
            else {
                ended = 'failed';
                encoder.fail(describeRunError(error), error.code);
            }
            throw error;
        }
        finally {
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
    resume(entries) {
        for (const entry of entries) {
            const answer = this.pending.get(entry.interruptId);
            if (!answer)
                throw new Error(`No interrupt is waiting with id ${entry.interruptId}`);
            answer(entry);
        }
    }
    clear() {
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
    async interrupt(request, encoder, control, turnStartSeq, normalize = (m) => m.map((x) => ({ ...x }))) {
        const interrupt = {
            id: `approval:${request.toolCallId}`,
            reason: APPROVAL_REASON,
            message: `Allow ${request.tool}? ${request.description.split('\n')[0] ?? ''}`.trim(),
            toolCallId: request.toolCallId,
            responseSchema: APPROVAL_RESPONSE_SCHEMA,
        };
        const pendingInterrupt = {
            interruptId: interrupt.id,
            toolCallId: request.toolCallId,
            tool: request.tool,
            args: request.args,
            description: request.description,
        };
        const snapshot = request.checkpointSnapshot;
        const committed = snapshot?.committed ?? false;
        const pendingState = {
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
        return new Promise((resolve) => {
            const settle = (verdict) => {
                request.signal.removeEventListener('abort', onAbort);
                this.pending.delete(interrupt.id);
                this.activeInterrupts.delete(interrupt.id);
                resolve(verdict);
            };
            // Stopped while waiting: nothing ran, and the loop sees the abort next.
            const onAbort = () => settle({ allow: false, tell: declinedMessage(request.tool, 'declined') });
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
function verdictFor(entry, tool) {
    if (entry.status === 'resolved' && entry.payload?.approved === true) {
        return { allow: true };
    }
    return {
        allow: false,
        tell: declinedMessage(tool, entry.status === 'cancelled' ? 'unattended' : 'declined'),
    };
}
//# sourceMappingURL=session.js.map