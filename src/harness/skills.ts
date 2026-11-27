/**
 * Skills
 *
 * Reusable playbooks an agent loads on demand — either autonomously by calling
 * `open_skill` when a user's request matches a skill's description, or directly
 * via `/<skill-name> [args]` slash invocation in chat.
 *
 * Mirrors `./toolGroups.ts` deliberately:
 * - Only each enabled skill's one-line `name: description` sits in the starting
 *   tool description, keeping the static system prompt / KV-cache prefix small.
 * - Full instructions load only when opened or slash-invoked.
 * - A skill may name `toolGroups` it pairs with; those unlock automatically on
 *   open or slash invocation, strictly attenuated to groups already present on
 *   the session profile (never escalating past `readOnly` or `exclude`).
 * - Storage is decoupled via `SkillStore` so host apps can back skills with
 *   SQLite, files, or in-memory fixtures while sharing the exact engine runtime.
 */
import { authoredText } from '@elicollinson/solenoid-security';
import { z } from 'zod';
import {
  type AgentTool,
  type ChatMessage,
  type Unlocks,
  defineTool,
  toolName,
} from '../core/index.js';
import type { ToolGroup } from './toolGroups.js';

export const OPEN_SKILL = 'open_skill';

/** Lowercase slug valid for both `open_skill` arguments and `/<name>` slash invocations. */
export const SKILL_NAME_RE = /^[a-z][a-z0-9_-]*$/;

export interface Skill {
  /** Lowercase slug, e.g. `intro` or `create-skill`. */
  name: string;
  /** Human-readable title shown in UI pickers (defaults to `name`). */
  title?: string;
  /**
   * One-line summary shown in `open_skill`'s catalog and the chat `/` picker.
   * Describe both what the skill does and when it should trigger.
   */
  description: string;
  /** Full instructions loaded on demand when the skill is opened or slash-invoked. */
  instructions: string;
  /**
   * Optional tool group names to unlock alongside this skill.
   * Monotonically attenuated: groups absent from the profile are ignored.
   */
  toolGroups?: readonly string[];
  /** Whether `/<name>` slash invocation is enabled for this skill (defaults to true). */
  slashCommand?: boolean;
  /** Whether this skill is currently enabled (defaults to true). */
  enabled?: boolean;
  /** Optional origin tag (`builtin`, `user`, etc.). */
  source?: string;
}

/** Storage-agnostic skill backing store (SQLite, filesystem, in-memory, etc.). */
export interface SkillStore {
  list(): readonly Skill[] | Promise<readonly Skill[]>;
  get(name: string): Skill | undefined | Promise<Skill | undefined>;
}

/** Parsed result of a leading `/<skill-name> [args]` slash command. */
export interface ParsedSlashSkill {
  skill: Skill;
  args: string;
}

/** Validate a skill definition and register trusted literal copy with `authoredText`. */
export function defineSkill(skill: Skill): Skill {
  if (!SKILL_NAME_RE.test(skill.name)) {
    throw new Error(
      `Skill "${skill.name}" must start with a lowercase letter and use only a-z, 0-9, _ or -`
    );
  }
  if (!skill.description.trim()) {
    throw new Error(`Skill "${skill.name}" must have a non-empty description`);
  }
  if (!skill.instructions.trim()) {
    throw new Error(`Skill "${skill.name}" must have non-empty instructions`);
  }
  authoredText.offer(`skill:${skill.name}:description`, skill.description);
  authoredText.offer(`skill:${skill.name}:instructions`, skill.instructions);
  return skill;
}

/** Simple in-memory `SkillStore` implementation for tests, static profiles, and CLI use. */
export class InMemorySkillStore implements SkillStore {
  private readonly byName = new Map<string, Skill>();

  constructor(skills: readonly Skill[] = []) {
    for (const skill of skills) {
      this.set(skill);
    }
  }

  set(skill: Skill): void {
    if (!SKILL_NAME_RE.test(skill.name)) {
      throw new Error(
        `Skill "${skill.name}" must start with a lowercase letter and use only a-z, 0-9, _ or -`
      );
    }
    this.byName.set(skill.name, skill);
  }

  delete(name: string): boolean {
    return this.byName.delete(name);
  }

  list(): readonly Skill[] {
    return [...this.byName.values()].filter((s) => s.enabled !== false);
  }

  get(name: string): Skill | undefined {
    const found = this.byName.get(name);
    return found && found.enabled !== false ? found : undefined;
  }
}

/** Extract the raw leading `/<slug>` token and trailing args, if any. */
export function extractSlashCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  if (!SKILL_NAME_RE.test(name)) return null;
  return { name, args: (match[2] ?? '').trim() };
}

