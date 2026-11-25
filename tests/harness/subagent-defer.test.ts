/**
 * End-to-End Subagent `defer` Approval Mode Tests.
 *
 * Exercises Harness profiles with `canSpawn: true`, `subagentApproval: 'defer'`,
 * and `onSubagentDefer`, standing permission rules (`allow` / `deny` / `ask`),
 * `readOnly: true` children, and parent `appendExternalTurn({ source: 'deferred_settlement' })`.
 *
 * 100% offline / sandbox-safe: uses an in-process scripted ChatProvider with zero
 * network or TCP listeners.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { AGUIEvent } from '@ag-ui/core';
import { z } from 'zod';
import { AppSettingsSchema } from '../../src/config/index.js';
import {
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
  defineTool,
} from '../../src/core/index.js';
import {
  type Harness,
  type PermissionRules,
  SqliteCheckpointStore,
  type SubagentDeferRequest,
  createHarness,
} from '../../src/harness/index.js';
import { type Step, call, say } from '../helpers/scripted-provider.js';

const openHarnesses: Harness[] = [];

afterEach(async () => {
  while (openHarnesses.length) {
    const h = openHarnesses.pop()!;
    await h.close();
  }
});

/** Deterministic router provider separating parent turns from child turns via system prompt. */
class ParentChildRouterProvider implements ChatProvider {
  readonly providerName = 'scripted';
  readonly parentCalls: ChatMessage[][] = [];
  readonly childCalls: ChatMessage[][] = [];
  readonly childOffered: string[][] = [];

  constructor(
    private readonly parentSteps: Step[],
    private readonly childSteps: Step[]
  ) {}

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    const isChild =
      messages[0]?.role === 'system' && messages[0].content.includes('You are a subagent.');
    const queue = isChild ? this.childSteps : this.parentSteps;
    if (isChild) {
      this.childCalls.push(messages.map((m) => ({ ...m })));
      this.childOffered.push(opts.tools.map((t) => t.function.name));
    } else {
      this.parentCalls.push(messages.map((m) => ({ ...m })));
    }
    const step = queue.shift();
    if (!step) throw new Error(`${isChild ? 'child' : 'parent'}: script exhausted`);
    if (step instanceof Error) throw step;
    const msg = typeof step === 'function' ? step(messages, opts) : step;
    if (msg.content) opts.onDelta?.({ type: 'text', text: msg.content });
    return msg;
  }
}

function makeRemindersTools(readLog: string[], writeLog: string[]) {
  const remindersList = defineTool({
    name: 'reminders_list',
    description: 'List existing reminders.',
    kind: 'read',
    schema: z.object({}),
    execute: () => {
      readLog.push('listed');
      return JSON.stringify(['Renew passport']);
    },
  });

  const remindersCreate = defineTool({
    name: 'reminders_create',
    description: 'Create a new reminder.',
    kind: 'write',
    schema: z.object({ title: z.string() }),
    execute: ({ title }) => {
      writeLog.push(title);
      return `Created reminder: ${title}`;
    },
  });

  return { remindersList, remindersCreate };
}

function offlineSettings(rules: PermissionRules = {}) {
  return AppSettingsSchema.parse({
    screening: { enabled: false },
    providers: {
      lmstudio: {
        base_url: 'http://127.0.0.1:1/v1',
        stall: { first_byte_ms: 500, idle_ms: 500 },
      },
    },
    routes: [{ provider: 'lmstudio', model: 'scripted' }],
    approvals: { rules },
    device: { id: 'dev-defer-test', name: 'defer-mac' },
  });
}

