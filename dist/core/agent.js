/**
 * Agent
 *
 * A framework-free agent loop: call the model, run the tools it asks for,
 * feed the results back, repeat until it answers. Around that loop:
 *
 * - Model routes: an ordered fallback chain. A failed attempt (a provider
 *   error, or a stalled server: see ./stall.ts) replays the task from its
 *   original input on the next route.
 * - Transient provider errors back off and retry; truncated or empty turns
 *   are continued; a refusal fails the attempt.
 * - Optional structured output: a zod schema becomes a `submit_result` tool,
 *   validated with repair feedback.
 * - Cancellation: one AbortSignal reaches every model call, tool call and wait.
 * - Approvals: a write tool runs only after the run's approval handler allows it.
 * - Injection screening of untrusted text (input messages and the results of
 *   tools that reach the world), through solenoid-security.
 * - Streaming: every delta, turn, tool call and retry is reported as an
 *   `AgentEvent` while the run is in progress.
 *
 * Ported from Solenoid-Assistant src/core/rawAgent.ts. Differences: the loop
 * streams events; nothing is read from the environment (screening, logging
 * and approvals are all injected); tool groups and the two-stage structured
 * strategy were left behind; a run returns its transcript so a caller can
 * hold a multi-turn conversation.
 */
import { currentToolGate, } from '@elicollinson/solenoid-security';
import { z } from 'zod';
import { AgentAbortedError, AgentRunError, ContentSafetyDetectedError, PromptInjectionDetectedError, PromptInjectionScreeningError, isScreeningFailure, } from './errors.js';
import { isTransientProviderError, } from './providers.js';
import { abortReason, awaitWithSignal, waitFor } from './signals.js';
import { extractJson, validateStructured } from './structured.js';
import { truncate } from './text.js';
import { reachesWorld, toJsonSchema, } from './tools.js';
import { SemanticConventions, SpanStatusCode, safeJson, safeMessagesJson, withSpanKind, withTraceFilter, } from './tracing.js';
/**
 * Model calls per attempt. The last one is offered no tools, so a model that
 * keeps calling them (redrawing a chart it cannot see, say) has to answer
 * with what it has instead of looping until someone interrupts it.
 */
