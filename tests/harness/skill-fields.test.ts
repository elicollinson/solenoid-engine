/**
 * A skill's unattended fields: what it takes, what it answers with, and the
 * checks that keep a declaration honest.
 */
import { describe, expect, test } from 'bun:test';
import {
  type Skill,
  defineSkill,
  parseSkillParams,
  skillDefinitionProblems,
  skillOutputSchema,
  skillParamFields,
  skillRefField,
  tallyOutputs,
} from '../../src/harness/index.js';

const base: Skill = {
  name: 'ingest',
  description: 'Ingest one screenshot into the collections that are kept.',
  instructions: 'Look at the screenshot, work out what it shows, and save it.',
};

const skill: Skill = {
  ...base,
  capabilities: ['collections.write'],
  inputs: [
    { name: 'limit', label: 'Limit', kind: 'number', default: 5 },
    { name: 'dryRun', label: 'Dry run', kind: 'boolean' },
    { name: 'city', label: 'City', kind: 'text', required: true },
    { name: 'screenshot', label: 'Screenshot', kind: 'ref', accepts: ['image'] },
  ],
  output: [
    { name: 'outcome', kind: 'enum', values: ['saved', 'rejected'] },
    { name: 'name', kind: 'text', required: false },
  ],
  maxSteps: 12,
  subagentSkills: ['reduce'],
};

describe('inputs', () => {
  test('parameters and the content field are told apart', () => {
    expect(skillParamFields(skill).map((f) => f.name)).toEqual(['limit', 'dryRun', 'city']);
    expect(skillRefField(skill)?.name).toBe('screenshot');
    expect(skillRefField(base)).toBeUndefined();
  });

  test("a form's strings are read as what the field is, and blanks fall to the default", () => {
    expect(parseSkillParams(skill, { limit: '24', dryRun: 'true', city: 'Leeds' })).toEqual({
      ok: true,
      params: { limit: 24, dryRun: true, city: 'Leeds' },
    });
    expect(parseSkillParams(skill, { limit: '', city: 'Leeds' })).toEqual({
      ok: true,
      params: { limit: 5, city: 'Leeds' },
    });
  });

  test('a missing required value, a wrong type and an unknown name are each refused with the reason', () => {
    expect(parseSkillParams(skill, {})).toEqual({ ok: false, error: '"city" is required' });
    expect(parseSkillParams(skill, { city: 'x', limit: 'many' })).toMatchObject({
      ok: false,
      error: '"limit" must be a number',
    });
    expect(parseSkillParams(skill, { city: 'x', dryRun: 'maybe' })).toMatchObject({ ok: false });
    const unknown = parseSkillParams(skill, { city: 'x', screenshot: 'inline content' });
    expect(unknown.ok).toBe(false);
    expect((unknown as { error: string }).error).toContain('takes no parameter called screenshot');
  });
});

describe('output', () => {
  test('the schema holds the answer to its fields', () => {
    const schema = skillOutputSchema(skill)!;
    expect(schema.safeParse({ outcome: 'saved' }).success).toBe(true);
    expect(schema.safeParse({ outcome: 'saved', name: 'Dune' }).success).toBe(true);
    expect(schema.safeParse({ outcome: 'kept' }).success).toBe(false);
    expect(schema.safeParse({ name: 'Dune' }).success).toBe(false);
    expect(skillOutputSchema(base)).toBeUndefined();
  });

  test('enum fields are tallied, and nothing else is', () => {
    expect(
      tallyOutputs(skill, [
        { outcome: 'saved', name: 'a' },
        { outcome: 'saved' },
        { outcome: 'rejected' },
        null,
      ])
    ).toEqual({
      outcome: { saved: 2, rejected: 1 },
    });
    expect(tallyOutputs(base, [{ outcome: 'saved' }])).toEqual({});
  });
});

describe('names an object already has', () => {
  // Valid field names that a plain object answers for itself (Object.prototype).
  const odd: Skill = {
    ...base,
    inputs: [
      { name: 'constructor', label: 'C', kind: 'text', default: 'plain' },
      { name: 'toString', label: 'T', kind: 'number', default: 3 },
      { name: 'valueOf', label: 'V', kind: 'boolean' },
    ],
    output: [{ name: 'outcome', kind: 'enum', values: ['constructor', 'toString', '__proto__'] }],
  };

  test('are parameters like any other: a missing one falls to its default', () => {
    expect(parseSkillParams(odd, {})).toEqual({
      ok: true,
      params: { constructor: 'plain', toString: 3 },
    });
  });

  test('are enum values like any other: counted from nothing', () => {
    const tally = tallyOutputs(odd, [
      { outcome: 'constructor' },
      { outcome: 'toString' },
      { outcome: 'toString' },
      { outcome: '__proto__' },
    ]);
    expect(Object.entries(tally.outcome!)).toEqual([
      ['constructor', 1],
      ['toString', 2],
      ['__proto__', 1],
    ]);
  });
});

describe('a declaration that is not sound', () => {
  test('is refused when it is defined, with every problem named', () => {
    expect(skillDefinitionProblems(skill)).toEqual([]);
    const problems = skillDefinitionProblems({
      ...base,
      capabilities: ['collections', 'okf.write'],
      inputs: [
        { name: 'a', label: 'A', kind: 'ref', accepts: [] },
        { name: 'a', label: 'A again', kind: 'ref', accepts: ['text'] },
      ],
      output: [{ name: 'outcome', kind: 'enum', values: [] }],
      maxSteps: 0,
      subagentSkills: ['ingest'],
    });
    expect(problems).toContain('Capability "collections" is not of the form <family>.write');
    expect(problems).toContain('Input "a" is declared twice');
    expect(problems).toContain('Input "a" accepts no media');
    expect(problems).toContain('A skill takes content through at most one input');
    expect(problems).toContain('Output "outcome" is an enum with no values');
    expect(problems).toContain('maxSteps must be a positive whole number');
    expect(problems).toContain('A skill cannot queue itself');
    expect(() => defineSkill({ ...base, maxSteps: -1 })).toThrow(/maxSteps/);
  });
});
