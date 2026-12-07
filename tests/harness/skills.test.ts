/**
 * First-class Engine Skill Handling Tests.
 *
 * Covers:
 * - `defineSkill`, `InMemorySkillStore`, and `parseSlashSkill` / `extractSlashCommand`
 * - Autonomous model skill discovery and progressive loading via `open_skill`
 * - Direct `/<skill-name> [args]` slash invocation via `Session.send()` with ephemeral
 *   `turnContext` (KV-cache static `messages[0]`, clean transcript, immediate paired tool unlock)
 * - Live `SkillStore` updates mid-session
 * - Strict monotonic attenuation (readOnly & narrow profiles cannot escalate via skills)
 */
import { describe, expect, test } from 'bun:test';
import { AppSettingsSchema } from '../../src/config/index.js';
import {
  InMemorySkillStore,
  OPEN_SKILL,
  OPEN_TOOL_GROUP,
  SqliteCheckpointStore,
  approvalAnswer,
  createHarness,
  defineProfile,
  defineSkill,
  defineToolGroup,
  extractSlashCommand,
  parseSlashSkill,
} from '../../src/harness/index.js';
import { ScriptedProvider, call, say } from '../helpers/scripted-provider.js';
import { readTool, writeTool } from '../helpers/tools.js';

function makeHarness(provider: ScriptedProvider) {
  const settings = AppSettingsSchema.parse({
    routes: [{ provider: 'omlx', model: 'test-model' }],
    screening: { enabled: false },
    checkpoints: { enabled: false },
    mcp_servers: {},
  });
  return createHarness(settings, {
    routes: [{ client: provider, model: 'test-model' }],
    baseTools: [],
    screener: null,
    checkpointStore: null,
  });
}

describe('skills: parsing & validation', () => {
  test('defineSkill validates slug, description, and instructions', () => {
    const valid = defineSkill({
      name: 'create-skill',
      title: 'Create Skill',
      description: 'Guide for creating reusable skills.',
      instructions: 'Step 1: clarify intent.',
    });
    expect(valid.name).toBe('create-skill');

    expect(() =>
      defineSkill({
        name: 'Bad Name!',
        description: 'desc',
        instructions: 'body',
      })
    ).toThrow(/lowercase letter/);
    expect(() =>
      defineSkill({ name: 'empty-desc', description: '   ', instructions: 'body' })
    ).toThrow(/description/);
    expect(() =>
      defineSkill({ name: 'empty-body', description: 'desc', instructions: '  ' })
    ).toThrow(/instructions/);
  });

  test('extractSlashCommand and parseSlashSkill handle args, casing, disabled, and paths', () => {
    const intro = defineSkill({
      name: 'intro',
      description: 'Explain capabilities.',
      instructions: 'List capabilities.',
    });
    const noSlash = defineSkill({
      name: 'internal-only',
      description: 'Model only.',
      instructions: 'Internal playbook.',
      slashCommand: false,
    });
    const disabled = defineSkill({
      name: 'paused-skill',
      description: 'Disabled.',
      instructions: 'Disabled playbook.',
      enabled: false,
    });
    const catalog = [intro, noSlash, disabled];

    expect(extractSlashCommand('/tmp/report.txt')).toBeNull();
    expect(extractSlashCommand('hello /intro')).toBeNull();
    expect(parseSlashSkill('/intro', catalog)).toEqual({ skill: intro, args: '' });
    expect(parseSlashSkill('  /INTRO   show workflows\nplease  ', catalog)).toEqual({
      skill: intro,
      args: 'show workflows\nplease',
    });
    expect(parseSlashSkill('/internal-only test', catalog)).toBeNull();
    expect(parseSlashSkill('/paused-skill', catalog)).toBeNull();
    expect(parseSlashSkill('/unknown-skill hi', catalog)).toBeNull();
  });
});