export const DEFAULT_MAX_TURNS = 25;
/** What the model is told before its last turn of a run, when it holds no tools. */
export const LAST_TURN_NOTICE = 'This is your last turn and no tools are available. Answer now from what you already have, and say plainly what you could not finish.';
const SUBMIT_RESULT_TOOL_NAME = 'submit_result';
/** What a structured run is told once, after its input. */
const SUBMIT_INSTRUCTION = `When the task is complete, call ${SUBMIT_RESULT_TOOL_NAME} with the final result.`;
/** What the model is told after a display tool's content reached the person. */
const DISPLAY_NOTICE = 'Shown to the person in the chat.';
/** What the model is told when it asks to show exactly what it already showed. */
const ALREADY_SHOWN_NOTICE = 'Already shown to the person, unchanged, so it was not drawn again. Do not repeat it.';
/** What the model is told in place of a quarantined tool output. */
const QUARANTINE_NOTICE = 'Error: Prompt injection detected in tool output; output blocked.';
/** Consecutive transient failures of one model call before the attempt fails. */
const MAX_TRANSIENT_RETRIES = 4;
const silentLogger = { info() { }, warn() { } };
export class Agent {
    routes;
    systemPrompt;
    tools = new Map();
    /** Tools a held tool can unlock (AgentTool.unlocks), offered once a transcript unlocks them. */
    unlockable = new Map();
    reviewers = new Map();
    think;
    maxTurns;
    name;
    screener;
    onToolOutputInjection;
    abortOnWriteQuarantine;
    shouldTrace;
    turnContext;
    onToolSettled;
    requiresApproval;
    log;
    constructor(opts) {
        if (!opts.routes.length)
            throw new Error('At least one model route must be configured');
        for (const route of opts.routes) {
            if (!route.model.trim())
                throw new Error('Model route names cannot be empty');
        }
        this.routes = opts.routes;
        this.systemPrompt = opts.systemPrompt;
        this.think = opts.think ?? true;
        this.maxTurns = opts.maxTurns ?? DEFAULT_MAX_TURNS;
        if (!Number.isInteger(this.maxTurns) || this.maxTurns < 1) {
            throw new Error('maxTurns must be a positive integer');
        }
        this.name = opts.name ?? this.constructor.name;
        this.screener = opts.screen;
        this.onToolOutputInjection = opts.onToolOutputInjection ?? 'quarantine';
        this.abortOnWriteQuarantine = opts.abortOnWriteQuarantine ?? true;
        this.shouldTrace = opts.shouldTrace;
        this.turnContext = opts.turnContext;
        this.onToolSettled = opts.onToolSettled;
        this.requiresApproval = opts.requiresApproval ?? ((tool) => tool.kind === 'write');
        this.log = opts.logger ?? silentLogger;
        for (const tool of opts.tools ?? [])
            this.addTool(tool);
        for (const reviewer of opts.reviewers ?? [])
            this.addReviewer(reviewer);
    }
    /**
     * Hold `tool`, and register what it can unlock. Every name is checked here,
     * held or not.
     *
     * Names are claimed by identity: the same AgentTool object may be listed
     * again (unlockable by several holders, or held and unlockable at once) and
     * is registered, and offered, once. A different object under a name already
     * registered is refused, as is holding one object twice.
     */
    addTool(tool) {
        const name = this.claim(tool);
        if (this.tools.has(name))
            throw new Error(`Agent tool "${name}" is already registered`);
        this.tools.set(name, tool);
        for (const unlockable of tool.unlocks?.tools ?? []) {
            this.unlockable.set(this.claim(unlockable), unlockable);
        }
        return this;
    }
    /** `tool`'s name, once checked: a name registered to a different tool is refused. */
    claim(tool) {
        const name = tool.definition.function.name.trim();
        if (!name)
            throw new Error('Agent tools must have a non-empty name');
        if (name === SUBMIT_RESULT_TOOL_NAME) {
            throw new Error(`Agent tool name "${SUBMIT_RESULT_TOOL_NAME}" is reserved`);
        }
        const registered = this.tools.get(name) ?? this.unlockable.get(name);
        if (registered && registered !== tool) {
            throw new Error(`Agent tool "${name}" is already registered`);
        }
        return name;
    }
    addReviewer(reviewer) {
        const name = reviewer.name.trim();
        if (!name)
            throw new Error('Agent reviewers must have a non-empty name');
        if (this.reviewers.has(name))
            throw new Error(`Agent reviewer "${name}" is already registered`);
        this.reviewers.set(name, reviewer);
        return this;
    }
    /** The held tools plus those `messages` unlocked, held first, unlocked in the order unlocked. */
    turnTools(messages) {
        if (!this.unlockable.size)
            return this.tools;
        const tools = new Map(this.tools);
        for (const holder of this.tools.values()) {
            for (const tool of holder.unlocks?.unlocked(messages) ?? []) {
                const name = tool.definition.function.name.trim();
                // Only what was registered: an unlock cannot reach a tool never checked.
                if (this.unlockable.get(name) === tool)
                    tools.set(name, tool);
            }
        }
        return tools;
    }
    /** Every tool the model can be offered: those held from the start, then those they can unlock. */
    get toolDefinitions() {
        // A tool both held and unlockable is listed once, as held.
        const all = new Set([...this.tools.values(), ...this.unlockable.values()]);
        return [...all].map((tool) => tool.definition);
    }
    /** One prompt in, one answer out. */
    async run(prompt, options = {}) {
        const result = await this.runMessages([{ role: 'user', content: prompt }], options);
        return result.output;
    }
    /** One prompt in, one schema-validated object out. */
    async runStructured(prompt, schema, options = {}) {
        const result = await this.runMessages([{ role: 'user', content: prompt }], {
            ...options,
            schema,
        });
        return result.output;
    }
    async runMessages(messages, options = {}) {
        const transcript = messages.some((m) => m.role === 'system') || !this.systemPrompt
            ? messages.map((m) => ({ ...m }))
            : [
                { role: 'system', content: this.systemPrompt },
                ...messages.map((m) => ({ ...m })),
            ];
        return this.runTraced(transcript, options);
    }
    runTraced(messages, options) {
        const emit = (event) => {
            try {
                options.onEvent?.(event);
            }
            catch (error) {
                // A listener failing must not fail the run.
                this.log.warn({ error: String(error) }, '[agent] event listener threw');
            }
        };
        const signal = options.signal ?? new AbortController().signal;
        const runTraceFilter = options.shouldTrace ?? this.shouldTrace;
        return withTraceFilter(runTraceFilter, () => withSpanKind('AGENT', this.name, () => ({
            [SemanticConventions.INPUT_VALUE]: safeMessagesJson(messages),
            [SemanticConventions.INPUT_MIME_TYPE]: 'application/json',
            'agent.route_count': this.routes.length,
            ...Object.fromEntries(this.routes.flatMap((route, index) => [
                [`agent.routes.${index}.provider`, route.client.providerName],
                [`agent.routes.${index}.model`, route.model],
            ])),
        }), async (span) => {
            await this.screenInputs(messages, emit);
            const rawTurnContext = options.turnContext !== undefined
                ? typeof options.turnContext === 'function'
                    ? options.turnContext()
                    : options.turnContext
                : this.turnContext?.();
            const resolvedTurnContext = rawTurnContext ? rawTurnContext : undefined;
            const turnContextUserIndex = resolvedTurnContext
                ? messages.findLastIndex((m) => m.role === 'user')
                : -1;
            for (let index = 0; index < this.routes.length; index++) {
                const route = this.routes[index];
                // Each attempt works on its own copy, so a failed trajectory never
                // leaks into the next route's replay.
                const working = messages.map((m) => ({ ...m }));
                const attempt = {
                    client: route.client,
                    model: route.model,
                    signal,
                    emit,
                    approve: options.approve,
                    onStepCheckpoint: options.onStepCheckpoint,
                    onToolSettled: options.onToolSettled,
                    resumeStep: options.resumeStep,
                    turnContext: resolvedTurnContext,
                    turnContextUserIndex,
                    schema: options.schema,
                    schemaRejections: 0,
                    schemaRepairs: options.schemaRepairs,
                    committed: Boolean(options.resumeStep?.committed),
                    tools: this.tools,
                    messages: working,
                    shown: new Set(),
                    stepCompleted: [],
                };
                try {
                    const output = await this.runAttempt(working, attempt);
                    span.setAttribute('agent.completed_route_index', index);
                    span.setAttribute(SemanticConventions.OUTPUT_VALUE, typeof output === 'string' ? output : safeJson(output));
                    return { output, messages: working, routeIndex: index };
                }
                catch (rawError) {
                    const error = signal.aborted && !(rawError instanceof AgentAbortedError)
                        ? new AgentAbortedError()
                        : rawError;
                    const next = this.routes[index + 1];
                    // Interrupts, injection verdicts and committed writes all end the
                    // run here: replaying would ignore the person, retry an attack, or
                    // repeat a change that already happened.
                    if (error instanceof AgentAbortedError ||
                        isScreeningFailure(error) ||
                        attempt.committed ||
                        !next) {
                        throw error;
                    }
                    const message = error instanceof Error ? error.message : String(error);
                    const from = { provider: route.client.providerName, model: route.model };
                    const to = { provider: next.client.providerName, model: next.model };
                    span.addEvent('agent.route_advanced', {
                        'route.failed_index': index,
                        'route.failed_provider': from.provider,
                        'route.failed_model': from.model,
                        'route.next_provider': to.provider,
                        'route.next_model': to.model,
                        'route.error': message,
                    });
                    this.log.warn({ from, to, error: message }, '[route] attempt failed; advancing route');
                    emit({ type: 'route_advanced', from, to, error: message });
                }
            }
            throw new AgentRunError('Model route chain was unexpectedly empty');
        }));
    }
    async runAttempt(messages, attempt) {
        const { schema } = attempt;
        if (!schema)
            return this.loop(messages, attempt);
        // Said once per conversation: a turn carried on from a checkpoint already holds it.
        if (!attempt.resumeStep &&
            !messages.some((m) => m.role === 'system' && m.content === SUBMIT_INSTRUCTION)) {
            messages.push({ role: 'system', content: SUBMIT_INSTRUCTION });
        }
        const validation = validateStructured(await this.loop(messages, attempt), schema);
        if (!validation.ok) {
            throw new AgentRunError(`Structured output failed validation after the run reported completion: ${validation.error}`);
        }
        return validation.data;
    }
    async loop(messages, attempt) {
        const { client, model, signal, emit, schema } = attempt;
        const submitDefinition = schema
            ? {
                type: 'function',
                function: {
                    name: SUBMIT_RESULT_TOOL_NAME,
                    description: 'Submit the completed, schema-valid final result.',
                    parameters: toJsonSchema(schema),
                },
            }
            : undefined;
        const route = { provider: client.providerName, model };
        let pendingResume = attempt.resumeStep;
        let turn = 0;
        let retryDelayMs = 250;
        let retries = 0;
        let toldFinalTurn = false;
        while (true) {
            if (signal.aborted)
                throw abortReason(signal);
            let msg;
            let resume;
            const lastMessage = messages[messages.length - 1];
            if (pendingResume && lastMessage?.role === 'assistant' && lastMessage.toolCalls?.length) {
                resume = pendingResume;
                pendingResume = undefined;
                attempt.tools = this.turnTools(messages);
                msg = lastMessage;
            }
            else {
                pendingResume = undefined;
                turn++;
                if (turn > this.maxTurns) {
                    throw new AgentRunError(`No answer after ${this.maxTurns} model turns`);
                }
                const finalTurn = turn === this.maxTurns;
                if (finalTurn && !toldFinalTurn) {
                    toldFinalTurn = true;
                    // A user turn, like the continuation prompts: chat templates such as
                    // Gemma's accept a system message only at the start.
                    messages.push({
                        role: 'user',
                        content: LAST_TURN_NOTICE,
                        screened: true,
                    });
                }
                emit({ type: 'turn_start', turn, route });
                attempt.tools = this.turnTools(messages);
                const toolDefs = [
                    ...[...attempt.tools.values()].map((tool) => tool.definition),
                    ...(submitDefinition ? [submitDefinition] : []),
                ];
                try {
                    const chatMessages = withEphemeralTurnContext(messages, attempt.turnContextUserIndex, attempt.turnContext);
                    msg = await awaitWithSignal(client.chat(chatMessages, {
                        model,
                        tools: finalTurn ? [] : toolDefs,
                        think: this.think,
                        signal,
                        turn,
                        onDelta: (delta) => emit({
                            type: delta.type === 'text' ? 'text_delta' : 'reasoning_delta',
                            text: delta.text,
                        }),
                    }), signal);
                    retryDelayMs = 250;
                    retries = 0;
                }
                catch (error) {
                    if (signal.aborted)
                        throw abortReason(signal);
                    // Bounded, unlike the Assistant's loop: a person is watching, and an
                    // LM Studio that is simply off should hand over to the next route in
                    // seconds, not after a run of retries.
                    if (!isTransientProviderError(error) || retries >= MAX_TRANSIENT_RETRIES)
                        throw error;
                    retries++;
                    const message = error instanceof Error ? error.message : String(error);
                    this.log.warn({ turn, retryInMs: retryDelayMs, error: message }, '[retry] transient model call failure');
                    emit({ type: 'retry', turn, delayMs: retryDelayMs, error: message });
                    await waitFor(retryDelayMs, signal);
                    retryDelayMs = Math.min(retryDelayMs * 2, 5_000);
                    turn--;
                    continue;
                }
                if (msg.usage)
                    emit({ type: 'usage', usage: msg.usage });
                msg.screened = true;
                messages.push(msg); // keep the native payload for continuation
                emit({ type: 'assistant_turn', message: msg });
                if (msg.finishReason === 'content_filter' || msg.finishReason === 'refusal') {
                    throw new AgentRunError(`Model declined the request (finish reason: ${msg.finishReason})`);
                }
                if (msg.toolCalls?.length && finalTurn) {
                    // Offered none: a backend that relays a call anyway must not run it.
                    throw new AgentRunError(`Model still called tools on its last turn (${this.maxTurns})`);
                }
            }
            if (msg.toolCalls?.length) {
                if (!resume) {
                    await attempt.onStepCheckpoint?.({
                        kind: 'step_assistant',
                        messages: [...messages],
                        committed: attempt.committed,
                    });
                }
                // One output per call, in call order. Everything but a write runs
                // concurrently, screens included. A write waits for the calls before
                // it and holds back the ones after, because it may stop for approval
                // and commits the attempt.
                attempt.stepCompleted = [];
                const completedById = resume?.completedResults?.length
                    ? new Map(resume.completedResults.map((entry) => [entry.toolCallId, entry]))
                    : undefined;
                const results = new Array(msg.toolCalls.length);
                let reads = [];
                let reviewerFeedback;
                const flushReads = async () => {
                    if (!reads.length)
                        return;
                    const batch = reads;
                    reads = [];
                    const settled = await Promise.all(batch.map((entry) => entry.promise));
                    batch.forEach((entry, idx) => {
                        const res = settled[idx];
                        results[entry.index] = res.outcome;
                        attempt.stepCompleted.push(toCompletedResult(entry.call, res.outcome, res.durationMs));
                    });
                };
                for (let i = 0; i < msg.toolCalls.length; i++) {
                    if (signal.aborted)
                        throw abortReason(signal);
                    const call = msg.toolCalls[i];
                    const saved = completedById?.get(call.id);
                    if (saved) {
                        await flushReads();
                        attempt.stepCompleted.push(saved);
                        results[i] = completedToOutcome(saved);
                        continue;
                    }
                    if (resume && call.id === resume.toolCallId) {
                        await flushReads();
                        if (resume.verdict.allow) {
                            const executed = await this.runToolCall(call, attempt, resume.verdict);
                            results[i] = executed.outcome;
                            attempt.stepCompleted.push(toCompletedResult(call, executed.outcome, executed.durationMs));
                        }
                        else {
                            const declinedOutcome = {
                                ok: true,
                                output: resume.verdict.tell,
                                declined: true,
                            };
                            this.log.info({ tool: call.name, durationMs: 0, declined: true }, '[tool] call');
                            attempt.emit({
                                type: 'tool_end',
                                id: call.id,
                                name: call.name,
                                durationMs: 0,
                                ...declinedOutcome,
                            });
                            const tool = attempt.tools.get(call.name);
                            if (tool) {
                                await this.settleTool(attempt, {
                                    toolCallId: call.id,
                                    tool: call.name,
                                    kind: tool.kind,
                                    args: call.arguments,
                                    outcome: declinedOutcome,
                                    durationMs: 0,
                                    wasApproved: false,
                                });
                            }
                            attempt.stepCompleted.push(toCompletedResult(call, declinedOutcome, 0));
                            results[i] = declinedOutcome;
                        }
                        continue;
                    }
                    if (submitDefinition && schema && call.name === SUBMIT_RESULT_TOOL_NAME) {
                        if (msg.toolCalls.length > 1) {
                            results[i] = {
                                ok: true,
                                output: 'Result deferred because this turn requested additional tools. ' +
                                    'Use their results, then submit the final result in its own turn.',
                            };
                            continue;
                        }
                        const parsed = schema.safeParse(call.arguments);
                        if (!parsed.success) {
                            const problem = z.prettifyError(parsed.error);
                            rejectResult(attempt, problem);
                            results[i] = { ok: true, output: `Result rejected: ${problem}` };
                            continue;
                        }
                        const submitted = JSON.stringify(parsed.data);
                        reviewerFeedback = await this.reviewFeedback(messages, submitted, attempt);
                        if (!reviewerFeedback)
                            return submitted;
                        results[i] = { ok: true, output: `Result rejected: ${reviewerFeedback}` };
                        continue;
                    }
                    const kind = attempt.tools.get(call.name)?.kind;
                    // Unknown tools fail fast; they go the sequential way like a write.
                    if (kind && kind !== 'write') {
                        const promise = this.runToolCall(call, attempt);
                        reads.push({ index: i, call, promise });
                        continue;
                    }
                    await flushReads();
                    const executed = await this.runToolCall(call, attempt);
                    results[i] = executed.outcome;
                    attempt.stepCompleted.push(toCompletedResult(call, executed.outcome, executed.durationMs));
                }
                await flushReads();
                if (signal.aborted)
                    throw abortReason(signal);
                msg.toolCalls.forEach((call, i) => {
                    pushToolResult(messages, call.id, call.name, results[i].output);
                });
                await attempt.onStepCheckpoint?.({
                    kind: 'step_tools',
                    messages: [...messages],
                    committed: attempt.committed,
                });
                if (reviewerFeedback)
                    messages.push({ role: 'system', content: reviewerFeedback });
                // A display call's `done` ends the reply, but only when the turn
                // holds nothing else: a read's result is still the model's to read.
                const done = msg.toolCalls.every((call) => attempt.tools.get(call.name)?.kind === 'display') &&
                    results.some((r) => r.done);
                if (done && !schema) {
                    const answer = msg.content.trim();
                    const feedback = await this.reviewFeedback(messages, answer, attempt);
                    if (!feedback)
                        return answer;
                    messages.push({ role: 'system', content: feedback });
                }
                continue;
            }
            const content = msg.content.trim();
            if (msg.finishReason === 'length' ||
                (!content && (Boolean(schema) || Boolean(msg.thinking)))) {
                this.log.warn({
                    turn,
                    finishReason: msg.finishReason ?? 'unknown',
                    reasoningChars: msg.thinking?.length ?? 0,
                }, '[continue] model turn was incomplete');
                messages.push({
                    role: 'user',
                    content: schema
                        ? `Continue working. When complete, call ${SUBMIT_RESULT_TOOL_NAME} with the final result.`
                        : 'Continue working and provide the complete final answer when ready.',
                    screened: true,
                });
                // A local server can return an immediate empty response. Pace those
                // continuations so they cannot turn into a hot loop.
                if (!content && !msg.thinking)
                    await waitFor(100, signal);
                continue;
            }
            if (schema) {
                // Some models answer with the JSON itself rather than calling
                // submit_result. Accept that when it validates; repair it when not.
                const validation = validateStructured(content, schema);
                if (validation.ok)
                    return extractJson(content);
                rejectResult(attempt, validation.error);
                messages.push({
                    role: 'user',
                    content: `The candidate did not match the required schema: ${validation.error}. Continue working, then call ${SUBMIT_RESULT_TOOL_NAME}.`,
                    screened: true,
                });
                continue;
            }
            const feedback = await this.reviewFeedback(messages, content, attempt);
            if (!feedback)
                return content;
            messages.push({ role: 'system', content: feedback });
        }
    }
    /** Run one tool call, reporting its start and end. Resolves to its outcome and duration. */
    async runToolCall(call, attempt, preApprovedVerdict) {
        const { id, name } = call;
        const tool = attempt.tools.get(name);
        attempt.emit({
            type: 'tool_start',
            id,
            name,
            kind: tool?.kind ?? 'unknown',
            args: call.arguments,
        });
        const started = performance.now();
        const meta = { args: call.arguments, wasApproved: false };
        let result;
        try {
            result = await this.invokeTool(call, attempt, meta, preApprovedVerdict);
        }
        catch (error) {
            if (isScreeningFailure(error)) {
                const durationMs = Math.round(performance.now() - started);
                const quarantinedOutcome = {
                    ok: false,
                    output: QUARANTINE_NOTICE,
                    quarantined: true,
                };
                this.log.warn({ tool: name, durationMs, quarantined: true }, '[tool] output quarantined: screening failed or blocked');
                attempt.emit({ type: 'tool_end', id, name, durationMs, ...quarantinedOutcome });
                if (tool) {
                    await this.settleTool(attempt, {
                        toolCallId: id,
                        tool: name,
                        kind: tool.kind,
                        args: meta.args,
                        outcome: quarantinedOutcome,
                        durationMs,
                        responseQuarantined: true,
                        wasApproved: meta.wasApproved,
                    });
                }
            }
            throw error;
        }
        const durationMs = Math.round(performance.now() - started);
        // A failure is logged with what was sent: the record a person needs to
        // see why a call keeps failing. Successes stay one short line.
        if (result.ok) {
            this.log.info({ tool: name, durationMs, declined: result.declined }, '[tool] call');
        }
        else {
            this.log.warn({
                tool: name,
                durationMs,
                error: result.error,
                quarantined: result.quarantined,
                malformed: result.malformed,
                args: truncate(safeJson(call.arguments), MAX_ECHOED_ARGS_CHARS),
            }, '[tool] call failed');
        }
        attempt.emit({ type: 'tool_end', id, name, durationMs, ...result });
        if (tool) {
            await this.settleTool(attempt, {
                toolCallId: id,
                tool: name,
                kind: tool.kind,
                args: meta.args,
                outcome: result,
                durationMs,
                wasApproved: meta.wasApproved,
                ...(result.quarantined ? { responseQuarantined: true } : {}),
            });
        }
        if (result.quarantined && tool) {
            if ((tool.kind === 'write' && this.abortOnWriteQuarantine) ||
                (tool.kind !== 'write' && this.onToolOutputInjection === 'abort')) {
                throw new PromptInjectionDetectedError('tool_output');
            }
        }
        return { outcome: result, durationMs };
    }
    async settleTool(attempt, info) {
        const hooks = this.onToolSettled && attempt.onToolSettled && this.onToolSettled !== attempt.onToolSettled
            ? [this.onToolSettled, attempt.onToolSettled]
            : [this.onToolSettled ?? attempt.onToolSettled];
        for (const hook of hooks) {
            if (!hook)
                continue;
            try {
                await hook(info);
            }
            catch (error) {
                this.log.warn({ error: String(error), tool: info.tool }, '[agent] onToolSettled threw');
            }
        }
    }
    /**
     * Put a candidate to every reviewer, concurrently. Resolves to the combined
     * feedback of those that failed it, or undefined when all passed.
     */
    async reviewFeedback(messages, output, attempt) {
        if (!this.reviewers.size)
            return undefined;
        const context = {
            output,
            messages: [...messages],
            signal: attempt.signal,
            client: attempt.client,
            model: attempt.model,
        };
        const reviews = await Promise.all([...this.reviewers].map(([name, reviewer]) => withSpanKind('EVALUATOR', name, () => ({ [SemanticConventions.INPUT_VALUE]: output }), async (span) => {
            const review = await awaitWithSignal(reviewer.review(context), attempt.signal);
            span.setAttribute(SemanticConventions.OUTPUT_VALUE, safeJson(review));
            return { name, review };
        })));
        const failed = reviews.filter(({ review }) => !review.passed);
        if (!failed.length)
            return undefined;
        return failed.map(({ name, review }) => `${name} Feedback: ${review.feedback}`).join('\n');
    }
    async invokeTool(call, attempt, meta, preApprovedVerdict) {
        const { id, name, arguments: rawArgs } = call;
        const tool = attempt.tools.get(name);
        if (!tool)
            return { ...failed(`unknown tool "${name}"`), malformed: true };
        return withSpanKind('TOOL', name, () => ({
            [SemanticConventions.TOOL_NAME]: name,
            [SemanticConventions.TOOL_DESCRIPTION]: tool.definition.function.description,
            [SemanticConventions.TOOL_PARAMETERS]: safeJson(tool.definition.function.parameters),
        }), async (span) => {
            // try/catch stays inside the span: errors mark the span but are
            // returned to the model so it can self-correct, not thrown.
            try {
                // Validate at the boundary, and say what was wrong with what was sent:
                // a model can only correct a call it can see the fault in.
                const parsed = tool.schema.safeParse(rawArgs);
                if (!parsed.success) {
                    span.setStatus({ code: SpanStatusCode.ERROR });
                    return { ...failed(argumentError(rawArgs, parsed.error)), malformed: true };
                }
                const args = parsed.data;
                meta.args = args;
                if (span.isRecording())
                    span.setAttribute(SemanticConventions.INPUT_VALUE, safeJson(args));
                // After the parse, so a call that cannot be made is refused on its
                // own terms rather than put to somebody; before the execute, which
                // is the only ordering that means anything.
                if (reachesWorld(tool.kind) && this.requiresApproval(tool)) {
                    let verdict;
                    if (preApprovedVerdict) {
                        verdict = preApprovedVerdict;
                    }
                    else {
                        const gate = attempt.approve ?? currentToolGate();
                        verdict = await gate?.({
                            tool: name,
                            toolCallId: id,
                            kind: tool.kind,
                            args,
                            description: tool.definition.function.description,
                            signal: attempt.signal,
                            checkpointSnapshot: {
                                messages: [...attempt.messages],
                                completedResults: [...attempt.stepCompleted],
                                committed: attempt.committed,
                            },
                        });
                    }
                    if (verdict && !verdict.allow) {
                        span.setAttributes({
                            'approval.allowed': false,
                            [SemanticConventions.OUTPUT_VALUE]: verdict.tell,
                        });
                        // Not a failure: nothing failed and nothing ran. A refused write
                        // is an ordinary turn of the conversation.
                        return { ok: true, output: verdict.tell, declined: true };
                    }
                    if (verdict?.allow) {
                        meta.wasApproved = true;
                    }
                }
                if (tool.kind === 'write')
                    attempt.committed = true;
                const result = await awaitWithSignal(Promise.resolve(tool.execute(tool.kind === 'display' ? withoutDone(args) : args, {
                    signal: attempt.signal,
                    toolCallId: id,
                    offered: attempt.tools,
                    messages: attempt.messages,
                    commit: () => {
                        attempt.committed = true;
                    },
                })), attempt.signal);
                if (tool.kind === 'display') {
                    // The content goes to the person; the model hears that it arrived.
                    if (!result || typeof result !== 'object' || Array.isArray(result)) {
                        throw new Error('a display tool must return an object of component content');
                    }
                    const done = parsed.data.done === true;
                    // Showing the same thing twice is never wanted.
                    const json = safeJson(result);
                    const key = `${tool.component}:${json}`;
                    if (attempt.shown.has(key))
                        return { ok: true, output: ALREADY_SHOWN_NOTICE, done };
                    attempt.shown.add(key);
                    attempt.emit({
                        type: 'display',
                        id,
                        name,
                        component: tool.component,
                        content: result,
                    });
                    span.setAttribute(SemanticConventions.OUTPUT_VALUE, json);
                    return { ok: true, output: DISPLAY_NOTICE, done };
                }
                const output = typeof result === 'string' ? result : JSON.stringify(result);
                // An internal tool's output is the model's own text. The screen
                // subtracts what this repository wrote and judges the rest.
                const quarantined = reachesWorld(tool.kind) &&
                    (await this.screen([output], 'tool_output', 'external', attempt.emit));
                if (quarantined) {
                    span.setAttributes({ 'tool.quarantined': true });
                    this.log.warn({ tool: name }, '[tool] output quarantined: prompt injection detected');
                    return {
                        ok: false,
                        output: QUARANTINE_NOTICE,
                        quarantined: true,
                    };
                }
                span.setAttributes({
                    [SemanticConventions.OUTPUT_VALUE]: output,
                    [SemanticConventions.OUTPUT_MIME_TYPE]: typeof result === 'string' ? 'text/plain' : 'application/json',
                });
                return { ok: true, output };
            }
            catch (err) {
                if (isScreeningFailure(err)) {
                    span.setAttributes({ 'tool.quarantined': true });
                    throw err;
                }
                if (attempt.signal.aborted)
                    throw err;
                span.recordException(err instanceof Error ? err : new Error(String(err)));
                span.setStatus({ code: SpanStatusCode.ERROR });
                return failed(err instanceof Error ? err.message : String(err));
            }
        });
    }
    /**
     * Screen every input message the loop has not already seen, grouped by
     * declared origin so an injection split across two messages of the same
     * origin is still judged whole.
     */
    async screenInputs(messages, emit) {
        const byOrigin = new Map();
        for (const message of messages) {
            if (message.role === 'system' || message.screened)
                continue;
            const origin = message.origin ?? 'external';
            byOrigin.set(origin, [...(byOrigin.get(origin) ?? []), message]);
        }
        for (const [origin, group] of byOrigin) {
            await this.screen(group.map((m) => m.content), 'input', origin, emit);
            for (const message of group)
                message.screened = true;
        }
    }
    /**
     * Returns true when a tool output must be quarantined. Throws on a block
     * verdict and on any failure to reach a verdict: a screen that cannot
     * answer is not a pass.
     */
    async screen(parts, boundary, origin, emit) {
        if (!this.screener || parts.every((part) => !part.trim()))
            return false;
        const result = await withSpanKind('GUARDRAIL', 'prompt-injection-detection', () => ({
            [SemanticConventions.INPUT_VALUE]: parts.join('\n'),
            'metadata.boundary': boundary,
            'metadata.origin': origin,
        }), async (span) => {
            let screened;
            try {
                screened = await this.screener({ type: 'text', content: [...parts], origin, boundary });
            }
            catch (error) {
                throw new PromptInjectionScreeningError({ cause: error });
            }
            span.setAttributes({
                'metadata.decision': screened.decision,
                'metadata.authored_chars_redacted': screened.authoredCharsRedacted,
                ...(screened.assessment && Number.isFinite(screened.assessment.score)
                    ? { 'metadata.score': screened.assessment.score }
                    : {}),
            });
            return screened;
        });
        if (result.decision === 'allow')
            return false;
        const score = result.assessment?.score;
        emit({
            type: 'guardrail',
            boundary,
            decision: result.decision,
            ...(Number.isFinite(score) ? { score } : {}),
        });
        if (result.decision === 'observe') {
            // The operator is the principal: a flag on their own text is worth a
            // record and not worth refusing to work over.
            this.log.warn({ boundary, origin, score }, '[guardrail] flagged operator text; continuing');
            return false;
        }
        if (result.decision === 'quarantine')
            return true;
        const assessment = result.assessment;
        if (assessment) {
            const nonPiFilters = (assessment.matchedFilters ?? []).filter((filter) => filter !== 'pi_and_jailbreak');
            if (!assessment.flagged || nonPiFilters.length > 0) {
                throw new ContentSafetyDetectedError(boundary, nonPiFilters);
            }
        }
        throw new PromptInjectionDetectedError(boundary);
    }
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const MAX_ECHOED_ARGS_CHARS = 400;
/**
 * Append ephemeral per-turn context to the targeted user message for provider
 * delivery only, leaving `messages` (and `messages[0]` system prompt) untouched
 * for KV-cache prefix stability and clean transcript persistence.
 */
function withEphemeralTurnContext(messages, userIndex, context) {
    if (!context || userIndex < 0 || userIndex >= messages.length)
        return messages;
    const target = messages[userIndex];
    if (target.role !== 'user')
        return messages;
    const updated = {
        ...target,
        content: target.content ? `${target.content}\n\n${context}` : context,
    };
    return messages.map((m, i) => (i === userIndex ? updated : m));
}
/** Count a result that failed its schema; past the allowed repairs the run fails. */
function rejectResult(attempt, problem) {
    attempt.schemaRejections++;
    if (attempt.schemaRepairs !== undefined && attempt.schemaRejections > attempt.schemaRepairs) {
        throw new AgentRunError(`The result failed its schema ${attempt.schemaRejections} times; the last problem was: ${problem}`);
    }
}
function toCompletedResult(call, outcome, durationMs) {
    return {
        toolCallId: call.id,
        toolName: call.name,
        output: outcome.output,
        ok: outcome.ok,
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        ...(outcome.quarantined !== undefined ? { quarantined: outcome.quarantined } : {}),
        ...(outcome.declined !== undefined ? { declined: outcome.declined } : {}),
        ...(outcome.malformed !== undefined ? { malformed: outcome.malformed } : {}),
        durationMs,
    };
}
function completedToOutcome(saved) {
    return {
        ok: saved.ok,
        output: saved.output,
        ...(saved.error !== undefined ? { error: saved.error } : {}),
        ...(saved.quarantined !== undefined ? { quarantined: saved.quarantined } : {}),
        ...(saved.declined !== undefined ? { declined: saved.declined } : {}),
        ...(saved.malformed !== undefined ? { malformed: saved.malformed } : {}),
    };
}
/**
 * Why a call's arguments were refused, in a form the model can act on. A
 * string means the provider could not parse the model's JSON; zod alone
 * would only say "expected object, received string".
 */
function argumentError(rawArgs, error) {
    if (typeof rawArgs === 'string') {
        return `the arguments were not valid JSON, so the call was not made. Send one JSON object. Received: ${truncate(rawArgs, MAX_ECHOED_ARGS_CHARS)}`;
    }
    return `invalid arguments, so the call was not made.\n${z.prettifyError(error)}\nYou sent: ${truncate(safeJson(rawArgs), MAX_ECHOED_ARGS_CHARS)}`;
}
/** A display call's arguments as its tool defined them, without the loop's `done`. */
function withoutDone(args) {
    const { done: _done, ...rest } = args;
    return rest;
}
function failed(message) {
    return { ok: false, output: `Error: ${message}`, error: message };
}
function pushToolResult(messages, id, name, content) {
    messages.push({ role: 'tool', toolCallId: id, toolName: name, content, screened: true });
}
//# sourceMappingURL=agent.js.map