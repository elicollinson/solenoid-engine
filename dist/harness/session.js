import { AgentAbortedError, } from '../core/index.js';
import { TurnEncoder } from './ag-ui/encoder.js';
import { applyEvent } from './ag-ui/reducer.js';
import { declinedMessage, describeRunError } from './messages.js';
/** The interrupt reason for a write waiting on a person. */
export const APPROVAL_REASON = 'tool_approval';
/** What an approval interrupt expects back: `{ approved: boolean }`. */
const APPROVAL_RESPONSE_SCHEMA = {
    type: 'object',
    properties: { approved: { type: 'boolean' } },
    required: ['approved'],
};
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
        if (error instanceof AgentAbortedError)
            encoder.cancel();
        else
            encoder.fail(describeRunError(error), error.code);
        throw error;
    }
}
export class Session {
    agent;
    options;
    threadId;
    transcript = [];
    thread = [];
    pending = new Map();
    closed = false;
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
    async turn(text, role, { onEvent, signal, origin = 'operator' }) {
        // The model reads where the background work stands with this message,
        // in the same message rather than one of its own, since some chat
        // templates (Gemma's) refuse two user messages in a row. The transcript
        // keeps the words alone, so old snapshots never contradict the current.
        const status = this.options.background?.status();
        const user = { role: 'user', content: text, origin };
        const sent = status ? { ...user, content: `${text}\n\n${status}` } : user;
        // The agent copies its input, so the sent message is found by its text.
        const kept = (messages) => {
            const at = messages.findLastIndex((m) => m.role === 'user' && m.content === sent.content);
            return messages.map((m, i) => (i === at ? { ...m, content: text } : m));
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
        let ended = 'idle';
        try {
            return await encodeTurn(this.threadId, sink, { text, role }, async (encoder) => {
                opened = true;
                turnStart = await this.saveCheckpoint({
                    status: 'running',
                    kind: 'turn_start',
                    transcript: [...this.transcript, user],
                    thread: this.thread,
                });
                const ask = this.options.approve ?? ((request) => this.interrupt(request, encoder));
                try {
                    const result = await this.agent.runMessages([...this.transcript, sent], {
                        signal,
                        onEvent: (event) => encoder.handle(event),
                        approve: this.options.policy?.(ask) ?? ask,
                    });
                    this.transcript = kept(result.messages);
                    return result.output;
                }
                catch (error) {
                    // The turn's work is lost, but what was asked is kept so a follow-up
                    // ("try again", "continue") still has its context. It is not marked
                    // screened, so the next turn screens it again.
                    this.transcript = [...this.transcript, user];
                    throw error;
                }
            });
        }
        catch (error) {
            if (!(error instanceof AgentAbortedError))
                ended = 'failed';
            throw error;
        }
        finally {
            if (opened) {
                await this.saveCheckpoint({
                    status: ended,
                    kind: 'turn_end',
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
    /** Pending interrupts restored from a durable Phase 2 `interrupt` checkpoint. */
    get pendingInterrupts() {
        return this.options.initialPending?.interrupts ?? [];
    }
    /**
     * Append an externally-produced turn (e.g. Gemini Live voice or deferred subagent
     * write settlement) serialized behind the session's turn queue and persisted via
     * checkpoint with `metadata.solenoid.source`.
     */
    appendExternalTurn(_input) {
        return Promise.reject(new Error('Not implemented: Session.appendExternalTurn'));
    }
    /**
     * Continue a session that was resumed from a durable Phase 2 `interrupt` checkpoint
     * after a process restart (no in-memory waiter exists).
     */
    continueFromInterrupt(_entries, _options) {
        return Promise.reject(new Error('Not implemented: Session.continueFromInterrupt'));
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
        void this.options.checkpoint?.clear?.().catch(noop);
    }
    /**
     * A write waiting on a person: end the AG-UI run with an interrupt, and
     * hold the agent's call until `resume` answers it or the turn is stopped.
     */
    interrupt(request, encoder) {
        const interrupt = {
            id: `approval:${request.toolCallId}`,
            reason: APPROVAL_REASON,
            message: `Allow ${request.tool}? ${request.description.split('\n')[0] ?? ''}`.trim(),
            toolCallId: request.toolCallId,
            responseSchema: APPROVAL_RESPONSE_SCHEMA,
        };
        return new Promise((resolve) => {
            const settle = (verdict) => {
                request.signal.removeEventListener('abort', onAbort);
                this.pending.delete(interrupt.id);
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