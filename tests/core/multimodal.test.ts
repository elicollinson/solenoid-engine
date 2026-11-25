/**
 * Multimodal vision contracts: OpenAI wire serialization for `ChatMessage.images`,
 * base64 stripping from `safeMessagesJson()` and OTel spans, route-fallback
 * preservation without input mutation, and multimodal structured output.
 *
 * 100% offline: uses mock OpenAI clients, ScriptedProvider, and an in-memory
 * OpenTelemetry TracerProvider spy.
 */
import { describe, expect, test } from 'bun:test';
import { OpenInferenceSpanKind } from '@arizeai/openinference-semantic-conventions';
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
import {
  Agent,
  type ChatImage,
  type ChatMessage,
  OpenAICompatibleProvider,
  SemanticConventions,
  defineTool,
  safeMessagesJson,
} from '../../src/core/index.js';
import { ScriptedProvider, call } from '../helpers/scripted-provider.js';

// Distinct, realistic-looking base64 fixtures with unique substrings so any
// leak into JSON or OTel span attributes is unmistakably caught.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

const PNG_IMAGE: ChatImage = { mimeType: 'image/png', data: PNG_BASE64 };
const JPEG_IMAGE: ChatImage = { mimeType: 'image/jpeg', data: JPEG_BASE64 };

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
          // Deep snapshot so later mutations cannot obscure what went on the wire.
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

