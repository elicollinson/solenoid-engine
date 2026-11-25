/**
 * KV-cache / looped-transformer prefix stability contracts:
 * - Byte-for-byte invariant `messages[0]` system prompt across multi-turn
 *   conversations with an advancing clock and changing `turnContext`.
 * - Ephemeral injection of agent-level and run-level `turnContext` onto the
 *   latest user message, stripped from `result.messages` so stale timestamps
 *   and ambient guidance never accumulate in the transcript.
 * - Sticky, deterministic append-only `open_tool_group` tool definition ordering
 *   across turns so KV-cache prefixes are preserved when additional groups open.
 *
 * 100% offline: uses in-memory recording providers.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  Agent,
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
  type FunctionToolDefinition,
  defineTool,
} from '../../src/core/index.js';
import {
  OPEN_TOOL_GROUP,
  Session,
  defineToolGroup,
  profileTools,
} from '../../src/harness/index.js';
import { type Step, call, say } from '../helpers/scripted-provider.js';
import { readTool } from '../helpers/tools.js';

class RecordingProvider implements ChatProvider {
  readonly calls: ChatMessage[][] = [];
  readonly toolDefs: FunctionToolDefinition[][] = [];

  constructor(
    readonly providerName: string,
    private readonly steps: Step[]
  ) {}

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    this.calls.push(structuredClone(messages));
    this.toolDefs.push(structuredClone(opts.tools));
    const step = this.steps.shift();
    if (!step) throw new Error(`${this.providerName}: script exhausted`);
    if (step instanceof Error) throw step;
    const msg = typeof step === 'function' ? step(messages, opts) : step;
    if (msg.content) opts.onDelta?.({ type: 'text', text: msg.content });
    return msg;
  }
}

describe('KV-cache prefix stability & ephemeral turnContext', () => {
  const SYSTEM_PROMPT = 'You are Solenoid. Keep answers direct and accurate.';

  test('5-turn conversation with advancing mock clock keeps messages[0] byte-for-byte identical and strips turnContext from transcript', async () => {
    const t0 = Date.parse('2026-05-01T09:00:00.000Z');
    const timestamps = [
      t0, // Turn 1: t0
      t0 + 2 * 60_000, // Turn 2: t0 + 2m
      t0 + 60 * 60_000, // Turn 3: t0 + 1h
      t0 + 25 * 60 * 60_000, // Turn 4: t0 + 25h (crosses day boundary!)
      t0 + 26 * 60 * 60_000 + 15 * 60_000, // Turn 5: t0 + 26h 15m
    ];
    const guidances = [
      'Guidance: morning briefing mode',
      'Guidance: concise answers',
      'Guidance: cite sources',
      'Guidance: next-day check-in',
      'Guidance: wrap up summary',
    ];
    const userPrompts = [
      'What is on my schedule?',
      'Any updates since two minutes ago?',
      'Check again an hour later.',
      'Good morning, new day check.',
      'Give me a final recap.',
    ];

    let currentTurn = 0;
    const turnContextValue = (idx: number) =>
      `[Context: ${new Date(timestamps[idx]!).toISOString()} | ${guidances[idx]!}]`;

    const provider = new RecordingProvider(
      'omlx',
      userPrompts.map((_, i) => say(`Reply #${i + 1}`))
    );

    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [{ client: provider, model: 'mlx-looped-transformer' }],
      turnContext: () => turnContextValue(currentTurn),
    });

    let transcript: ChatMessage[] = [];
    const seenContexts: string[] = [];

    for (let i = 0; i < 5; i++) {
      currentTurn = i;
      const ctx = turnContextValue(i);
      seenContexts.push(ctx);

      const prevTranscript = structuredClone(transcript);
      const result = await agent.runMessages([
        ...transcript,
        { role: 'user', content: userPrompts[i]!, origin: 'operator' },
      ]);

      expect(result.output).toBe(`Reply #${i + 1}`);

      const sent = provider.calls[i]!;
      // 1. messages[0] is strictly byte-for-byte identical across all 5 turns.
      expect(sent[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
      expect(sent[0]!.content).toBe(SYSTEM_PROMPT);

      // 2. Prefix invariance: every message prior to the newly appended user message
      //    matches the previous persisted transcript verbatim (KV-cache prefix hit).
      if (i > 0) {
        expect(sent.slice(0, prevTranscript.length).map((m) => [m.role, m.content])).toEqual(
          prevTranscript.map((m) => [m.role, m.content])
        );
      }

      // 3. Live turnContext is appended ephemerally to the latest user message sent to provider.
      const latestSentUser = sent.at(-1)!;
      expect(latestSentUser.role).toBe('user');
      expect(latestSentUser.content).toContain(userPrompts[i]!);
      expect(latestSentUser.content).toContain(ctx);

      // 4. Earlier user messages sent on this turn contain zero stale turnContext strings.
      const earlierUserMessages = sent.slice(0, -1).filter((m) => m.role === 'user');
      expect(earlierUserMessages.map((m) => m.content)).toEqual(userPrompts.slice(0, i));

      // 5. Ephemeral turnContext is completely stripped from persisted result.messages.
      for (const msg of result.messages) {
        for (const priorCtx of seenContexts) {
          expect(msg.content).not.toContain(priorCtx);
        }
      }
      const storedUserMessages = result.messages.filter((m) => m.role === 'user');
      expect(storedUserMessages.map((m) => m.content)).toEqual(userPrompts.slice(0, i + 1));

      transcript = result.messages;
    }

    // All 5 calls had strictly identical messages[0].
    expect(provider.calls).toHaveLength(5);
    const systemPrompts = provider.calls.map((c) => c[0]!.content);
    expect(new Set(systemPrompts).size).toBe(1);
    expect(systemPrompts[0]).toBe(SYSTEM_PROMPT);
  });

  test('keeps messages[0] stable and strips turnContext across multi-step tool calls in a single run', async () => {
    const pingTool = defineTool({
      name: 'ping',
      description: 'Return pong.',
      kind: 'read',
      schema: z.object({}),
      execute: () => 'pong',
    });

    const ctx = '[Context: 2026-05-01T12:00:00.000Z | tool turn]';
    const provider = new RecordingProvider('omlx', [call('ping', {}), say('Pong received.')]);
    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [{ client: provider, model: 'mlx-m' }],
      tools: [pingTool],
      turnContext: () => ctx,
    });

    const result = await agent.runMessages([
      { role: 'user', content: 'Run ping.', origin: 'operator' },
    ]);

    expect(result.output).toBe('Pong received.');
    expect(provider.calls).toHaveLength(2);
    // messages[0] byte-for-byte identical on both steps.
    expect(provider.calls[0]![0]!.content).toBe(SYSTEM_PROMPT);
    expect(provider.calls[1]![0]!.content).toBe(SYSTEM_PROMPT);
    // Step 1 user message carried the ephemeral turnContext.
    expect(provider.calls[0]![1]!.content).toContain('Run ping.');
    expect(provider.calls[0]![1]!.content).toContain(ctx);
    // Persisted transcript strips the ephemeral turnContext cleanly.
    const storedUser = result.messages.find((m) => m.role === 'user');
    expect(storedUser?.content).toBe('Run ping.');
    for (const m of result.messages) {
      expect(m.content).not.toContain(ctx);
    }
  });

  test('omits modification when turnContext returns undefined or empty string', async () => {
    const values: Array<string | undefined> = [undefined, ''];
    let idx = 0;
    const provider = new RecordingProvider('omlx', [say('r1'), say('r2')]);
    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [{ client: provider, model: 'mlx-m' }],
      turnContext: () => values[idx++],
    });

    const r1 = await agent.runMessages([{ role: 'user', content: 'Hello', origin: 'operator' }]);
    const r2 = await agent.runMessages([
      ...r1.messages,
      { role: 'user', content: 'World', origin: 'operator' },
    ]);

    expect(provider.calls[0]![1]!.content).toBe('Hello');
    expect(provider.calls[1]!.at(-1)!.content).toBe('World');
    expect(r2.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'Hello',
      'World',
    ]);
  });

  test('preserves ephemeral turnContext across route fallback and strips it from final transcript', async () => {
    const ctx = '[Context: fallback-turn-clock]';
    const route0 = new RecordingProvider('omlx', [new Error('route 0 down')]);
    const route1 = new RecordingProvider('openrouter', [say('Answered on route 1.')]);

    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [
        { client: route0, model: 'local' },
        { client: route1, model: 'cloud' },
      ],
      turnContext: () => ctx,
    });

    const result = await agent.runMessages([
      { role: 'user', content: 'Check status', origin: 'operator' },
    ]);

    expect(result.output).toBe('Answered on route 1.');
    expect(result.routeIndex).toBe(1);
    expect(route0.calls[0]![0]!.content).toBe(SYSTEM_PROMPT);
    expect(route1.calls[0]![0]!.content).toBe(SYSTEM_PROMPT);
    expect(route0.calls[0]![1]!.content).toContain(ctx);
    expect(route1.calls[0]![1]!.content).toContain(ctx);
    expect(result.messages.find((m) => m.role === 'user')?.content).toBe('Check status');
    for (const m of result.messages) {
      expect(m.content).not.toContain(ctx);
    }
  });

  test('run-level options.turnContext (string and function) injects ephemerally and strips from transcript', async () => {
    const provider = new RecordingProvider('omlx', [say('First'), say('Second')]);
    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [{ client: provider, model: 'mlx-m' }],
    });

    const r1 = await agent.runMessages([{ role: 'user', content: 'Task 1', origin: 'operator' }], {
      turnContext: '[RunGuidance: static string]',
    });

    expect(provider.calls[0]![0]!.content).toBe(SYSTEM_PROMPT);
    expect(provider.calls[0]![1]!.content).toContain('Task 1');
    expect(provider.calls[0]![1]!.content).toContain('[RunGuidance: static string]');
    expect(r1.messages.find((m) => m.role === 'user')?.content).toBe('Task 1');

    const r2 = await agent.runMessages(
      [...r1.messages, { role: 'user', content: 'Task 2', origin: 'operator' }],
      { turnContext: () => '[RunGuidance: dynamic callback]' }
    );

    expect(provider.calls[1]![0]!.content).toBe(SYSTEM_PROMPT);
    expect(provider.calls[1]!.at(-1)!.content).toContain('Task 2');
    expect(provider.calls[1]!.at(-1)!.content).toContain('[RunGuidance: dynamic callback]');
    expect(r2.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'Task 1',
      'Task 2',
    ]);
    for (const m of r2.messages) {
      expect(m.content).not.toContain('[RunGuidance:');
    }
  });

  test('run-level options.turnContext overrides or combines cleanly with agent-level turnContext and strips all ephemeral text', async () => {
    const provider = new RecordingProvider('omlx', [say('Combined or overridden.')]);
    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [{ client: provider, model: 'mlx-m' }],
      turnContext: () => '[AgentClock: 2026-05-01T09:00Z]',
    });

    const result = await agent.runMessages(
      [{ role: 'user', content: 'Summarize inbox', origin: 'operator' }],
      { turnContext: '[RunGuidance: focus on urgent items]' }
    );

    expect(result.output).toBe('Combined or overridden.');
    expect(provider.calls[0]![0]!.content).toBe(SYSTEM_PROMPT);
    const sentUser = provider.calls[0]![1]!.content;
    expect(sentUser).toContain('Summarize inbox');
    expect(sentUser).toContain('[RunGuidance: focus on urgent items]');

    // Neither run-level nor agent-level ephemeral context may leak into persisted transcript.
    expect(result.messages.find((m) => m.role === 'user')?.content).toBe('Summarize inbox');
    for (const m of result.messages) {
      expect(m.content).not.toContain('[RunGuidance:');
      expect(m.content).not.toContain('[AgentClock:');
    }
  });

  test('Session.turnContext keeps system prompt invariant and strips ephemeral context from session transcript', async () => {
    const clocks = ['2026-05-01 09:00', '2026-05-01 09:05', '2026-05-02 10:15'];
    let turn = 0;
    const provider = new RecordingProvider('omlx', [say('A1'), say('A2'), say('A3')]);
    const agent = new Agent({
      systemPrompt: SYSTEM_PROMPT,
      routes: [{ client: provider, model: 'mlx-m' }],
    });
    const session = new Session(agent, {
      turnContext: () => `[Now: ${clocks[turn]!}]`,
    });

    const prompts = ['Turn one', 'Turn two', 'Turn three'];
    for (let i = 0; i < prompts.length; i++) {
      turn = i;
      await session.send(prompts[i]!, { onEvent: () => {} });
    }

    expect(provider.calls).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(provider.calls[i]![0]!.content).toBe(SYSTEM_PROMPT);
      expect(provider.calls[i]!.at(-1)!.content).toContain(prompts[i]!);
      expect(provider.calls[i]!.at(-1)!.content).toContain(`[Now: ${clocks[i]!}]`);
    }

    // Stored transcript retains only user prompts and never accumulates clocks.
    const storedUsers = session.transcriptMessages.filter((m) => m.role === 'user');
    expect(storedUsers.map((m) => m.content)).toEqual(prompts);
    for (const m of session.transcriptMessages) {
      expect(m.content).not.toContain('[Now:');
    }
  });
});

describe('Sticky open_tool_group deterministic append-only ordering', () => {
  const sharedRead = readTool('calendar_read');
  const groupA = defineToolGroup({
    name: 'calendar',
    summary: 'Calendar events and schedule.',
    briefing: 'Use calendar tools to inspect events.',
    tools: [readTool('calendar_list'), sharedRead],
  });
  const groupB = defineToolGroup({
    name: 'reminders',
    summary: 'Personal reminders and due dates.',
    briefing: 'Use reminder tools to inspect and manage reminders.',
    tools: [readTool('reminders_list'), readTool('reminders_due')],
  });
  const groupC = defineToolGroup({
    name: 'notes',
    summary: 'Notes linked to calendar entries.',
    briefing: 'Use note tools alongside calendar references.',
    tools: [sharedRead, readTool('notes_search')],
  });

  const heldTools = [readTool('alpha_read'), readTool('beta_read')];

  test('opening group A then group B then overlapping group C preserves exact prefix index order', async () => {
    const provider = new RecordingProvider('omlx', [
      // Run 1: open calendar (Group A), then answer
      call(OPEN_TOOL_GROUP, { group: 'calendar' }, 'open_a'),
      say('Calendar is open.'),
      // Run 2: open reminders (Group B), then answer
      call(OPEN_TOOL_GROUP, { group: 'reminders' }, 'open_b'),
      say('Reminders are also open.'),
      // Run 3: open notes (Group C sharing calendar_read), then re-open calendar, then answer
      call(OPEN_TOOL_GROUP, { group: 'notes' }, 'open_c'),
      call(OPEN_TOOL_GROUP, { group: 'calendar' }, 'open_a_again'),
      say('All groups ready.'),
    ]);

    const tools = profileTools(heldTools, { toolGroups: [groupA, groupB, groupC] });
    const agent = new Agent({
      systemPrompt: 'Assistant with tool groups.',
      routes: [{ client: provider, model: 'mlx-m' }],
      tools,
    });

    const r1 = await agent.runMessages([
      { role: 'user', content: 'Check calendar', origin: 'operator' },
    ]);
    const r2 = await agent.runMessages([
      ...r1.messages,
      { role: 'user', content: 'Now check reminders', origin: 'operator' },
    ]);
    await agent.runMessages([
      ...r2.messages,
      { role: 'user', content: 'Now check notes', origin: 'operator' },
    ]);

    const offeredNames = provider.toolDefs.map((defs) => defs.map((d) => d.function.name));

    // Call 0: only held tools + opener.
    expect(offeredNames[0]).toEqual(['alpha_read', 'beta_read', OPEN_TOOL_GROUP]);

    // Call 1 (after opening Group A): Group A appended strictly at the end.
    expect(offeredNames[1]).toEqual([
      'alpha_read',
      'beta_read',
      OPEN_TOOL_GROUP,
      'calendar_list',
      'calendar_read',
    ]);
    expect(provider.toolDefs[1]!.slice(0, 3)).toEqual(provider.toolDefs[0]!);

    // Call 2 (turn 2 start): Group A stayed sticky in the exact same order.
    expect(provider.toolDefs[2]).toEqual(provider.toolDefs[1]);

    // Call 3 (after opening Group B): initial held + Group A unchanged at 0..4; Group B strictly at 5..6.
    expect(offeredNames[3]).toEqual([
      'alpha_read',
      'beta_read',
      OPEN_TOOL_GROUP,
      'calendar_list',
      'calendar_read',
      'reminders_list',
      'reminders_due',
    ]);
    expect(JSON.stringify(provider.toolDefs[3]!.slice(0, 5))).toBe(
      JSON.stringify(provider.toolDefs[1]!)
    );

    // Call 4 (turn 3 start): Group A + Group B stayed sticky in exact index order.
    expect(provider.toolDefs[4]).toEqual(provider.toolDefs[3]);

    // Call 5 (after opening Group C sharing calendar_read): calendar_read stays at index 4;
    // notes_search is strictly appended at index 7.
    expect(offeredNames[5]).toEqual([
      'alpha_read',
      'beta_read',
      OPEN_TOOL_GROUP,
      'calendar_list',
      'calendar_read',
      'reminders_list',
      'reminders_due',
      'notes_search',
    ]);
    expect(JSON.stringify(provider.toolDefs[5]!.slice(0, 7))).toBe(
      JSON.stringify(provider.toolDefs[3]!)
    );

    // Call 6 (after re-opening Group A): identical tool definitions, zero reordering.
    expect(provider.toolDefs[6]).toEqual(provider.toolDefs[5]);
  });

  test('opening group B before group A orders tools strictly by open order (never re-sorted)', async () => {
    const provider = new RecordingProvider('omlx', [
      call(OPEN_TOOL_GROUP, { group: 'reminders' }, 'open_b_first'),
      call(OPEN_TOOL_GROUP, { group: 'calendar' }, 'open_a_second'),
      say('Done.'),
    ]);

    const tools = profileTools(heldTools, { toolGroups: [groupA, groupB] });
    const agent = new Agent({
      routes: [{ client: provider, model: 'mlx-m' }],
      tools,
    });

    await agent.runMessages([{ role: 'user', content: 'Reminders then calendar' }]);

    const offeredNames = provider.toolDefs.map((defs) => defs.map((d) => d.function.name));
    expect(offeredNames[0]).toEqual(['alpha_read', 'beta_read', OPEN_TOOL_GROUP]);
    expect(offeredNames[1]).toEqual([
      'alpha_read',
      'beta_read',
      OPEN_TOOL_GROUP,
      'reminders_list',
      'reminders_due',
    ]);
    expect(offeredNames[2]).toEqual([
      'alpha_read',
      'beta_read',
      OPEN_TOOL_GROUP,
      'reminders_list',
      'reminders_due',
      'calendar_list',
      'calendar_read',
    ]);
    // Prefix 0..4 from call 1 is strictly preserved in call 2.
    expect(JSON.stringify(provider.toolDefs[2]!.slice(0, 5))).toBe(
      JSON.stringify(provider.toolDefs[1]!)
    );
  });
});