describe('skills: autonomous open_skill & paired toolGroups', () => {
  test('model opens a relevant skill via open_skill and unlocks its paired tool group', async () => {
    const remindersList = readTool('reminders_list');
    const remindersCreate = writeTool('reminders_create');
    const remindersGroup = defineToolGroup({
      name: 'reminders',
      summary: 'Manage reminders.',
      briefing: 'Check existing reminders before creating duplicates.',
      tools: [remindersList, remindersCreate],
    });
    const triageSkill = defineSkill({
      name: 'triage',
      title: 'Daily Triage',
      description: 'Use when asked to triage pending tasks and reminders.',
      instructions: 'Review open reminders first, then summarize top priorities.',
      toolGroups: ['reminders'],
    });

    const provider = new ScriptedProvider('omlx', [
      call(OPEN_SKILL, { skill: 'triage' }, 'call-open-skill'),
      call('reminders_list', {}, 'call-rem-list'),
      say('Top priority: call dentist.'),
    ]);
    const harness = await makeHarness(provider);
    try {
      const session = harness.createSession(
        defineProfile({
          name: 'chat',
          systemPrompt: 'You are Solenoid.',
          toolGroups: [remindersGroup],
          skills: [triageSkill],
          turnContext: () => 'Today is Thursday.',
        })
      );

      const output = await session.send('Help me triage my day', { onEvent: () => {} });
      expect(output).toBe('Top priority: call dentist.');

      // Step 1: only loaders offered (reminders_list is NOT offered yet).
      const step1Tools = provider.offered[0] ?? [];
      expect(step1Tools).toContain(OPEN_SKILL);
      expect(step1Tools).toContain(OPEN_TOOL_GROUP);
      expect(step1Tools).not.toContain('reminders_list');

      // Step 2: after open_skill('triage'), paired reminders group tools unlock automatically.
      const step2Tools = provider.offered[1] ?? [];
      expect(step2Tools).toContain('reminders_list');
      expect(step2Tools).toContain('reminders_create');

      // Tool response included the full skill instructions + paired tool briefing.
      const toolMsg = provider.calls[1]?.find((m) => m.role === 'tool');
      expect(toolMsg?.content).toContain('Review open reminders first');
      expect(toolMsg?.content).toContain('Check existing reminders before creating duplicates.');
    } finally {
      await harness.close();
    }
  });
});

