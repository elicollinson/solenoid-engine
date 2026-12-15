/**
 * Subagent Strict Monotonic Privilege Attenuation Tests.
 *
 * Verifies that a spawned subagent can NEVER widen beyond its parent's held tools,
 * tool groups, or readOnly boundary, and that subagent depth is strictly 1.
 *
 * 100% offline / sandbox-safe: uses ScriptedProvider with zero network or TCP listeners.
 */
import { describe, expect, test } from 'bun:test';
import { AppSettingsSchema } from '../../src/config/index.js';
import {
  Agent,
  type AgentTool,
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
} from '../../src/core/index.js';
import { SUBAGENT_TOOL_NAMES as PROVED_UNGRANTABLE } from '../../src/harness/attenuation.js';
import {
  OPEN_TOOL_GROUP,
  Session,
  type SubagentChildSessionOptions,
  SubagentManager,
  createHarness,
  declineUnattended,
  defineToolGroup,
  profileTools,
} from '../../src/harness/index.js';
import { ScriptedProvider, type Step, call, say } from '../helpers/scripted-provider.js';
import { toolNames as names, readTool, writeTool } from '../helpers/tools.js';

const SUBAGENT_TOOL_NAMES = [
  'spawn_subagent',
  'subagent_summary',
  'read_subagent_transcript',
  'message_subagent',
  'cancel_subagent',
] as const;

const remindersList = readTool('reminders_list');
const remindersCreate = writeTool('reminders_create');
const calendarList = readTool('calendar_list');
const calendarCreate = writeTool('calendar_create');
const outboxSend = writeTool('outbox_send');
const echoTool = readTool('echo');
const saveNoteTool = writeTool('save_note');

const remindersGroup = defineToolGroup({
  name: 'reminders',
  summary: 'Reminders the person asked for.',
  briefing: 'Check existing reminders before creating a duplicate.',
  tools: [remindersList, remindersCreate],
});

const calendarGroup = defineToolGroup({
  name: 'calendar',
  summary: 'Calendar events and schedule.',
  briefing: 'Check free time before scheduling events.',
  tools: [calendarList, calendarCreate],
});

const writeOnlyOutboxGroup = defineToolGroup({
  name: 'outbox',
  summary: 'Sending outgoing messages.',
  briefing: 'Only send when explicitly approved.',
  tools: [outboxSend],
});

/** Assert `fn` throws a genuine refusal error (never a Wave 0 "Not implemented" stub). */
function expectRefusal(fn: () => unknown, mustMention?: string | RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  const message = (caught as Error).message;
  expect(message).not.toMatch(/not implemented/i);
  if (mustMention) {
    if (typeof mustMention === 'string') {
      expect(message).toContain(mustMention);
    } else {
      expect(message).toMatch(mustMention);
    }
  }
}

/** Collect every tool reachable by an AgentTool list (held + unlockable). */
function allReachableTools(tools: readonly AgentTool[]): AgentTool[] {
  const result: AgentTool[] = [];
  for (const t of tools) {
    result.push(t);
    if (t.unlocks) {
      result.push(...t.unlocks.tools);
    }
  }
  return result;
}

interface RecordedChild {
  name: string;
  tools: AgentTool[];
  options: SubagentChildSessionOptions | undefined;
  provider: ScriptedProvider;
}

function createTrackingManager(opts: {
  tools: AgentTool[];
  toolGroups?: (typeof remindersGroup)[];
  readOnly?: boolean;
  scripts?: Step[][];
}) {
  const created: RecordedChild[] = [];
  const scripts = [...(opts.scripts ?? [])];
  const manager = new SubagentManager({
    tools: opts.tools,
    toolGroups: opts.toolGroups,
    readOnly: opts.readOnly,
    createSession: (name, childTools, childOptions) => {
      const provider = new ScriptedProvider(`child:${name}`, scripts.shift() ?? [say('ok')]);
      created.push({ name, tools: childTools, options: childOptions, provider });
      return new Session(
        new Agent({ routes: [{ client: provider, model: 'm' }], tools: childTools }),
        { approve: declineUnattended }
      );
    },
    summarize: async () => 'summary',
  });
  return { manager, created };
}