/** Match a leading `/<slug>` command against an explicit list of skills. */
export function parseSlashSkill(text: string, skills: readonly Skill[]): ParsedSlashSkill | null {
  const parsed = extractSlashCommand(text);
  if (!parsed) return null;
  const skill = skills.find(
    (s) => s.name === parsed.name && s.enabled !== false && s.slashCommand !== false
  );
  if (!skill) return null;
  return { skill, args: parsed.args };
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value && typeof value === 'object' && 'then' in value);
}

/** Collect initial enabled skills synchronously from static skills and/or a sync SkillStore. */
export function collectInitialSkills(skills?: readonly Skill[], store?: SkillStore): Skill[] {
  const byName = new Map<string, Skill>();
  if (store) {
    const listed = store.list();
    if (!isPromiseLike(listed)) {
      for (const skill of listed) {
        if (skill.enabled !== false) byName.set(skill.name, skill);
      }
    }
  }
  for (const skill of skills ?? []) {
    if (skill.enabled !== false) byName.set(skill.name, skill);
  }
  return [...byName.values()];
}

/** Shared runtime skill cache bridging async `SkillStore` reads with sync `Unlocks.unlocked`. */
export class SkillCatalogRuntime {
  private readonly cache = new Map<string, Skill>();

  constructor(
    initialSkills: readonly Skill[],
    private readonly store?: SkillStore
  ) {
    for (const skill of initialSkills) {
      if (skill.enabled !== false) this.cache.set(skill.name, skill);
    }
  }

  /** Synchronously return all currently known enabled skills. */
  snapshot(): Skill[] {
    return [...this.cache.values()].filter((s) => s.enabled !== false);
  }

  /** Synchronously look up a cached (or sync-store) enabled skill. */
  getSync(name: string): Skill | undefined {
    if (this.store) {
      const live = this.store.get(name);
      if (!isPromiseLike(live)) {
        if (live && live.enabled !== false) {
          this.cache.set(live.name, live);
          return live;
        }
        // If store explicitly lacks or disabled it, drop stale cache unless statically added.
        if (live === undefined) this.cache.delete(name);
        return undefined;
      }
    }
    const cached = this.cache.get(name);
    return cached && cached.enabled !== false ? cached : undefined;
  }

  /** Resolve an enabled skill by name, querying the live `SkillStore` when present. */
  async get(name: string): Promise<Skill | undefined> {
    if (this.store) {
      const live = await this.store.get(name);
      if (live && live.enabled !== false) {
        this.cache.set(live.name, live);
        return live;
      }
      this.cache.delete(name);
      return undefined;
    }
    const cached = this.cache.get(name);
    return cached && cached.enabled !== false ? cached : undefined;
  }

  /** Resolve all currently enabled skills from the live `SkillStore` or cache. */
  async list(): Promise<readonly Skill[]> {
    if (this.store) {
      const listed = await this.store.list();
      const enabled = listed.filter((s) => s.enabled !== false);
      for (const skill of enabled) {
        this.cache.set(skill.name, skill);
      }
      return enabled;
    }
    return this.snapshot();
  }

  /** Parse and resolve a `/<name> [args]` slash command against live enabled skills. */
  async resolveSlash(text: string): Promise<ParsedSlashSkill | null> {
    const parsed = extractSlashCommand(text);
    if (!parsed) return null;
    const skill = await this.get(parsed.name);
    if (!skill || skill.enabled === false || skill.slashCommand === false) return null;
    return { skill, args: parsed.args };
  }
}

function groupBriefingText(group: ToolGroup, offered?: ReadonlyMap<string, AgentTool>): string {
  const added: AgentTool[] = [];
  const had: AgentTool[] = [];
  for (const tool of group.tools) {
    if (offered?.has(toolName(tool))) had.push(tool);
    else added.push(tool);
  }
  const parts = [`## Tool group: ${group.name}\n${group.briefing}`];
  if (added.length) {
    const lines = added.map(
      (tool) => `- ${toolName(tool)}: ${tool.definition.function.description.split('\n')[0]}`
    );
    parts.push(`Tools now available:\n${lines.join('\n')}`);
  }
  if (had.length) {
    parts.push(`Already available: ${had.map(toolName).join(', ')}.`);
  }
  return parts.join('\n\n');
}

/** Format a skill's instructions plus briefings for any allowed tool groups it unlocked. */
export function formatSkillBody(
  skill: Skill,
  allowedGroups: readonly ToolGroup[] = [],
  offered?: ReadonlyMap<string, AgentTool>
): string {
  const header = `# Skill: ${skill.title ?? skill.name} (${skill.name})`;
  const sections = [header, skill.instructions.trim()];
  if (allowedGroups.length) {
    sections.push(...allowedGroups.map((g) => groupBriefingText(g, offered)));
  }
  return sections.join('\n\n');
}

/**
 * Format ephemeral `turnContext` injected when the operator directly invokes
 * `/<skill-name> [args]` in chat, avoiding an extra model round-trip.
 */