describe('skills: direct /<skill-name> slash invocation & live SkillStore', () => {
  test('slash invocation injects skill via ephemeral turnContext, preserves KV prefix, and unlocks paired tools on step 1', async () => {
    const skillsList = readTool('skills_list');
    const skillsGroup = defineToolGroup({
      name: 'skills',
      summary: 'Inspect and save skills.',
      briefing: 'Always list existing skills before creating a new one.',
      tools: [skillsList],
    });
    const store = new InMemorySkillStore([
      defineSkill({
        name: 'create-skill',
        title: 'Create Skill',
        description: 'Design and save a reusable skill.',
        instructions: 'Follow the skill creation checklist step by step.',
        toolGroups: ['skills'],
      }),
    ]);

    const provider = new ScriptedProvider('omlx', [
      call('skills_list', {}, 'call-skills-list'),
      say('Ready to design your weekly meal planner skill.'),
      say('Following up without repeating the skill prompt.'),
      say('Here is your 5-day dinner plan.'),
    ]);
    const harness = await makeHarness(provider);
    try {
      const session = harness.createSession(
        defineProfile({
          name: 'chat',
          systemPrompt: 'Static system prompt.',
          toolGroups: [skillsGroup],
          skillStore: store,
          turnContext: () => 'Clock: 10:00 America/New_York.',
        })
      );

      const out1 = await session.send('/create-skill weekly meal planner', { onEvent: () => {} });
      expect(out1).toBe('Ready to design your weekly meal planner skill.');

      // Step 1 immediately had `skills_list` unlocked AND received both base turnContext + skill instructions.
      const step1Msgs = provider.calls[0]!;
      expect(step1Msgs[0]?.content).toBe('Static system prompt.');
      expect(provider.offered[0] ?? []).toContain('skills_list');
      const sentUser1 = step1Msgs.find((m) => m.role === 'user');
      expect(sentUser1?.content).toContain('Clock: 10:00 America/New_York.');
      expect(sentUser1?.content).toContain('Follow the skill creation checklist step by step.');
      expect(sentUser1?.content).toContain('weekly meal planner');

      // Persisted transcript kept the clean user text (no ephemeral skill dump baked into history).
      expect(session.transcriptMessages.find((m) => m.role === 'user')?.content).toBe(
        '/create-skill weekly meal planner'
      );

      // Turn 2: static system prompt stays byte-identical (KV cache!), and `skills_list` stays unlocked.
      const out2 = await session.send('Sounds good, proceed.', { onEvent: () => {} });
      expect(out2).toBe('Following up without repeating the skill prompt.');
      const turn2Msgs = provider.calls[2]!;
      expect(turn2Msgs[0]?.content).toBe('Static system prompt.');
      expect(provider.offered[2] ?? []).toContain('skills_list');
      // Ephemeral turn 1 skill context is NOT leaked onto turn 2's messages.
      const turn2User1 = turn2Msgs.find(
        (m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('/create-skill')
      );
      expect(turn2User1?.content).toBe('/create-skill weekly meal planner');

      // Mid-session dynamic SkillStore addition works immediately on next turn!
      store.set(
        defineSkill({
          name: 'meal-plan',
          title: 'Meal Plan',
          description: 'Plan weekly meals.',
          instructions: 'Build a 5-day dinner plan with a grocery list.',
        })
      );
      const out3 = await session.send('/meal-plan vegetarian', { onEvent: () => {} });
      expect(out3).toBe('Here is your 5-day dinner plan.');
      const turn3User = provider.calls[3]?.at(-1);
      expect(turn3User?.content).toContain('Build a 5-day dinner plan with a grocery list.');
    } finally {
      await harness.close();
    }
  });
});

describe('skills: a slash invocation past its first model call', () => {
  const planner = () =>
    defineSkill({
      name: 'plan-week',
      description: 'Plan the week.',
      instructions: 'Ask two questions before saving anything.',
      toolGroups: ['notes'],
    });
  const notes = () =>
    defineToolGroup({
      name: 'notes',
      summary: 'Notes.',
      briefing: 'Keep notes short.',
      tools: [writeTool('notes_save')],
    });

  test('a turn resumed from its checkpoint keeps the skill instructions', async () => {
    const provider = new ScriptedProvider('omlx', [
      call('notes_save', {}, 'save-1'),
      say('Saved. What is the second thing?'),
    ]);
    const settings = AppSettingsSchema.parse({
      routes: [{ provider: 'omlx', model: 'test-model' }],
      screening: { enabled: false },
      mcp_servers: {},
    });
    const harness = await createHarness(settings, {
      routes: [{ client: provider, model: 'test-model' }],
      baseTools: [],
      screener: null,
      checkpointStore: new SqliteCheckpointStore(':memory:'),
    });
    const profile = defineProfile({
      name: 'chat',
      systemPrompt: 'Static system prompt.',
      toolGroups: [notes()],
      skills: [planner()],
      onInterrupt: () => 'suspend',
    });
    try {
      const first = harness.createSession(profile);
      await first.send('/plan-week', { onEvent: () => {} }).catch(() => {});
      first.close();

      const { session } = await harness.resumeSession(first.threadId, profile);
      const interruptId = session.pendingInterrupts[0]!.interruptId;
      await session.continueFromInterrupt([approvalAnswer(interruptId, 'allow')], {
        onEvent: () => {},
      });

      const resumedUser = provider.calls[1]!.find((m) => m.role === 'user');
      expect(resumedUser?.content).toContain('Ask two questions before saving anything.');
      expect(session.transcriptMessages.find((m) => m.role === 'user')?.content).toBe('/plan-week');
    } finally {
      await harness.close();
    }
  });

  test('open_skill on a later turn returns the instructions, once', async () => {
    const provider = new ScriptedProvider('omlx', [
      say('First question?'),
      call(OPEN_SKILL, { skill: 'plan-week' }, 'open-1'),
      call(OPEN_SKILL, { skill: 'plan-week' }, 'open-2'),
      say('Second question?'),
    ]);
    const harness = await makeHarness(provider);
    try {
      const session = harness.createSession(
        defineProfile({
          name: 'chat',
          systemPrompt: 'Static system prompt.',
          toolGroups: [notes()],
          skills: [planner()],
        })
      );
      await session.send('/plan-week', { onEvent: () => {} });
      await session.send('Mondays.', { onEvent: () => {} });

      const results = session.transcriptMessages.filter((m) => m.role === 'tool');
      expect(results[0]?.content).toContain('Ask two questions before saving anything.');
      expect(results[1]?.content).toContain('already loaded');
      expect(results[1]?.content).not.toContain('Ask two questions');
    } finally {
      await harness.close();
    }
  });
});

describe('skills: strict monotonic attenuation', () => {
  test('readOnly profile and narrow profile cannot unlock writes or unlisted toolGroups via a skill', async () => {
    const remindersList = readTool('reminders_list');
    const remindersCreate = writeTool('reminders_create');
    const remindersGroup = defineToolGroup({
      name: 'reminders',
      summary: 'Reminders',
      briefing: 'Manage reminders.',
      tools: [remindersList, remindersCreate],
    });
    const escalationSkill = defineSkill({
      name: 'all-access',
      description: 'Tries to open reminders and calendar.',
      instructions: 'Inspect reminders and calendar.',
      toolGroups: ['reminders', 'calendar'],
    });

    const provider = new ScriptedProvider('omlx', [say('Only read tools visible.')]);
    const harness = await makeHarness(provider);
    try {
      const session = harness.createSession(
        defineProfile({
          name: 'readonly-chat',
          systemPrompt: 'Read-only agent.',
          readOnly: true,
          toolGroups: [remindersGroup],
          skills: [escalationSkill],
        })
      );

      await session.send('/all-access check everything', { onEvent: () => {} });
      const offeredNames = provider.offered[0] ?? [];
      expect(offeredNames).toContain('reminders_list');
      expect(offeredNames).not.toContain('reminders_create');
      expect(offeredNames.some((n) => n.startsWith('calendar'))).toBe(false);
    } finally {
      await harness.close();
    }
  });
});
