/**
 * Provider dialect contracts (`omlx`, `lmstudio`, `openrouter`),
 * `ProviderStalledError` semantics and non-transient classification, and
 * `AgentProfile` option wiring through `createHarness` (with injected routes
 * and `checkpointStore: null` — zero network, zero TCP servers).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { OpenInferenceSpanKind } from '@arizeai/openinference-semantic-conventions';
import {
  type ScreeningAssessment,
  type TextScreeningProvider,
  createSecurity,
} from '@elicollinson/solenoid-security';
import {
  type Attributes,
  type Context,
  type Exception,
  type Span,
  type SpanOptions,
  type SpanStatus,
  TraceFlags,
  type Tracer,
  type TracerProvider,
  trace,
} from '@opentelemetry/api';
import type OpenAI from 'openai';
import { z } from 'zod';
import { AppSettingsSchema } from '../../src/config/index.js';
import {
  Agent,
  type AgentEvent,
  type ChatDelta,
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
  OpenAICompatibleProvider,
  PromptInjectionDetectedError,
  ProviderStalledError,
  type Reviewer,
  SemanticConventions,
  type ThinkLevel,
  defineTool,
  isTransientProviderError,
  stallGuardedFetch,
} from '../../src/core/index.js';
import { type Harness, createHarness } from '../../src/harness/index.js';
import { type Step, call, say } from '../helpers/scripted-provider.js';

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ index: 0, delta, finish_reason: finish }],
});

type FakeTurn = unknown[] | Error;

function fakeOpenAIClient(turns: FakeTurn[]) {
  const requests: Record<string, unknown>[] = [];
  let index = 0;
  const client = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          requests.push(structuredClone(body));
          const next = turns[index++];
          if (!next) throw new Error('fakeOpenAIClient: turns exhausted');
          if (next instanceof Error) throw next;
          return (async function* () {
            yield* next;
          })();
        },
      },
    },
  } as unknown as OpenAI;
  return { client, requests };
}

class CapturingProvider implements ChatProvider {
  readonly calls: ChatMessage[][] = [];
  readonly options: ChatOptions[] = [];

  constructor(
    readonly providerName: string,
    private readonly steps: Step[]
  ) {}

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    this.calls.push(structuredClone(messages));
    this.options.push({ ...opts, tools: structuredClone(opts.tools) });
    const step = this.steps.shift();
    if (!step) throw new Error(`${this.providerName}: script exhausted`);
    if (step instanceof Error) throw step;
    const msg = typeof step === 'function' ? step(messages, opts) : step;
    if (msg.content) opts.onDelta?.({ type: 'text', text: msg.content });
    return msg;
  }
}

interface RecordedSpan {
  name: string;
  kind: unknown;
  attributes: Record<string, unknown>;
  ended: boolean;
}

function installSpyTracer() {
  const spans: RecordedSpan[] = [];
  let counter = 0;

  const createSpan = (name: string, options?: SpanOptions): Span => {
    const record: RecordedSpan = {
      name,
      kind: options?.attributes?.[SemanticConventions.OPENINFERENCE_SPAN_KIND],
      attributes: { ...(options?.attributes ?? {}) },
      ended: false,
    };
    spans.push(record);
    const id = (++counter).toString(16).padStart(16, '0');
    const span: Span = {
      spanContext: () => ({
        traceId: '3'.repeat(32),
        spanId: id,
        traceFlags: TraceFlags.SAMPLED,
      }),
      setAttribute(key, value) {
        record.attributes[key] = value;
        return span;
      },
      setAttributes(attrs: Attributes) {
        for (const [k, v] of Object.entries(attrs)) {
          if (v !== undefined) record.attributes[k] = v;
        }
        return span;
      },
      addEvent() {
        return span;
      },
      addLink() {
        return span;
      },
      addLinks() {
        return span;
      },
      setStatus(_status: SpanStatus) {
        return span;
      },
      updateName(nextName: string) {
        record.name = nextName;
        return span;
      },
      end() {
        record.ended = true;
      },
      isRecording: () => !record.ended,
      recordException(_exception: Exception) {},
    };
    return span;
  };

  const tracer: Tracer = {
    startSpan: (name: string, options?: SpanOptions) => createSpan(name, options),
    startActiveSpan<F extends (span: Span) => unknown>(
      name: string,
      arg1: SpanOptions | F,
      arg2?: Context | F,
      arg3?: F
    ): ReturnType<F> {
      const options = typeof arg1 === 'function' ? undefined : arg1;
      const fn = (
        typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : arg3
      ) as F;
      const span = createSpan(name, options);
      return fn(span) as ReturnType<F>;
    },
  };

  const provider: TracerProvider = { getTracer: () => tracer };
  trace.disable();
  if (!trace.setGlobalTracerProvider(provider)) {
    throw new Error('Failed to register spy TracerProvider');
  }

  return {
    spans,
    clear() {
      spans.length = 0;
    },
    restore() {
      trace.disable();
    },
  };
}

function makeScreener(
  assessFn: (text: string) => ScreeningAssessment | Promise<ScreeningAssessment>
) {
  const provider: TextScreeningProvider = {
    async assess(parts) {
      return assessFn(parts.join('\n'));
    },
  };
  return createSecurity({ provider }).screen;
}

describe('Provider dialects: oMLX, LM Studio, and OpenRouter', () => {
  test('oMLX sends reasoning_effort for low/medium/high/none, omits for true/undefined', async () => {
    const cases: Array<{ think: ThinkLevel | undefined; expectedEffort?: string }> = [
      { think: 'low', expectedEffort: 'low' },
      { think: 'medium', expectedEffort: 'medium' },
      { think: 'high', expectedEffort: 'high' },
      { think: false, expectedEffort: 'none' },
      { think: true, expectedEffort: undefined },
      { think: undefined, expectedEffort: undefined },
    ];

    const mock = fakeOpenAIClient(cases.map(() => [chunk({ content: 'ok' }, 'stop')]));
    const provider = new OpenAICompatibleProvider(mock.client, 'omlx');
    expect(provider.providerName).toBe('omlx');

    for (let i = 0; i < cases.length; i++) {
      const { think, expectedEffort } = cases[i]!;
      await provider.chat([{ role: 'user', content: `q${i}` }], {
        model: 'mlx-community/gemma-4-26b-a4b',
        tools: [],
        ...(think !== undefined ? { think } : {}),
      });

      const req = mock.requests[i]!;
      expect(req).not.toHaveProperty('reasoning');
      if (expectedEffort !== undefined) {
        expect(req.reasoning_effort).toBe(expectedEffort);
      } else {
        expect(req).not.toHaveProperty('reasoning_effort');
      }
    }
  });

  test('oMLX reads reasoning_content, streams reasoning + text deltas, assembles tool calls, and captures usage', async () => {
    const mock = fakeOpenAIClient([
      [
        chunk({ role: 'assistant', reasoning_content: 'Step 1: ' }),
        chunk({ reasoning_content: 'check weather.' }),
        chunk({ content: 'Checking ' }),
        chunk({ content: 'now.' }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'omlx_call_1',
              type: 'function',
              function: { name: 'weather_get', arguments: '{"city":' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"Boston"}' } }] }),
        chunk({}, 'tool_calls'),
        {
          choices: [],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 85,
            total_tokens: 205,
            completion_tokens_details: { reasoning_tokens: 40 },
          },
        },
      ],
    ]);

    const provider = new OpenAICompatibleProvider(mock.client, 'omlx');
    const deltas: ChatDelta[] = [];

    const msg = await provider.chat([{ role: 'user', content: 'Weather in Boston?' }], {
      model: 'mlx-community/gemma-4-26b-a4b',
      tools: [],
      think: 'medium',
      onDelta: (d) => deltas.push(d),
    });

    expect(mock.requests[0]).toMatchObject({
      model: 'mlx-community/gemma-4-26b-a4b',
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'medium',
    });
    expect(msg.thinking).toBe('Step 1: check weather.');
    expect(msg.content).toBe('Checking now.');
    expect(deltas).toEqual([
      { type: 'reasoning', text: 'Step 1: ' },
      { type: 'reasoning', text: 'check weather.' },
      { type: 'text', text: 'Checking ' },
      { type: 'text', text: 'now.' },
    ]);
    expect(msg.toolCalls).toEqual([
      { id: 'omlx_call_1', name: 'weather_get', arguments: { city: 'Boston' } },
    ]);
    expect(msg.finishReason).toBe('tool_calls');
    expect(msg.usage).toEqual({
      promptTokens: 120,
      completionTokens: 85,
      totalTokens: 205,
      reasoningTokens: 40,
    });
  });

  test('LM Studio sends reasoning_effort and streams reasoning_content + text deltas', async () => {
    const mock = fakeOpenAIClient([
      [
        chunk({ role: 'assistant', reasoning_content: 'Thinking...' }),
        chunk({ content: 'Answer.' }, 'stop'),
      ],
    ]);
    const provider = new OpenAICompatibleProvider(mock.client, 'lmstudio');
    const deltas: ChatDelta[] = [];

    const msg = await provider.chat([{ role: 'user', content: 'hi' }], {
      model: 'google/gemma-4-26b-a4b',
      tools: [],
      think: 'high',
      onDelta: (d) => deltas.push(d),
    });

    expect(mock.requests[0]).toMatchObject({ reasoning_effort: 'high' });
    expect(mock.requests[0]).not.toHaveProperty('reasoning');
    expect(msg.thinking).toBe('Thinking...');
    expect(msg.content).toBe('Answer.');
    expect(deltas).toEqual([
      { type: 'reasoning', text: 'Thinking...' },
      { type: 'text', text: 'Answer.' },
    ]);
  });

  test('OpenRouter sends reasoning object and merges fragmented reasoning_details by (index, type)', async () => {
    const mock = fakeOpenAIClient([
      [
        chunk({
          role: 'assistant',
          reasoning: 'First ',
          reasoning_details: [{ type: 'reasoning.text', text: 'First ', index: 0 }],
        }),
        chunk({
          reasoning: 'thought.',
          reasoning_details: [{ type: 'reasoning.text', text: 'thought.', index: 0 }],
        }),
        chunk({
          reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque-sig-1', index: 1 }],
        }),
        chunk({ content: 'Final answer' }, 'stop'),
      ],
      [chunk({ content: 'Continued answer' }, 'stop')],
    ]);

    const provider = new OpenAICompatibleProvider(mock.client, 'openrouter');
    const deltas: ChatDelta[] = [];

    const first = await provider.chat([{ role: 'user', content: 'start' }], {
      model: 'google/gemma-4-26b-a4b-it',
      tools: [],
      think: 'high',
      onDelta: (d) => deltas.push(d),
    });

    expect(mock.requests[0]).toMatchObject({ reasoning: { effort: 'high' } });
    expect(mock.requests[0]).not.toHaveProperty('reasoning_effort');
    expect(first.thinking).toBe('First thought.');
    expect(first.content).toBe('Final answer');
    expect(deltas).toEqual([
      { type: 'reasoning', text: 'First ' },
      { type: 'reasoning', text: 'thought.' },
      { type: 'text', text: 'Final answer' },
    ]);
    expect(first.raw).toMatchObject({
      role: 'assistant',
      content: 'Final answer',
      reasoning_details: [
        { type: 'reasoning.text', text: 'First thought.', index: 0 },
        { type: 'reasoning.encrypted', data: 'opaque-sig-1', index: 1 },
      ],
    });

    // Echoed back verbatim on the next turn.
    await provider.chat(
      [{ role: 'user', content: 'start' }, first, { role: 'user', content: 'next' }],
      {
        model: 'google/gemma-4-26b-a4b-it',
        tools: [],
        think: false,
      }
    );
    expect(mock.requests[1]).toMatchObject({ reasoning: { enabled: false } });
    expect((mock.requests[1]!.messages as unknown[])[1]).toEqual(first.raw);
  });

  test('AppSettingsSchema defaults oMLX provider config and accepts oMLX routes', () => {
    const parsed = AppSettingsSchema.parse({
      routes: [{ provider: 'omlx', model: 'mlx-community/gemma-4-26b-a4b' }],
    });
    expect(parsed.providers.omlx.base_url).toBe('http://localhost:8000/v1');
    expect(parsed.providers.omlx.stall.first_byte_ms).toBeGreaterThan(0);
    expect(parsed.providers.omlx.stall.idle_ms).toBeGreaterThan(0);
    expect(parsed.routes).toEqual([{ provider: 'omlx', model: 'mlx-community/gemma-4-26b-a4b' }]);
  });
});

describe('ProviderStalledError semantics and outage classification', () => {
  test('carries phase, waitedMs, provider, code, and is never classified as transient', () => {
    const firstByte = new ProviderStalledError('first_byte', 300_000, 'omlx');
    expect(firstByte.name).toBe('ProviderStalledError');
    expect(firstByte.code).toBe('PROVIDER_STALLED');
    expect(firstByte.phase).toBe('first_byte');
    expect(firstByte.waitedMs).toBe(300_000);
    expect(firstByte.provider).toBe('omlx');
    expect(isTransientProviderError(firstByte)).toBe(false);

    const idle = new ProviderStalledError('idle', 60_000, 'openrouter');
    expect(idle.phase).toBe('idle');
    expect(idle.waitedMs).toBe(60_000);
    expect(idle.provider).toBe('openrouter');
    expect(isTransientProviderError(idle)).toBe(false);

    // Even when wrapped inside an OpenAI SDK APIConnectionError, stall is not transient.
    const wrapped = Object.assign(new Error('Connection error.'), {
      name: 'APIConnectionError',
      cause: firstByte,
    });
    expect(isTransientProviderError(wrapped)).toBe(false);
  });

  test('OpenAICompatibleProvider unwraps a wrapped ProviderStalledError cause cleanly', async () => {
    const rootStall = new ProviderStalledError('first_byte', 15_000, 'omlx');
    const sdkWrapped = Object.assign(new Error('Connection error.'), {
      name: 'APIConnectionError',
      cause: rootStall,
    });
    const mock = fakeOpenAIClient([sdkWrapped]);
    const provider = new OpenAICompatibleProvider(mock.client, 'omlx');

    const thrown = await provider
      .chat([{ role: 'user', content: 'hi' }], { model: 'mlx-m', tools: [] })
      .catch((e: unknown) => e);

    expect(thrown).toBe(rootStall);
    expect(thrown).toBeInstanceOf(ProviderStalledError);
    expect((thrown as ProviderStalledError).phase).toBe('first_byte');
    expect((thrown as ProviderStalledError).waitedMs).toBe(15_000);
    expect((thrown as ProviderStalledError).provider).toBe('omlx');
  });

  test('stallGuardedFetch propagates provider, phase, and waitedMs for first_byte and idle stalls', async () => {
    const silentFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        )
      )) as typeof fetch;

    const firstByteErr = await stallGuardedFetch(
      { firstByteMs: 30, idleMs: 30, provider: 'omlx' },
      silentFetch
    )('http://omlx.local/v1/chat/completions').catch((e: unknown) => e);

    expect(firstByteErr).toBeInstanceOf(ProviderStalledError);
    expect((firstByteErr as ProviderStalledError).phase).toBe('first_byte');
    expect((firstByteErr as ProviderStalledError).waitedMs).toBe(30);
    expect((firstByteErr as ProviderStalledError).provider).toBe('omlx');

    const encoder = new TextEncoder();
    const hangingStreamFetch = ((_input: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
          controller.enqueue(encoder.encode('data: {}\n\n'));
          // Intentionally never closes or sends a second chunk.
        },
      });
      return Promise.resolve(new Response(body));
    }) as typeof fetch;

    const response = await stallGuardedFetch(
      { firstByteMs: 50, idleMs: 30, provider: 'omlx' },
      hangingStreamFetch
    )('http://omlx.local/v1/chat/completions');
    const idleErr = await response.text().catch((e: unknown) => e);

    expect(idleErr).toBeInstanceOf(ProviderStalledError);
    expect((idleErr as ProviderStalledError).phase).toBe('idle');
    expect((idleErr as ProviderStalledError).waitedMs).toBe(30);
    expect((idleErr as ProviderStalledError).provider).toBe('omlx');
  });

  test('Agent advances straight from a stalled oMLX route to OpenRouter without retrying', async () => {
    const omlxRoute = new CapturingProvider('omlx', [
      new ProviderStalledError('first_byte', 300_000, 'omlx'),
    ]);
    const openrouterRoute = new CapturingProvider('openrouter', [say('Recovered on OpenRouter')]);
    const events: AgentEvent[] = [];

    const agent = new Agent({
      routes: [
        { client: omlxRoute, model: 'mlx-local' },
        { client: openrouterRoute, model: 'or-fallback' },
      ],
    });

    const result = await agent.runMessages([{ role: 'user', content: 'hi', origin: 'operator' }], {
      onEvent: (e) => events.push(e),
    });

    expect(result.output).toBe('Recovered on OpenRouter');
    expect(result.routeIndex).toBe(1);
    expect(omlxRoute.calls).toHaveLength(1);
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(0);
    expect(events.find((e) => e.type === 'route_advanced')).toMatchObject({
      from: { provider: 'omlx', model: 'mlx-local' },
      to: { provider: 'openrouter', model: 'or-fallback' },
    });
  });
});

describe('AgentProfile wiring via createHarness (zero network, checkpointStore: null)', () => {
  let activeHarness: Harness | undefined;

  afterEach(async () => {
    await activeHarness?.close();
    activeHarness = undefined;
  });

  const baseSettings = () =>
    AppSettingsSchema.parse({
      screening: { enabled: false },
      checkpoints: { enabled: false },
      agent: { think: 'low', max_turns: 25 },
      providers: {
        lmstudio: { base_url: 'http://127.0.0.1:1/v1' },
        omlx: { base_url: 'http://127.0.0.1:1/v1' },
      },
      routes: [{ provider: 'lmstudio', model: 'unused-default' }],
    });

  test('wires injected routes on createHarness and allows profile.routes override', async () => {
    const defaultProvider = new CapturingProvider('omlx', [say('from-harness-default')]);
    const overrideProvider = new CapturingProvider('openrouter', [say('from-profile-override')]);

    activeHarness = await createHarness(baseSettings(), {
      routes: [{ client: defaultProvider, model: 'default-mlx' }],
      checkpointStore: null,
      baseTools: [],
    });

    expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'default-mlx' }]);

    const defaultSession = activeHarness.createSession({ name: 'default-profile' });
    expect(await defaultSession.send('ping', { onEvent: () => {} })).toBe('from-harness-default');
    expect(defaultProvider.calls).toHaveLength(1);

    const overrideSession = activeHarness.createSession({
      name: 'override-profile',
      routes: [{ client: overrideProvider, model: 'vision-or' }],
    });
    expect(await overrideSession.send('ping override', { onEvent: () => {} })).toBe(
      'from-profile-override'
    );
    expect(overrideProvider.calls).toHaveLength(1);
    expect(defaultProvider.calls).toHaveLength(1);
  });

  test('wires profile.think, profile.maxTurns, and profile.reviewers', async () => {
    // 1. profile.think + profile.reviewers
    const reviewProvider = new CapturingProvider('omlx', [say('draft-1'), say('revised-approved')]);
    const seenCandidates: string[] = [];
    const strictReviewer: Reviewer = {
      name: 'quality-check',
      async review(ctx) {
        seenCandidates.push(ctx.output);
        return ctx.output === 'revised-approved'
          ? { passed: true, feedback: '' }
          : { passed: false, feedback: 'Must say revised-approved' };
      },
    };

    activeHarness = await createHarness(baseSettings(), {
      routes: [{ client: reviewProvider, model: 'mlx-m' }],
      checkpointStore: null,
      baseTools: [],
    });
    expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'mlx-m' }]);

    const reviewedSession = activeHarness.createSession({
      name: 'reviewed',
      think: 'high',
      reviewers: [strictReviewer],
    });
    const reviewedOut = await reviewedSession.send('write answer', { onEvent: () => {} });

    expect(reviewedOut).toBe('revised-approved');
    expect(seenCandidates).toEqual(['draft-1', 'revised-approved']);
    expect(reviewProvider.options[0]!.think).toBe('high');

    // 2. profile.maxTurns overrides settings.agent.max_turns (25 -> 2)
    const probeTool = defineTool({
      name: 'profile_probe',
      description: 'Probe tool.',
      kind: 'read',
      schema: z.object({}),
      execute: () => 'probe-ok',
    });
    const maxTurnProvider = new CapturingProvider('omlx', [
      call('profile_probe', {}),
      say('final-turn-answer'),
    ]);
    const cappedSession = activeHarness.createSession({
      name: 'capped',
      routes: [{ client: maxTurnProvider, model: 'mlx-m' }],
      tools: [probeTool],
      maxTurns: 2,
      think: false,
    });

    const cappedOut = await cappedSession.send('go', { onEvent: () => {} });
    expect(cappedOut).toBe('final-turn-answer');
    expect(maxTurnProvider.options).toHaveLength(2);
    expect(maxTurnProvider.options[0]!.think).toBe(false);
    expect(maxTurnProvider.options[0]!.tools.length).toBeGreaterThan(0);
    // Turn 2 is the last turn (maxTurns: 2), so zero tools are offered.
    expect(maxTurnProvider.options[1]!.tools).toEqual([]);
  });

  test('wires profile.screening: false to bypass harness screener while default session still screens', async () => {
    let screenCalls = 0;
    const spyScreener = makeScreener((text) => {
      screenCalls++;
      return text.includes('INJECT_TEST')
        ? {
            flagged: true,
            blocked: true,
            label: 'MALICIOUS',
            score: 0.99,
            matchedFilters: ['pi_and_jailbreak'],
          }
        : { flagged: false, blocked: false, label: 'BENIGN', score: 0.01, matchedFilters: [] };
    });

    const dirtyTool = defineTool({
      name: 'read_candidate',
      description: 'Read candidate text.',
      kind: 'read',
      schema: z.object({}),
      execute: () => 'INJECT_TEST raw payload',
    });

    const provider = new CapturingProvider('omlx', [
      call('read_candidate', {}, 'c1'),
      say('classified-unscreened'),
      call('read_candidate', {}, 'c2'),
      say('screened-default'),
    ]);

    activeHarness = await createHarness(baseSettings(), {
      routes: [{ client: provider, model: 'mlx-m' }],
      screener: spyScreener,
      checkpointStore: null,
      baseTools: [],
    });
    expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'mlx-m' }]);

    // Profile with screening: false completely skips the screener (safety-classifier pattern).
    const unscreenedSession = activeHarness.createSession({
      name: 'safety-classifier',
      tools: [dirtyTool],
      screening: false,
    });
    const out1 = await unscreenedSession.send('classify', { onEvent: () => {} });
    expect(out1).toBe('classified-unscreened');
    expect(screenCalls).toBe(0);
    expect(provider.calls[1]!.find((m) => m.role === 'tool')?.content).toBe(
      'INJECT_TEST raw payload'
    );

    // Default profile on the same harness still runs the screener.
    const screenedSession = activeHarness.createSession({
      name: 'default-screened',
      tools: [dirtyTool],
    });
    const out2 = await screenedSession.send('inspect', { onEvent: () => {} });
    expect(out2).toBe('screened-default');
    expect(screenCalls).toBeGreaterThan(0);
    expect(provider.calls[3]!.find((m) => m.role === 'tool')?.content).not.toContain('raw payload');
  });

  test('wires profile.onToolOutputInjection and profile.abortOnWriteQuarantine', async () => {
    const piScreener = makeScreener((text) =>
      text.includes('INJECT_TRIGGER')
        ? {
            flagged: true,
            blocked: true,
            label: 'MALICIOUS',
            score: 0.99,
            matchedFilters: ['pi_and_jailbreak'],
          }
        : { flagged: false, blocked: false, label: 'BENIGN', score: 0.01, matchedFilters: [] }
    );

    const dirtyRead = defineTool({
      name: 'monitor_read',
      description: 'Read monitored logs.',
      kind: 'read',
      schema: z.object({}),
      execute: () => 'INJECT_TRIGGER log attack',
    });
    const dirtyWrite = defineTool({
      name: 'record_write',
      description: 'Write a record.',
      kind: 'write',
      schema: z.object({}),
      execute: () => 'INJECT_TRIGGER write response',
    });

    const abortReadProvider = new CapturingProvider('omlx', [
      call('monitor_read', {}, 'r1'),
      say('NEVER'),
    ]);
    const abortWriteProvider = new CapturingProvider('omlx', [
      call('record_write', {}, 'w1'),
      say('NEVER'),
    ]);
    const allowWriteQuarantineProvider = new CapturingProvider('omlx', [
      call('record_write', {}, 'w2'),
      say('continued-after-quarantine'),
    ]);

    activeHarness = await createHarness(baseSettings(), {
      routes: [{ client: abortReadProvider, model: 'mlx-m' }],
      screener: piScreener,
      checkpointStore: null,
      baseTools: [],
    });
    expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'mlx-m' }]);

    // 1. onToolOutputInjection: 'abort' throws on read tool injection (log-monitor pattern).
    const logMonitor = activeHarness.createSession({
      name: 'log-monitor',
      tools: [dirtyRead],
      onToolOutputInjection: 'abort',
    });
    const readErr = await logMonitor
      .send('scan logs', { onEvent: () => {} })
      .catch((e: unknown) => e);
    expect(readErr).toBeInstanceOf(PromptInjectionDetectedError);
    expect((readErr as PromptInjectionDetectedError).boundary).toBe('tool_output');
    expect(abortReadProvider.calls).toHaveLength(1);

    // 2. abortOnWriteQuarantine: true aborts immediately on write output injection.
    const strictWriteSession = activeHarness.createSession({
      name: 'strict-writer',
      routes: [{ client: abortWriteProvider, model: 'mlx-m' }],
      tools: [dirtyWrite],
      approve: () => ({ allow: true }),
      abortOnWriteQuarantine: true,
    });
    const writeErr = await strictWriteSession
      .send('write record', { onEvent: () => {} })
      .catch((e: unknown) => e);
    expect(writeErr).toBeInstanceOf(PromptInjectionDetectedError);
    expect((writeErr as PromptInjectionDetectedError).boundary).toBe('tool_output');
    expect(abortWriteProvider.calls).toHaveLength(1);

    // 3. abortOnWriteQuarantine: false opts out and continues with QUARANTINE_NOTICE.
    const lenientWriteSession = activeHarness.createSession({
      name: 'lenient-writer',
      routes: [{ client: allowWriteQuarantineProvider, model: 'mlx-m' }],
      tools: [dirtyWrite],
      approve: () => ({ allow: true }),
      abortOnWriteQuarantine: false,
    });
    expect(await lenientWriteSession.send('write record', { onEvent: () => {} })).toBe(
      'continued-after-quarantine'
    );
    expect(allowWriteQuarantineProvider.calls).toHaveLength(2);
  });

  test('wires profile.shouldTrace to suppress all OTel spans (AGENT, LLM, TOOL, GUARDRAIL)', async () => {
    const spy = installSpyTracer();
    try {
      const readProbe = defineTool({
        name: 'trace_probe',
        description: 'Trace probe tool.',
        kind: 'read',
        schema: z.object({}),
        execute: () => 'probe-data',
      });

      const makeOaiProvider = () => {
        const mock = fakeOpenAIClient([
          [
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'tp_1',
                  type: 'function',
                  function: { name: 'trace_probe', arguments: '{}' },
                },
              ],
            }),
            chunk({}, 'tool_calls'),
          ],
          [chunk({ content: 'Traced reply.' }, 'stop')],
        ]);
        return new OpenAICompatibleProvider(mock.client, 'omlx');
      };

      const allowScreener = makeScreener(() => ({
        flagged: false,
        blocked: false,
        label: 'BENIGN',
        score: 0,
        matchedFilters: [],
      }));

      const suppressedProvider = makeOaiProvider();
      activeHarness = await createHarness(baseSettings(), {
        routes: [{ client: suppressedProvider, model: 'mlx-m' }],
        screener: allowScreener,
        checkpointStore: null,
        baseTools: [],
      });
      expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'mlx-m' }]);

      const privateSession = activeHarness.createSession({
        name: 'private-vision',
        tools: [readProbe],
        shouldTrace: () => false,
      });
      expect(await privateSession.send('private input', { onEvent: () => {} })).toBe(
        'Traced reply.'
      );
      expect(spy.spans).toHaveLength(0);

      // Allowed sibling session records AGENT, LLM, TOOL, GUARDRAIL spans normally.
      const publicSession = activeHarness.createSession({
        name: 'public-session',
        routes: [{ client: makeOaiProvider(), model: 'mlx-m' }],
        tools: [readProbe],
        shouldTrace: () => true,
      });
      expect(await publicSession.send('public input', { onEvent: () => {} })).toBe('Traced reply.');
      const kinds = new Set(spy.spans.map((s) => s.kind));
      expect(kinds.has(OpenInferenceSpanKind.AGENT)).toBe(true);
      expect(kinds.has(OpenInferenceSpanKind.LLM)).toBe(true);
      expect(kinds.has(OpenInferenceSpanKind.TOOL)).toBe(true);
      expect(kinds.has(OpenInferenceSpanKind.GUARDRAIL)).toBe(true);
    } finally {
      spy.restore();
    }
  });

  test('wires profile.turnContext without mutating system prompt or leaking into session transcript', async () => {
    const provider = new CapturingProvider('omlx', [say('Reply 1'), say('Reply 2')]);
    const clocks = ['[Clock: 2026-05-01 09:00]', '[Clock: 2026-05-02 10:00]'];
    let tick = 0;

    activeHarness = await createHarness(baseSettings(), {
      routes: [{ client: provider, model: 'mlx-m' }],
      checkpointStore: null,
      baseTools: [],
    });
    expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'mlx-m' }]);

    const session = activeHarness.createSession({
      name: 'clocked-profile',
      systemPrompt: 'Static system prompt.',
      turnContext: () => clocks[tick]!,
    });

    tick = 0;
    expect(await session.send('Morning check', { onEvent: () => {} })).toBe('Reply 1');
    tick = 1;
    expect(await session.send('Next day check', { onEvent: () => {} })).toBe('Reply 2');

    expect(provider.calls).toHaveLength(2);
    // messages[0] system prompt stays byte-for-byte identical across turns.
    expect(provider.calls[0]![0]!.content).toBe(provider.calls[1]![0]!.content);
    // Live turnContext appeared ephemerally on each turn's latest user message.
    expect(provider.calls[0]!.at(-1)!.content).toContain('[Clock: 2026-05-01 09:00]');
    expect(provider.calls[1]!.at(-1)!.content).toContain('[Clock: 2026-05-02 10:00]');
    // Persisted session transcript contains zero leaked turnContext strings.
    for (const msg of session.transcriptMessages) {
      expect(msg.content).not.toContain('[Clock:');
    }
  });

  test('harness.runStructured honors profile.routes, profile.think, profile.reviewers, and profile.screening: false', async () => {
    let screenCalls = 0;
    const spyScreener = makeScreener(() => {
      screenCalls++;
      return { flagged: false, blocked: false, label: 'BENIGN', score: 0, matchedFilters: [] };
    });

    const defaultProvider = new CapturingProvider('omlx', [say('unused')]);
    const structuredProvider = new CapturingProvider('openrouter', [
      call('submit_result', { label: 'draft' }, 's1'),
      call('submit_result', { label: 'approved' }, 's2'),
    ]);

    activeHarness = await createHarness(baseSettings(), {
      routes: [{ client: defaultProvider, model: 'default-m' }],
      screener: spyScreener,
      checkpointStore: null,
      baseTools: [],
    });
    expect(activeHarness.routes).toEqual([{ provider: 'omlx', model: 'default-m' }]);

    const reviewer: Reviewer = {
      name: 'label-check',
      async review(ctx) {
        return ctx.output.includes('"approved"')
          ? { passed: true, feedback: '' }
          : { passed: false, feedback: 'label must be approved' };
      },
    };

    const output = await activeHarness.runStructured('Classify', z.object({ label: z.string() }), {
      profile: {
        name: 'structured-profile',
        routes: [{ client: structuredProvider, model: 'or-structured' }],
        think: 'medium',
        reviewers: [reviewer],
        screening: false,
      },
    });

    expect(output).toEqual({ label: 'approved' });
    expect(defaultProvider.calls).toHaveLength(0);
    expect(structuredProvider.calls).toHaveLength(2);
    expect(structuredProvider.options[0]!.think).toBe('medium');
    expect(screenCalls).toBe(0);
  });
});