interface RecordedSpan {
  name: string;
  kind: unknown;
  attributes: Record<string, unknown>;
  ended: boolean;
  exceptions: Exception[];
  status?: SpanStatus;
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
      exceptions: [],
    };
    spans.push(record);
    const id = (++counter).toString(16).padStart(16, '0');
    const span: Span = {
      spanContext: () => ({
        traceId: '1'.repeat(32),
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
      setStatus(status: SpanStatus) {
        record.status = status;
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
      recordException(exception: Exception) {
        record.exceptions.push(exception);
      },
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

  const provider: TracerProvider = {
    getTracer: () => tracer,
  };

  trace.disable();
  if (!trace.setGlobalTracerProvider(provider)) {
    throw new Error('Failed to register spy TracerProvider');
  }

  return {
    spans,
    restore() {
      trace.disable();
    },
  };
}

describe('OpenAICompatibleProvider multimodal serialization', () => {
  test('serializes a user message with one image into an OpenAI multipart content array', async () => {
    const { client, requests } = fakeOpenAIClient([[chunk({ content: 'A red pixel.' }, 'stop')]]);
    const provider = new OpenAICompatibleProvider(client, 'omlx');
    const userMessage: ChatMessage = {
      role: 'user',
      content: 'What is in this screenshot?',
      images: [PNG_IMAGE],
    };

    const reply = await provider.chat([userMessage], { model: 'mlx-vision', tools: [] });

    expect(reply.content).toBe('A red pixel.');
    expect(requests[0]!.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this screenshot?' },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${PNG_BASE64}` },
          },
        ],
      },
    ]);
    // Caller message and image array must not be mutated.
    expect(userMessage.content).toBe('What is in this screenshot?');
    expect(userMessage.images).toEqual([PNG_IMAGE]);
  });

  test('serializes multiple images on a single user message in order', async () => {
    const { client, requests } = fakeOpenAIClient([[chunk({ content: 'Compared.' }, 'stop')]]);
    const provider = new OpenAICompatibleProvider(client, 'openrouter');

    await provider.chat(
      [
        {
          role: 'user',
          content: 'Compare these two images.',
          images: [PNG_IMAGE, JPEG_IMAGE],
        },
      ],
      { model: 'google/gemma-4-26b-a4b-it', tools: [] }
    );

    expect(requests[0]!.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Compare these two images.' },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${PNG_BASE64}` },
          },
          {
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${JPEG_BASE64}` },
          },
        ],
      },
    ]);
  });

  test('keeps plain string content when images is undefined or empty', async () => {
    const { client, requests } = fakeOpenAIClient([[chunk({ content: 'ok' }, 'stop')]]);
    const provider = new OpenAICompatibleProvider(client, 'omlx');

    await provider.chat(
      [
        { role: 'user', content: 'no images field' },
        { role: 'user', content: 'empty images array', images: [] },
      ],
      { model: 'mlx-vision', tools: [] }
    );

    expect(requests[0]!.messages).toEqual([
      { role: 'user', content: 'no images field' },
      { role: 'user', content: 'empty images array' },
    ]);
  });

  test('serializes image-only user message when text content is empty', async () => {
    const { client, requests } = fakeOpenAIClient([[chunk({ content: 'Seen.' }, 'stop')]]);
    const provider = new OpenAICompatibleProvider(client, 'omlx');

    await provider.chat([{ role: 'user', content: '', images: [PNG_IMAGE] }], {
      model: 'mlx-vision',
      tools: [],
    });

    const wireMessages = requests[0]!.messages as Array<{ role: string; content: unknown }>;
    expect(wireMessages).toHaveLength(1);
    expect(Array.isArray(wireMessages[0]!.content)).toBe(true);
    const parts = wireMessages[0]!.content as Array<Record<string, unknown>>;
    expect(parts).toContainEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${PNG_BASE64}` },
    });
  });

  test('preserves images across route fallback retries without mutating caller input messages', async () => {
    const route0 = fakeOpenAIClient([new Error('route 0 model unloaded')]);
    const route1 = fakeOpenAIClient([[chunk({ content: 'Fallback vision answer' }, 'stop')]]);

    const agent = new Agent({
      systemPrompt: 'Describe images accurately.',
      routes: [
        { client: new OpenAICompatibleProvider(route0.client, 'omlx'), model: 'local-vision' },
        {
          client: new OpenAICompatibleProvider(route1.client, 'openrouter'),
          model: 'cloud-vision',
        },
      ],
    });

    const inputImages: ChatImage[] = [
      { mimeType: 'image/png', data: PNG_BASE64 },
      { mimeType: 'image/jpeg', data: JPEG_BASE64 },
    ];
    const inputMessages: ChatMessage[] = [
      {
        role: 'user',
        content: 'What do both screenshots show?',
        images: inputImages,
        origin: 'operator',
      },
    ];
    const originalSnapshot = structuredClone(inputMessages);

    const result = await agent.runMessages(inputMessages);

    expect(result.output).toBe('Fallback vision answer');
    expect(result.routeIndex).toBe(1);

    const expectedUserWire = {
      role: 'user',
      content: [
        { type: 'text', text: 'What do both screenshots show?' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG_BASE64}` } },
      ],
    };
    expect(route0.requests).toHaveLength(1);
    expect(route1.requests).toHaveLength(1);
    expect((route0.requests[0]!.messages as unknown[])[1]).toEqual(expectedUserWire);
    expect((route1.requests[0]!.messages as unknown[])[1]).toEqual(expectedUserWire);

    // Caller's input messages and nested image objects are strictly untouched.
    expect(inputMessages).toEqual(originalSnapshot);
    expect(inputMessages[0]!.images).toBe(inputImages);
    expect(inputMessages[0]!.screened).toBeUndefined();
  });

  test('preserves images across multi-turn tool calls in the same run', async () => {
    const lookupTool = defineTool({
      name: 'lookup_label',
      description: 'Look up a label.',
      kind: 'read',
      schema: z.object({ id: z.string() }),
      execute: ({ id }) => `label:${id}`,
    });

    const mock = fakeOpenAIClient([
      [
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup_label', arguments: '{"id":"42"}' },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
      ],
      [chunk({ content: 'Image matches label:42.' }, 'stop')],
    ]);

    const agent = new Agent({
      routes: [{ client: new OpenAICompatibleProvider(mock.client, 'omlx'), model: 'mlx-vision' }],
      tools: [lookupTool],
    });

    const result = await agent.runMessages([
      { role: 'user', content: 'Match this image', images: [PNG_IMAGE] },
    ]);

    expect(result.output).toBe('Image matches label:42.');
    expect(mock.requests).toHaveLength(2);
    // Both turn 1 and turn 2 carry the image_url part on the user message.
    for (const req of mock.requests) {
      const userWire = (req.messages as Array<{ role: string; content: unknown }>).find(
        (m) => m.role === 'user'
      );
      expect(userWire?.content).toEqual([
        { type: 'text', text: 'Match this image' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
      ]);
    }
  });
});

describe('safeMessagesJson and OTel span base64 stripping', () => {
  test('safeMessagesJson strips all raw base64 bytes while keeping safe image metadata', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: 'Inspect these receipts.',
        images: [PNG_IMAGE, JPEG_IMAGE],
      },
      {
        role: 'assistant',
        content: 'Done.',
        raw: { role: 'assistant', content: 'Done.', extra_provider_blob: PNG_BASE64 },
      },
    ];

    const serialized = safeMessagesJson(messages);

    // Zero raw base64 bytes (and no substantial prefix/suffix slice) may appear.
    expect(serialized).not.toContain(PNG_BASE64);
    expect(serialized).not.toContain(JPEG_BASE64);
    expect(serialized).not.toContain(PNG_BASE64.slice(0, 24));
    expect(serialized).not.toContain(JPEG_BASE64.slice(0, 24));
    expect(serialized).not.toContain('extra_provider_blob');

    // Safe metadata is preserved.
    expect(serialized).toContain('Inspect these receipts.');
    expect(serialized).toContain('image/png');
    expect(serialized).toContain('image/jpeg');

    const parsed = JSON.parse(serialized) as Array<{
      role: string;
      content: string;
      images?: Array<{ mimeType?: string; base64Length?: number; data?: unknown }>;
      raw?: unknown;
    }>;
    expect(parsed).toHaveLength(2);
    expect(parsed[1]!.raw).toBeUndefined();
    expect(parsed[0]!.images).toEqual([
      { mimeType: 'image/png', base64Length: PNG_BASE64.length },
      { mimeType: 'image/jpeg', base64Length: JPEG_BASE64.length },
    ]);
    for (const img of parsed[0]!.images ?? []) {
      expect(img).not.toHaveProperty('data');
    }
  });

  test('AGENT and LLM OTel span attributes contain zero base64 bytes while retaining metadata', async () => {
    const spy = installSpyTracer();
    try {
      const mock = fakeOpenAIClient([[chunk({ content: 'Receipt for coffee.' }, 'stop')]]);
      const provider = new OpenAICompatibleProvider(mock.client, 'omlx');
      const agent = new Agent({
        name: 'vision-agent',
        systemPrompt: 'Extract receipt details.',
        routes: [{ client: provider, model: 'mlx-vision' }],
      });

      const result = await agent.runMessages([
        {
          role: 'user',
          content: 'Read both images.',
          images: [PNG_IMAGE, JPEG_IMAGE],
          origin: 'operator',
        },
      ]);

      expect(result.output).toBe('Receipt for coffee.');

      const agentSpans = spy.spans.filter((s) => s.kind === OpenInferenceSpanKind.AGENT);
      const llmSpans = spy.spans.filter((s) => s.kind === OpenInferenceSpanKind.LLM);
      expect(agentSpans.length).toBeGreaterThanOrEqual(1);
      expect(llmSpans.length).toBeGreaterThanOrEqual(1);

      // Assert zero base64 leaks in ANY attribute of ANY span.
      for (const span of spy.spans) {
        const serializedAttrs = JSON.stringify(span.attributes);
        expect(serializedAttrs).not.toContain(PNG_BASE64);
        expect(serializedAttrs).not.toContain(JPEG_BASE64);
        expect(serializedAttrs).not.toContain(PNG_BASE64.slice(0, 24));
        expect(serializedAttrs).not.toContain(JPEG_BASE64.slice(0, 24));
      }

      // AGENT and LLM input.value preserve safe metadata (mimeType + length/count).
      for (const span of [...agentSpans, ...llmSpans]) {
        const inputVal = String(span.attributes[SemanticConventions.INPUT_VALUE] ?? '');
        expect(inputVal).toContain('Read both images.');
        expect(inputVal).toContain('image/png');
        expect(inputVal).toContain('image/jpeg');
        expect(inputVal).toContain(String(PNG_BASE64.length));
        expect(inputVal).toContain(String(JPEG_BASE64.length));
      }
    } finally {
      spy.restore();
    }
  });
});

describe('Multimodal structured output', () => {
  const ReceiptSchema = z.object({
    merchant: z.string(),
    totalCents: z.number().int().nonnegative(),
    tags: z.array(z.string()),
  });

  test('completes via submit_result with repair feedback over OpenAICompatibleProvider', async () => {
    const mock = fakeOpenAIClient([
      // Turn 1: malformed schema submission (totalCents is a string instead of integer)
      [
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'sub_1',
              type: 'function',
              function: {
                name: 'submit_result',
                arguments: JSON.stringify({
                  merchant: 'Blue Bottle',
                  totalCents: '$5.50',
                  tags: [],
                }),
              },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
      ],
      // Turn 2: schema-valid submission
      [
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'sub_2',
              type: 'function',
              function: {
                name: 'submit_result',
                arguments: JSON.stringify({
                  merchant: 'Blue Bottle',
                  totalCents: 550,
                  tags: ['coffee'],
                }),
              },
            },
          ],
        }),
        chunk({}, 'tool_calls'),
      ],
    ]);

    const agent = new Agent({
      routes: [{ client: new OpenAICompatibleProvider(mock.client, 'omlx'), model: 'mlx-vision' }],
    });

    const result = await agent.runMessages(
      [{ role: 'user', content: 'Extract receipt JSON.', images: [PNG_IMAGE] }],
      { schema: ReceiptSchema }
    );

    expect(result.output).toEqual({
      merchant: 'Blue Bottle',
      totalCents: 550,
      tags: ['coffee'],
    });
    expect(mock.requests).toHaveLength(2);

    // Turn 1 carried both the multipart image and submit_result tool schema.
    const req0Messages = mock.requests[0]!.messages as Array<{ role: string; content: unknown }>;
    const userMsg0 = req0Messages.find((m) => m.role === 'user');
    expect(userMsg0?.content).toEqual([
      { type: 'text', text: 'Extract receipt JSON.' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
    ]);
    const req0Tools = mock.requests[0]!.tools as Array<{ function: { name: string } }>;
    expect(req0Tools.map((t) => t.function.name)).toContain('submit_result');

    // Turn 2 included the schema rejection repair message.
    const req1Messages = mock.requests[1]!.messages as Array<{ role: string; content: unknown }>;
    const toolRejection = req1Messages.find((m) => m.role === 'tool');
    expect(String(toolRejection?.content)).toStartWith('Result rejected:');
  });

  test('validates multimodal structured output identically to text structured output', async () => {
    const provider = new ScriptedProvider('fake', [
      call('submit_result', { merchant: 'Cafe', totalCents: 425, tags: ['espresso'] }),
    ]);
    const agent = new Agent({ routes: [{ client: provider, model: 'vision-m' }] });

    const result = await agent.runMessages(
      [{ role: 'user', content: 'Parse receipt', images: [PNG_IMAGE, JPEG_IMAGE] }],
      { schema: ReceiptSchema }
    );

    expect(result.output).toEqual({
      merchant: 'Cafe',
      totalCents: 425,
      tags: ['espresso'],
    });
    expect(provider.calls[0]!.find((m) => m.role === 'user')?.images).toEqual([
      PNG_IMAGE,
      JPEG_IMAGE,
    ]);
    expect(provider.offered[0]).toContain('submit_result');
  });
});