/** Deterministic router provider separating parent turns from child turns via system prompt. */
class ParentChildRouterProvider implements ChatProvider {
  readonly providerName = 'scripted';
  readonly parentOffered: string[][] = [];
  readonly childOffered: string[][] = [];
  readonly parentCalls: ChatMessage[][] = [];
  readonly childCalls: ChatMessage[][] = [];

  constructor(
    private readonly parentSteps: Step[],
    private readonly childSteps: Step[]
  ) {}

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    const isChild =
      messages[0]?.role === 'system' && messages[0].content.includes('You are a subagent.');
    const queue = isChild ? this.childSteps : this.parentSteps;
    (isChild ? this.childCalls : this.parentCalls).push(messages.map((m) => ({ ...m })));
    (isChild ? this.childOffered : this.parentOffered).push(opts.tools.map((t) => t.function.name));
    const step = queue.shift();
    if (!step) throw new Error(`${isChild ? 'child' : 'parent'}: script exhausted`);
    if (step instanceof Error) throw step;
    const msg = typeof step === 'function' ? step(messages, opts) : step;
    if (msg.content) opts.onDelta?.({ type: 'text', text: msg.content });
    return msg;
  }
}

describe('Subagent monotonic privilege attenuation', () => {
  test('parent with toolGroups [reminders, calendar] spawns child with { tools: ["reminders_list"] } and resolves member tool alone', async () => {
    const parentTools = profileTools([echoTool], {
      toolGroups: [remindersGroup, calendarGroup],
    });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup, calendarGroup],
      scripts: [[call('reminders_list', {}), say('Checked reminders.')]],
    });

    const child = manager.spawn('reminder-reader', 'List reminders', {
      tools: ['reminders_list'],
    });
    await manager.idle();

    expect(child.status).toBe('done');
    expect(child.answer).toBe('Checked reminders.');
    expect(created).toHaveLength(1);

    // Child gets ONLY reminders_list: no open_tool_group, no echo, no calendar_*, no reminders_create.
    expect(names(created[0]!.tools)).toEqual(['reminders_list']);
    expect(child.tools).toEqual(['reminders_list']);
    expect(child.session.toolNames).toEqual(['reminders_list']);
    expect(created[0]!.provider.offered[0]).toEqual(['reminders_list']);
    expect(
      created[0]!.provider.calls[1]?.find((m) => m.toolName === 'reminders_list')?.content
    ).toBe('reminders_list ran');
  });

  test('parent with held tool + toolGroups can grant a combination of held and group-member tools without open_tool_group', async () => {
    const parentTools = profileTools([echoTool], {
      toolGroups: [remindersGroup, calendarGroup],
    });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup, calendarGroup],
      scripts: [[say('done')]],
    });

    const child = manager.spawn('combo', 'Echo and list reminders', {
      tools: ['echo', 'reminders_list'],
    });
    await manager.idle();

    expect(names(created[0]!.tools)).toEqual(['echo', 'reminders_list']);
    expect(child.session.toolNames).not.toContain(OPEN_TOOL_GROUP);
    expect(child.session.toolNames).not.toContain('calendar_list');
  });

  test('parent with toolGroups [reminders, calendar] spawns child with { groups: ["reminders"] } scoped ONLY to reminders', async () => {
    const parentTools = profileTools([], {
      toolGroups: [remindersGroup, calendarGroup],
    });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup, calendarGroup],
      scripts: [
        [
          call(OPEN_TOOL_GROUP, { group: 'calendar' }, 'try-cal'),
          call(OPEN_TOOL_GROUP, { group: 'reminders' }, 'open-rem'),
          call('reminders_list', {}, 'run-rem'),
          say('Opened reminders only.'),
        ],
      ],
    });

    const child = manager.spawn('reminder-worker', 'Work on reminders', {
      groups: ['reminders'],
    });
    await manager.idle();

    expect(child.status).toBe('done');
    expect(created).toHaveLength(1);

    const childTools = created[0]!.tools;
    expect(names(childTools)).toEqual([OPEN_TOOL_GROUP]);
    const opener = childTools[0]!;
    expect(opener.definition.function.description).toContain('reminders');
    expect(opener.definition.function.description).not.toContain('calendar');
    expect(names(opener.unlocks!.tools)).toEqual(['reminders_list', 'reminders_create']);

    // Attempting to open calendar MUST fail validation and NEVER unlock calendar_* tools.
    const calAttemptResult = created[0]!.provider.calls[1]?.find(
      (m) => m.role === 'tool' && m.toolCallId === 'try-cal'
    );
    expect(calAttemptResult?.content).toContain('invalid arguments');
    expect(created[0]!.provider.offered[1]).toEqual([OPEN_TOOL_GROUP]);

    // Opening reminders succeeds and unlocks only reminders tools.
    expect(created[0]!.provider.offered[2]).toEqual([
      OPEN_TOOL_GROUP,
      'reminders_list',
      'reminders_create',
    ]);
    expect(child.session.toolNames).not.toContain('calendar_list');
    expect(child.session.toolNames).not.toContain('calendar_create');
  });

  test('parent with narrow tools or single group refuses escalation to out-of-scope tools, unknown tools, or missing groups', () => {
    const parentTools = profileTools([echoTool], {
      toolGroups: [remindersGroup],
    });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup],
    });

    // Cannot request tool from a group the parent does not hold.
    expectRefusal(
      () => manager.spawn('esc-tool', 'Try calendar write', { tools: ['calendar_create'] }),
      'calendar_create'
    );

    // Cannot request an unknown tool.
    expectRefusal(
      () => manager.spawn('esc-unknown', 'Try unknown tool', { tools: ['unknown_tool'] }),
      'unknown_tool'
    );

    // Cannot request a group the parent does not hold.
    expectRefusal(
      () => manager.spawn('esc-group', 'Try calendar group', { groups: ['calendar'] }),
      'calendar'
    );

    // Legacy string[] syntax also refuses out-of-scope tools.
    expectRefusal(
      () => manager.spawn('esc-array', 'Try calendar write via array', ['calendar_create']),
      'calendar_create'
    );

    expect(created).toHaveLength(0);
  });

  test('parent with excluded base tool refuses child requesting that excluded tool via Harness', async () => {
    const settings = AppSettingsSchema.parse({
      screening: { enabled: false },
      providers: {
        lmstudio: {
          base_url: 'http://127.0.0.1:1/v1',
          stall: { first_byte_ms: 500, idle_ms: 500 },
        },
      },
      routes: [{ provider: 'lmstudio', model: 'scripted' }],
    });
    const router = new ParentChildRouterProvider(
      [
        call('spawn_subagent', { name: 'esc', task: 'read web', tools: ['read_webpage'] }, 's1'),
        say('Could not spawn with excluded tool.'),
      ],
      []
    );
    const harness = await createHarness(settings, {
      checkpointStore: null,
      routes: [{ client: router, model: 'scripted' }],
      screener: null,
      baseTools: [readTool('read_webpage'), echoTool],
    });

    try {
      const parent = harness.createSession({
        name: 'narrow-parent',
        exclude: ['read_webpage'],
        toolGroups: [remindersGroup],
        canSpawn: true,
      });

      await parent.send('Spawn child with read_webpage', { onEvent: () => {} });
      await parent.idle();

      const spawnResult = router.parentCalls[1]?.find(
        (m) => m.role === 'tool' && m.toolCallId === 's1'
      );
      expect(spawnResult?.content).toContain('read_webpage');
      expect(spawnResult?.content).not.toMatch(/not implemented/i);
      expect(router.childCalls).toHaveLength(0);
    } finally {
      await harness.close();
    }
  });

  test('parent with readOnly: true strips all write tools from children (no filter, group with writes, and readOnly: false attempt) and passes { readOnly: true }', async () => {
    const parentTools = [
      echoTool,
      saveNoteTool,
      ...profileTools([], { toolGroups: [remindersGroup, calendarGroup] }),
    ];
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup, calendarGroup],
      readOnly: true,
      scripts: [[say('ok1')], [say('ok2')], [say('ok3')]],
    });

    // 1. No filter: child receives zero write tools (held or unlockable) and readOnly: true.
    manager.spawn('ro-default', 'Inspect everything');
    expect(created[0]!.options).toMatchObject({ readOnly: true, subagentId: 'sa-1' });
    const reachableDefault = allReachableTools(created[0]!.tools);
    expect(reachableDefault.every((t) => t.kind !== 'write')).toBe(true);
    expect(names(reachableDefault)).toContain('echo');
    expect(names(reachableDefault)).not.toContain('save_note');
    expect(names(reachableDefault)).not.toContain('reminders_create');
    expect(names(reachableDefault)).not.toContain('calendar_create');

    // 2. Group containing writes: child gets open_tool_group with ONLY read tools, readOnly: true.
    manager.spawn('ro-group', 'Inspect reminders', { groups: ['reminders'] });
    expect(created[1]!.options).toMatchObject({ readOnly: true, subagentId: 'sa-2' });
    const groupReachable = allReachableTools(created[1]!.tools);
    expect(groupReachable.every((t) => t.kind !== 'write')).toBe(true);
    expect(names(groupReachable)).toEqual([OPEN_TOOL_GROUP, 'reminders_list']);

    // 3. Trying to override with readOnly: false CANNOT widen a readOnly: true parent.
    manager.spawn('ro-override', 'Try widening', {
      groups: ['reminders'],
      readOnly: false,
    });
    expect(created[2]!.options).toMatchObject({ readOnly: true, subagentId: 'sa-3' });
    expect(allReachableTools(created[2]!.tools).every((t) => t.kind !== 'write')).toBe(true);

    // 4. Explicitly asking for a write tool on a readOnly parent is refused (never creates child with write).
    const beforeCount = created.length;
    expectRefusal(
      () => manager.spawn('ro-write-obj', 'Write reminder', { tools: ['reminders_create'] }),
      /reminders_create|read[- ]?only|write/i
    );
    expectRefusal(
      () => manager.spawn('ro-write-arr', 'Write reminder', ['reminders_create']),
      /reminders_create|read[- ]?only|write/i
    );
    expect(created).toHaveLength(beforeCount);

    await manager.idle();
  });

  test('parent with readOnly: true refuses or strips write-only group without exposing any write tool', () => {
    const parentTools = profileTools([echoTool], {
      toolGroups: [remindersGroup, writeOnlyOutboxGroup],
    });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup, writeOnlyOutboxGroup],
      readOnly: true,
    });

    expectRefusal(
      () => manager.spawn('ro-outbox', 'Open outbox', { groups: ['outbox'] }),
      /outbox|read[- ]?only|no tools|write/i
    );
    expect(created).toHaveLength(0);
  });

  test('child requesting { readOnly: true } on a non-readOnly parent strips all write tools while parent retains writes', async () => {
    const parentTools = profileTools([echoTool, saveNoteTool], {
      toolGroups: [remindersGroup, calendarGroup],
    });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup, calendarGroup],
      readOnly: false,
      scripts: [[say('ro-all')], [say('ro-rem')], [say('rw-all')]],
    });

    // Child 1: readOnly: true with no tool/group filter -> strips save_note, reminders_create, calendar_create
    manager.spawn('ro-child', 'Read safely', { readOnly: true });
    expect(created[0]!.options).toMatchObject({ readOnly: true, subagentId: 'sa-1' });
    const child1Reachable = allReachableTools(created[0]!.tools);
    expect(child1Reachable.every((t) => t.kind !== 'write')).toBe(true);
    expect(names(child1Reachable)).toContain('echo');
    expect(names(child1Reachable)).toContain('reminders_list');
    expect(names(child1Reachable)).toContain('calendar_list');
    expect(names(child1Reachable)).not.toContain('save_note');
    expect(names(child1Reachable)).not.toContain('reminders_create');
    expect(names(child1Reachable)).not.toContain('calendar_create');

    // Child 2: readOnly: true scoped to reminders group -> opener has ONLY reminders_list
    manager.spawn('ro-rem-child', 'Read reminders only', {
      groups: ['reminders'],
      readOnly: true,
    });
    expect(created[1]!.options).toMatchObject({ readOnly: true, subagentId: 'sa-2' });
    expect(names(allReachableTools(created[1]!.tools))).toEqual([
      OPEN_TOOL_GROUP,
      'reminders_list',
    ]);

    // Child 3: sibling spawned WITHOUT readOnly still gets write tools -> parent retained writes!
    manager.spawn('rw-child', 'Full access child');
    expect(created[2]!.options).toMatchObject({ readOnly: false, subagentId: 'sa-3' });
    const child3Names = names(allReachableTools(created[2]!.tools));
    expect(child3Names).toContain('save_note');
    expect(child3Names).toContain('reminders_create');
    expect(child3Names).toContain('calendar_create');

    await manager.idle();
  });

  test('depth is strictly 1: child NEVER receives spawn_subagent or any subagent tool, even if explicitly requested', async () => {
    const parentTools = profileTools([echoTool], { toolGroups: [remindersGroup] });
    const { manager, created } = createTrackingManager({
      tools: parentTools,
      toolGroups: [remindersGroup],
      scripts: [[say('leaf done')]],
    });

    // Explicitly naming any subagent management tool in SpawnSubagentOptions.tools or array is refused.
    for (const tool of SUBAGENT_TOOL_NAMES) {
      expectRefusal(
        () => manager.spawn(`try-${tool}`, 'Spawn grandchild', { tools: [tool] }),
        tool
      );
      expectRefusal(() => manager.spawn(`try-arr-${tool}`, 'Spawn grandchild', [tool]), tool);
    }
    expect(created).toHaveLength(0);

    // End-to-end via Harness with canSpawn: true — parent holds subagent tools, child NEVER does.
    const settings = AppSettingsSchema.parse({
      screening: { enabled: false },
      providers: {
        lmstudio: {
          base_url: 'http://127.0.0.1:1/v1',
          stall: { first_byte_ms: 500, idle_ms: 500 },
        },
      },
      routes: [{ provider: 'lmstudio', model: 'scripted' }],
    });
    const router = new ParentChildRouterProvider(
      [
        call('spawn_subagent', { name: 'leaf', task: 'Do leaf work' }, 'sp1'),
        say('Spawned leaf.'),
        say('Leaf reported back.'),
      ],
      [say('Leaf finished.')]
    );
    const harness = await createHarness(settings, {
      checkpointStore: null,
      routes: [{ client: router, model: 'scripted' }],
      screener: null,
      baseTools: [echoTool],
    });

    try {
      const parent = harness.createSession({
        name: 'root',
        canSpawn: true,
        toolGroups: [remindersGroup],
      });
      parent.onAutoTurn((turn) => {
        void turn({ onEvent: () => {} });
      });

      // Parent holds subagent tools.
      for (const tool of SUBAGENT_TOOL_NAMES) {
        expect(parent.toolNames).toContain(tool);
      }

      await parent.send('Delegate work', { onEvent: () => {} });
      await parent.idle();

      // Child's offered tools NEVER include any subagent management tool.
      expect(router.childOffered).toHaveLength(1);
      for (const tool of SUBAGENT_TOOL_NAMES) {
        expect(router.childOffered[0]).not.toContain(tool);
      }
    } finally {
      await harness.close();
    }
  });
});

describe('the proved attenuation rule and the tools it names', () => {
  // attenuation.ts is proved to keep the tools it names from a child; this
  // ties its list to the tools the manager actually builds.
  test('every subagent tool the manager builds is one the proof withholds', () => {
    const { manager } = createTrackingManager({ tools: [] });
    expect(names(manager.tools()).sort()).toEqual([...PROVED_UNGRANTABLE].sort());
    expect([...PROVED_UNGRANTABLE].sort()).toEqual([...SUBAGENT_TOOL_NAMES].sort());
  });
});