describe('Subagent defer approval mode (end-to-end Harness)', () => {
  test('child write under ask invokes onSubagentDefer non-blockingly, finishes remaining read work, triggers parent onAutoTurn, and parent absorbs deferred_settlement', async () => {
    const readLog: string[] = [];
    const writeLog: string[] = [];
    const { remindersList, remindersCreate } = makeRemindersTools(readLog, writeLog);

    const router = new ParentChildRouterProvider(
      [
        // Turn 1: parent spawns background planner subagent and ends its turn.
        call('spawn_subagent', { name: 'planner', task: 'Create Pay rent reminder and list all' }),
        say('I started planner in the background.'),
        // Auto-turn triggered when planner finishes.
        say('Planner checked your reminders and queued "Pay rent" for your approval.'),
        // Turn 2: after user approves deferred write & parent records deferred_settlement.
        say('Yes, "Pay rent" has been created and saved.'),
      ],
      [
        // Child step 1: tries write tool under `ask` -> deferred via onSubagentDefer.
        call('reminders_create', { title: 'Pay rent' }, 'child-w1'),
        // Child step 2: continues remaining read work non-blockingly.
        call('reminders_list', {}, 'child-r1'),
        // Child final report back to parent.
        say('Existing reminder: Renew passport. Creating "Pay rent" was deferred for user approval.'),
      ]
    );

    const store = new SqliteCheckpointStore(':memory:');
    const harness = await createHarness(offlineSettings(), {
      checkpointStore: store,
      routes: [{ client: router, model: 'scripted' }],
      screener: null,
      baseTools: [remindersList, remindersCreate],
    });
    openHarnesses.push(harness);

    const deferredRequests: SubagentDeferRequest[] = [];
    const parent = harness.createSession({
      name: 'assistant',
      canSpawn: true,
      subagentApproval: 'defer',
      onSubagentDefer: (req) => {
        deferredRequests.push(req);
        return {
          allow: false,
          tell: `Deferred ${req.tool} for human approval (subagent ${req.subagentId}). Finish any remaining read-only work.`,
        };
      },
    });

    const autoAnswers: string[] = [];
    const autoEvents: AGUIEvent[] = [];
    const autoTurnPromises: Array<Promise<void>> = [];
    parent.onAutoTurn((turn) => {
      autoTurnPromises.push(
        turn({ onEvent: (e) => autoEvents.push(e) }).then((ans) => {
          autoAnswers.push(ans);
        })
      );
    });

    const firstReply = await parent.send('Check my reminders and add Pay rent', {
      onEvent: () => {},
    });
    expect(firstReply).toBe('I started planner in the background.');

    await parent.idle();
    await Promise.all(autoTurnPromises);

    // 1. onSubagentDefer received the structured subagent context and args.
    expect(deferredRequests).toHaveLength(1);
    expect(deferredRequests[0]).toMatchObject({
      subagentId: 'sa-1',
      subagentName: 'planner',
      tool: 'reminders_create',
      toolCallId: 'child-w1',
      kind: 'write',
      args: { title: 'Pay rent' },
    });

    // 2. Write did NOT execute; child continued non-blockingly and ran its remaining read tool.
    expect(writeLog).toEqual([]);
    expect(readLog).toEqual(['listed']);

    // Child received the deferred `tell` message from onSubagentDefer.
    const childToolResult = router.childCalls[1]?.find(
      (m) => m.role === 'tool' && m.toolCallId === 'child-w1'
    );
    expect(childToolResult?.content).toContain('Deferred reminders_create for human approval');

    // 3. Parent's onAutoTurn fired with the child's report.
    expect(autoAnswers).toEqual([
      'Planner checked your reminders and queued "Pay rent" for your approval.',
    ]);
    expect(autoEvents.some((e) => e.type === 'TEXT_MESSAGE_START' && e.role === 'developer')).toBe(
      true
    );
    const autoOpeningMsg = router.parentCalls[2]?.at(-1)?.content ?? '';
    expect(autoOpeningMsg).toContain('planner (sa-1) done');
    expect(autoOpeningMsg).toContain('Creating "Pay rent" was deferred for user approval.');

    // 4. Parent records later deferred approval settlement via appendExternalTurn.
    await parent.appendExternalTurn({
      source: 'deferred_settlement',
      assistantText: 'Approved deferred action: reminders_create({"title":"Pay rent"}) ran and succeeded.',
    });

    const loadedAfterSettlement = await store.load(parent.threadId);
    const settlementMsg = loadedAfterSettlement?.checkpoint.transcript.find((m) =>
      m.content.includes('Approved deferred action: reminders_create')
    );
    expect(settlementMsg).toBeDefined();
    expect(
      (settlementMsg?.metadata?.solenoid as { source?: unknown } | undefined)?.source
    ).toBe('deferred_settlement');

    // 5. Next user turn sees the deferred settlement in its transcript sent to the provider.
    const followUp = await parent.send('Did the Pay rent reminder land?', { onEvent: () => {} });
    expect(followUp).toBe('Yes, "Pay rent" has been created and saved.');
    const nextTurnTranscript = router.parentCalls[3] ?? [];
    expect(
      nextTurnTranscript.some(
        (m) =>
          m.role === 'assistant' &&
          m.content.includes('Approved deferred action: reminders_create({"title":"Pay rent"})')
      )
    ).toBe(true);
  });

  test('standing rule `allow` runs child write directly without invoking onSubagentDefer', async () => {
    const readLog: string[] = [];
    const writeLog: string[] = [];
    const { remindersList, remindersCreate } = makeRemindersTools(readLog, writeLog);

    const router = new ParentChildRouterProvider(
      [
        call('spawn_subagent', { name: 'auto-writer', task: 'Create Buy milk reminder' }),
        say('Started auto-writer.'),
        say('Reminder "Buy milk" was created.'),
      ],
      [call('reminders_create', { title: 'Buy milk' }, 'cw-allow'), say('Created Buy milk.')]
    );

    const harness = await createHarness(offlineSettings({ 'reminders.write': 'allow' }), {
      checkpointStore: null,
      routes: [{ client: router, model: 'scripted' }],
      screener: null,
      baseTools: [remindersList, remindersCreate],
    });
    openHarnesses.push(harness);

    const deferredRequests: SubagentDeferRequest[] = [];
    const parent = harness.createSession({
      name: 'assistant',
      canSpawn: true,
      subagentApproval: 'defer',
      onSubagentDefer: (req) => {
        deferredRequests.push(req);
        return { allow: false, tell: 'should not be called' };
      },
    });

    const autoTurnPromises: Array<Promise<unknown>> = [];
    parent.onAutoTurn((turn) => {
      autoTurnPromises.push(turn({ onEvent: () => {} }));
    });

    await parent.send('Create Buy milk via subagent', { onEvent: () => {} });
    await parent.idle();
    await Promise.all(autoTurnPromises);

    expect(writeLog).toEqual(['Buy milk']);
    expect(deferredRequests).toHaveLength(0);
    expect(
      router.childCalls[1]?.find((m) => m.role === 'tool' && m.toolCallId === 'cw-allow')?.content
    ).toBe('Created reminder: Buy milk');
  });

  test('standing rule `deny` refuses child write without invoking onSubagentDefer', async () => {
    const readLog: string[] = [];
    const writeLog: string[] = [];
    const { remindersList, remindersCreate } = makeRemindersTools(readLog, writeLog);

    const router = new ParentChildRouterProvider(
      [
        call('spawn_subagent', { name: 'denied-writer', task: 'Create Blocked reminder' }),
        say('Started denied-writer.'),
        say('Standing policy denied creating the reminder.'),
      ],
      [call('reminders_create', { title: 'Blocked' }, 'cw-deny'), say('Denied by policy.')]
    );

    const harness = await createHarness(offlineSettings({ reminders_create: 'deny' }), {
      checkpointStore: null,
      routes: [{ client: router, model: 'scripted' }],
      screener: null,
      baseTools: [remindersList, remindersCreate],
    });
    openHarnesses.push(harness);

    const deferredRequests: SubagentDeferRequest[] = [];
    const parent = harness.createSession({
      name: 'assistant',
      canSpawn: true,
      subagentApproval: 'defer',
      onSubagentDefer: (req) => {
        deferredRequests.push(req);
        return { allow: false, tell: 'should not be called' };
      },
    });

    const autoTurnPromises: Array<Promise<unknown>> = [];
    parent.onAutoTurn((turn) => {
      autoTurnPromises.push(turn({ onEvent: () => {} }));
    });

    await parent.send('Try creating blocked reminder', { onEvent: () => {} });
    await parent.idle();
    await Promise.all(autoTurnPromises);

    expect(writeLog).toEqual([]);
    expect(deferredRequests).toHaveLength(0);
    const childToolResult = router.childCalls[1]?.find(
      (m) => m.role === 'tool' && m.toolCallId === 'cw-deny'
    );
    expect(childToolResult?.content).toContain('A standing rule denies reminders_create');
  });

  test('readOnly: true child strips write tools so onSubagentDefer is never reachable (both child-requested and parent readOnly)', async () => {
    const readLog: string[] = [];
    const writeLog: string[] = [];
    const { remindersList, remindersCreate } = makeRemindersTools(readLog, writeLog);

    // Case A: Non-readOnly parent spawns a readOnly: true child via spawn_subagent.
    const routerA = new ParentChildRouterProvider(
      [
        call('spawn_subagent', {
          name: 'ro-researcher',
          task: 'Read reminders only',
          readOnly: true,
        }),
        say('Started read-only researcher.'),
        say('Researcher finished.'),
      ],
      [
        // Even if the child model hallucinates calling reminders_create, it is not even registered.
        call('reminders_create', { title: 'Sneaky' }, 'ro-w1'),
        call('reminders_list', {}, 'ro-r1'),
        say('Could not write; listed reminders.'),
      ]
    );

    const harnessA = await createHarness(offlineSettings(), {
      checkpointStore: null,
      routes: [{ client: routerA, model: 'scripted' }],
      screener: null,
      baseTools: [remindersList, remindersCreate],
    });
    openHarnesses.push(harnessA);

    const deferredA: SubagentDeferRequest[] = [];
    const parentA = harnessA.createSession({
      name: 'assistant',
      canSpawn: true,
      subagentApproval: 'defer',
      onSubagentDefer: (req) => {
        deferredA.push(req);
        return { allow: false, tell: 'should never be reached' };
      },
    });

    const autoA: Array<Promise<unknown>> = [];
    parentA.onAutoTurn((turn) => {
      autoA.push(turn({ onEvent: () => {} }));
    });

    await parentA.send('Run read-only research', { onEvent: () => {} });
    await parentA.idle();
    await Promise.all(autoA);

    expect(routerA.childOffered[0]).toContain('reminders_list');
    expect(routerA.childOffered[0]).not.toContain('reminders_create');
    expect(
      routerA.childCalls[1]?.find((m) => m.role === 'tool' && m.toolCallId === 'ro-w1')?.content
    ).toContain('unknown tool "reminders_create"');
    expect(writeLog).toEqual([]);
    expect(readLog).toEqual(['listed']);
    expect(deferredA).toHaveLength(0);

    // Case B: Parent profile itself is readOnly: true with subagentApproval: 'defer'.
    const routerB = new ParentChildRouterProvider(
      [
        call('spawn_subagent', { name: 'ro-from-ro-parent', task: 'Check reminders' }),
        say('Started child.'),
        say('Done.'),
      ],
      [call('reminders_create', { title: 'Blocked' }, 'rob-w1'), say('No write tool.')]
    );

    const harnessB = await createHarness(offlineSettings(), {
      checkpointStore: null,
      routes: [{ client: routerB, model: 'scripted' }],
      screener: null,
      baseTools: [remindersList, remindersCreate],
    });
    openHarnesses.push(harnessB);

    const deferredB: SubagentDeferRequest[] = [];
    const parentB = harnessB.createSession({
      name: 'ro-assistant',
      readOnly: true,
      canSpawn: true,
      subagentApproval: 'defer',
      onSubagentDefer: (req) => {
        deferredB.push(req);
        return { allow: false, tell: 'should never be reached' };
      },
    });

    const autoB: Array<Promise<unknown>> = [];
    parentB.onAutoTurn((turn) => {
      autoB.push(turn({ onEvent: () => {} }));
    });

    await parentB.send('Check', { onEvent: () => {} });
    await parentB.idle();
    await Promise.all(autoB);

    expect(routerB.childOffered[0]).not.toContain('reminders_create');
    expect(writeLog).toEqual([]);
    expect(deferredB).toHaveLength(0);
  });

  test('default subagentApproval ("decline") declines child writes as unattended without invoking onSubagentDefer', async () => {
    const readLog: string[] = [];
    const writeLog: string[] = [];
    const { remindersList, remindersCreate } = makeRemindersTools(readLog, writeLog);

    const router = new ParentChildRouterProvider(
      [
        call('spawn_subagent', { name: 'declined-child', task: 'Try write' }),
        say('Started child.'),
        say('Child reported write was declined.'),
      ],
      [call('reminders_create', { title: 'Unattended' }, 'cw-unattended'), say('Could not write.')]
    );

    const harness = await createHarness(offlineSettings(), {
      checkpointStore: null,
      routes: [{ client: router, model: 'scripted' }],
      screener: null,
      baseTools: [remindersList, remindersCreate],
    });
    openHarnesses.push(harness);

    const deferredRequests: SubagentDeferRequest[] = [];
    const parent = harness.createSession({
      name: 'assistant',
      canSpawn: true,
      subagentApproval: 'decline',
      onSubagentDefer: (req) => {
        deferredRequests.push(req);
        return { allow: false, tell: 'should not be called when subagentApproval is decline' };
      },
    });

    const autoPromises: Array<Promise<unknown>> = [];
    parent.onAutoTurn((turn) => {
      autoPromises.push(turn({ onEvent: () => {} }));
    });

    await parent.send('Try write in child', { onEvent: () => {} });
    await parent.idle();
    await Promise.all(autoPromises);

    expect(writeLog).toEqual([]);
    expect(deferredRequests).toHaveLength(0);
    expect(
      router.childCalls[1]?.find((m) => m.role === 'tool' && m.toolCallId === 'cw-unattended')
        ?.content
    ).toContain('unattended');
  });
});
