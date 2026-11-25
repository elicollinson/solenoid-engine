/**
 * Agent Tools
 *
 * A tool bundles everything about one capability in one place: the zod schema
 * (single source of truth) drives both runtime validation and the JSON schema
 * the model sees, so there is no separate definition to drift.
 *
 * Ported from Solenoid-Assistant src/core/tools.ts.
 */
import { authoredText, } from '@elicollinson/solenoid-security';
import { z } from 'zod';
/**
 * Whether a tool reaches outside this process: its output is screened and it
 * may be put to approval. Everything but `internal` and `display`, so a kind
 * added later is screened until it says otherwise.
 */
export function reachesWorld(kind) {
    return kind !== 'internal' && kind !== 'display';
}
/** The argument by which a display call says it completes the answer. */
const DONE = z
    .boolean()
    .describe('true if this completes your answer: your reply ends with this turn, so write the text of your answer in this same turn. false if you have more to show or say.');
export function defineTool(config) {
    if ((config.kind === 'display') !== Boolean(config.component)) {
        throw new Error(`Tool "${config.name}": a display tool, and only a display tool, names a component`);
    }
    // Every description reaching this function is a literal in this repository,
    // which is the licence for registering it as authored text: the injection
    // screen subtracts it before looking, so our own imperative tool prose is
    // never mistaken for an attack. MCP tools are built by hand in
    // ../mcp/manager.ts precisely because a remote server's description is that
    // server's text, not ours. Never route interpolated text through here.
    authoredText.offer(`tool:${config.name}`, config.description);
    // A display tool's schema gains `done`; the loop takes it off the
    // arguments before `execute` sees them.
    const schema = config.kind === 'display'
        ? config.schema.extend({ done: DONE })
        : config.schema;
    return {
        kind: config.kind,
        ...(config.component ? { component: config.component } : {}),
        schema: schema,
        execute: config.execute,
        definition: {
            type: 'function',
            function: {
                name: config.name,
                description: config.description,
                parameters: toJsonSchema(schema),
            },
        },
    };
}
/** The name the model calls a tool by. */
export const toolName = (tool) => tool.definition.function.name;
/** zod → JSON schema, without the meta-schema pointer backends don't want. */
export function toJsonSchema(schema) {
    const { $schema: _metaSchema, ...json } = z.toJSONSchema(schema);
    return json;
}
//# sourceMappingURL=tools.js.map