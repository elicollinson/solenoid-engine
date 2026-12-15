/**
 * grantChildTools against the attenuation SubagentManager.spawn did inline
 * before it was moved out to be proved (VERIFICATION.md). The reference
 * below is that code, as it was, with the opener left out: for random
 * parents and requests, both give the same tools, groups and refusals.
 */
import { describe, expect, test } from 'bun:test';
import {
  type Grantable,
  type GrantableGroup,
  OPEN_TOOL_GROUP,
  SUBAGENT_TOOL_NAMES,
  grantChildTools,
} from '../../src/harness/attenuation.js';

interface Tool extends Grantable {}
interface Group extends GrantableGroup {
  tools: Tool[];
}
interface Scope {
  tools?: string[];
  groups?: string[];
}
type Outcome = { tools: string[]; groups: [string, string[]][] } | { error: string };

const toolName = (t: Tool) => t.definition.function.name;
const UNGRANTABLE = new Set(SUBAGENT_TOOL_NAMES);

/** SubagentManager.spawn's attenuation before the move, opener aside. */
function before(
  parentTools: Tool[],
  parentGroups: Group[],
  readOnly: boolean,
  opts: Scope
): Outcome {
  try {
    const parentHeld = parentTools.filter((t) => {
      const n = toolName(t);
      return n !== OPEN_TOOL_GROUP && !UNGRANTABLE.has(n);
    });
    const hasExplicitScope = opts.tools !== undefined || opts.groups !== undefined;
    if (!hasExplicitScope) {
      const held = readOnly ? parentHeld.filter((t) => t.kind !== 'write') : [...parentHeld];
      const scopedGroups = parentGroups
        .map((group) => ({
          ...group,
          tools: readOnly ? group.tools.filter((t) => t.kind !== 'write') : [...group.tools],
        }))
        .filter((group) => group.tools.length > 0);
      return {
        tools: held.map(toolName),
        groups: scopedGroups.map((g) => [g.name, g.tools.map(toolName)]),
      };
    }
    const resolvable = new Map<string, Tool>();
    for (const tool of parentHeld) resolvable.set(toolName(tool), tool);
    for (const group of parentGroups) {
      for (const tool of group.tools) {
        const n = toolName(tool);
        if (n !== OPEN_TOOL_GROUP && !UNGRANTABLE.has(n) && !resolvable.has(n)) {
          resolvable.set(n, tool);
        }
      }
    }
    const requestedTools: Tool[] = [];
    if (opts.tools !== undefined) {
      const unknown = opts.tools.filter((n) => !resolvable.has(n));
      if (unknown.length) {
        const grantable = [...resolvable.values()]
          .filter((t) => !readOnly || t.kind !== 'write')
          .map(toolName);
        throw new Error(
          `Unknown tools ${unknown.join(', ')}; a subagent can have: ${grantable.join(', ')}`
        );
      }
      for (const n of new Set(opts.tools)) {
        requestedTools.push(resolvable.get(n)!);
      }
      if (readOnly) {
        const writes = requestedTools.filter((t) => t.kind === 'write');
        if (writes.length) {
          throw new Error(
            `Cannot grant write tools ${writes.map(toolName).join(', ')} to a read-only subagent`
          );
        }
      }
    }
    const scopedGroups: Group[] = [];
    if (opts.groups !== undefined) {
      const groupByName = new Map(parentGroups.map((g) => [g.name, g]));
      const unknownGroups = opts.groups.filter((g) => !groupByName.has(g));
      if (unknownGroups.length) {
        throw new Error(
          `Unknown tool groups ${unknownGroups.join(', ')}; available groups: ${[...groupByName.keys()].join(', ')}`
        );
      }
      for (const groupName of new Set(opts.groups)) {
        const group = groupByName.get(groupName)!;
        const filtered = readOnly
          ? group.tools.filter((t) => t.kind !== 'write')
          : [...group.tools];
        if (!filtered.length) {
          throw new Error(
            `Tool group "${groupName}" has no tools available for a read-only subagent`
          );
        }
        scopedGroups.push({ ...group, tools: filtered });
      }
    }
    return {
      tools: requestedTools.map(toolName),
      groups: scopedGroups.map((g) => [g.name, g.tools.map(toolName)]),
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function after(
  parentTools: Tool[],
  parentGroups: Group[],
  readOnly: boolean,
  scope: Scope
): Outcome {
  const grant = grantChildTools(parentTools, parentGroups, readOnly, scope);
  if (grant.kind === 'refused') return { error: grant.error };
  return {
    tools: grant.tools.map(toolName),
    groups: grant.groups.map(({ group, tools }) => [group.name, tools.map(toolName)]),
  };
}

/** A small deterministic generator (LCG), so a failure reproduces. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const some = <T>(xs: readonly T[], max: number): T[] =>
    Array.from({ length: Math.floor(next() * (max + 1)) }, () => pick(xs));
  return { next, pick, some };
}

// Few names, so tools collide, repeat, and fall in and out of groups.
const NAMES = [
  'read_a',
  'read_b',
  'write_c',
  'write_d',
  OPEN_TOOL_GROUP,
  'spawn_subagent',
  'cancel_subagent',
];
const GROUP_NAMES = ['notes', 'mail', 'web'];

function makeTool(name: string, kind: string): Tool {
  return { definition: { function: { name } }, kind };
}

describe('grantChildTools', () => {
  test('gives what spawn gave before it was moved out, for random parents and requests', () => {
    const r = random(20261215);
    const kinds = ['read', 'write', 'internal'];
    for (let run = 0; run < 2000; run++) {
      const tool = () => makeTool(r.pick(NAMES), r.pick(kinds));
      const groupTool = () =>
        makeTool(
          r.pick(NAMES.filter((n) => !UNGRANTABLE.has(n) && n !== OPEN_TOOL_GROUP)),
          r.pick(kinds)
        );
      const parentTools = Array.from({ length: Math.floor(r.next() * 5) }, tool);
      const parentGroups: Group[] = r
        .some(GROUP_NAMES, 3)
        // Groups as the engine builds them: no subagent tool or opener inside
        // (since the hardening, those are dropped; tested below).
        .map((name) => ({
          name,
          tools: Array.from({ length: Math.floor(r.next() * 4) }, groupTool),
        }));
      const readOnly = r.next() < 0.5;
      const scope: Scope = {};
      if (r.next() < 0.6) scope.tools = r.some([...NAMES, 'unknown'], 3);
      if (r.next() < 0.5) scope.groups = r.some([...GROUP_NAMES, 'nowhere'], 2);
      expect(after(parentTools, parentGroups, readOnly, scope)).toEqual(
        before(parentTools, parentGroups, readOnly, scope)
      );
    }
  });

  test('hands back the caller’s own tool and group objects', () => {
    const read = makeTool('read_a', 'read');
    const group = { name: 'notes', tools: [makeTool('read_b', 'read')], summary: 'kept' };
    const grant = grantChildTools([read], [group], false, {});
    if (grant.kind !== 'granted') throw new Error('refused');
    expect(grant.tools[0]).toBe(read);
    expect(grant.groups[0]?.group).toBe(group);
    expect(grant.groups[0]?.group.summary).toBe('kept');
  });
});

describe('a group that holds a tool no child may have', () => {
  const spawn = makeTool('spawn_subagent', 'internal');
  const opener = makeTool(OPEN_TOOL_GROUP, 'internal');
  const read = makeTool('read_a', 'read');
  const group = { name: 'notes', tools: [read, spawn, opener] };

  test('is passed on without it, asked for or not', () => {
    for (const scope of [{}, { groups: ['notes'] }]) {
      const grant = grantChildTools([], [group], false, scope);
      if (grant.kind !== 'granted') throw new Error(grant.error);
      expect(grant.groups.map((g) => g.tools.map(toolName))).toEqual([['read_a']]);
    }
  });

  test('with nothing else in it, is not passed on, and asking for it is refused', () => {
    const only = { name: 'spawning', tools: [spawn] };
    const grant = grantChildTools([], [only], false, {});
    if (grant.kind !== 'granted') throw new Error(grant.error);
    expect(grant.groups).toEqual([]);
    expect(grantChildTools([], [only], false, { groups: ['spawning'] })).toEqual({
      kind: 'refused',
      error: 'Tool group "spawning" has no tools a subagent can be given',
    });
  });
});