export function formatSkillInvocationContext(
  skill: Skill,
  args: string,
  allowedGroups: readonly ToolGroup[] = []
): string {
  const intro = args
    ? `The user explicitly invoked the "${skill.name}" skill with request: ${args}`
    : `The user explicitly invoked the "${skill.name}" skill.`;
  return [
    `${intro} Follow these skill instructions directly for this turn.`,
    formatSkillBody(skill, allowedGroups),
  ].join('\n\n');
}

/** Which skills have already been opened via `open_skill` or `/<name>` in `messages`. */
function openedSkillNames(
  messages: readonly ChatMessage[],
  runtime: SkillCatalogRuntime
): string[] {
  const answered = new Set(messages.map((m) => m.toolCallId));
  const seen = new Set<string>();

  for (const msg of messages) {
    if (msg.role === 'user' && typeof msg.content === 'string') {
      const parsed = extractSlashCommand(msg.content);
      if (parsed) {
        const skill = runtime.getSync(parsed.name);
        if (skill && skill.slashCommand !== false) {
          seen.add(skill.name);
        }
      }
    }
    for (const call of msg.toolCalls ?? []) {
      if (call.name !== OPEN_SKILL || !answered.has(call.id)) continue;
      const requested = (call.arguments as { skill?: unknown } | null)?.skill;
      if (typeof requested === 'string' && requested.trim()) {
        seen.add(requested.trim().toLowerCase());
      }
    }
  }
  return [...seen];
}

function allowedGroupsForSkill(
  skill: Skill,
  groupsByName: ReadonlyMap<string, ToolGroup>
): ToolGroup[] {
  if (!skill.toolGroups?.length) return [];
  const out: ToolGroup[] = [];
  const seen = new Set<string>();
  for (const name of skill.toolGroups) {
    if (seen.has(name)) continue;
    const group = groupsByName.get(name);
    if (group) {
      seen.add(name);
      out.push(group);
    }
  }
  return out;
}

/**
 * Build the `open_skill` internal tool for progressive disclosure of skills.
 *
 * Returns `undefined` when neither static skills nor a dynamic `SkillStore` are configured.
 * Tool group unlocking is strictly bounded to `profileToolGroups` (which have already
 * passed through `readOnly` and `exclude` filtering in `resolveProfileTools`).
 */
export function skillOpener(
  runtime: SkillCatalogRuntime,
  profileToolGroups: readonly ToolGroup[] = [],
  hasDynamicStore = false
): AgentTool | undefined {
  const initial = runtime.snapshot();
  if (!initial.length && !hasDynamicStore) return undefined;

  const groupsByName = new Map(profileToolGroups.map((g) => [g.name, g]));
  const catalogLines = initial.length
    ? initial.map((s) => `- ${s.name}: ${s.description}`).join('\n')
    : '(skills loaded dynamically from store)';

  const opener = defineTool({
    name: OPEN_SKILL,
    description: `Load a reusable skill playbook when the user's request matches its description. Its instructions (and any permitted paired tool groups) become active immediately. Skills:\n${catalogLines}`,
    kind: 'internal',
    schema: z.object({
      skill: z.string().min(1).describe('The slug name of the skill to load'),
    }),
    execute: async ({ skill: rawName }, { offered, messages }) => {
      const name = rawName.trim().toLowerCase();
      const skill = await runtime.get(name);
      if (!skill) {
        const available = await runtime.list();
        const namesList = available.map((s) => s.name).join(', ') || '(none)';
        return `Unknown or disabled skill "${rawName}". Available skills: ${namesList}.`;
      }

      // Check whether this exact skill was already opened earlier in the transcript.
      const alreadyOpened = openedSkillNames(messages, runtime).includes(skill.name);
      const pairedGroups = allowedGroupsForSkill(skill, groupsByName);
      if (alreadyOpened) {
        const toolSummary = pairedGroups.length
          ? ` Its paired tool groups (${pairedGroups.map((g) => g.name).join(', ')}) are already available.`
          : '';
        return `The "${skill.name}" skill is already loaded in this conversation.${toolSummary}`;
      }

      return formatSkillBody(skill, pairedGroups, offered);
    },
  });

  if (!profileToolGroups.length) return opener;

  const unlocks: Unlocks = {
    tools: profileToolGroups.flatMap((g) => g.tools),
    unlocked: (messages) => {
      const unlockedTools: AgentTool[] = [];
      const seenTools = new Set<AgentTool>();
      for (const skillName of openedSkillNames(messages, runtime)) {
        const skill = runtime.getSync(skillName);
        if (!skill) continue;
        for (const group of allowedGroupsForSkill(skill, groupsByName)) {
          for (const tool of group.tools) {
            if (!seenTools.has(tool)) {
              seenTools.add(tool);
              unlockedTools.push(tool);
            }
          }
        }
      }
      return unlockedTools;
    },
  };

  return { ...opener, unlocks } as AgentTool;
}
