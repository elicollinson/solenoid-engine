/**
 * Agent Profiles
 *
 * What one kind of agent is, declared in code: which tools it holds, what it
 * is told, whether it can spawn subagents and who approves its writes. The
 * CLI's agent is the default profile; an app built on the harness declares
 * its own (a workflow with a group of domain tools, say) and opens sessions
 * with it.
 *
 * Tools start from the harness's base set (built-ins plus every connected MCP
 * server), lose any the profile excludes and gain any it adds, held from the
 * start or in groups opened on demand. Tools the app owns, bound to its own
 * data, arrive through `tools` and `toolGroups`; the harness never imports
 * them.
 */
import { authoredText } from '@elicollinson/solenoid-security';
import { toolName, } from '../core/index.js';
import { SkillCatalogRuntime, collectInitialSkills, skillOpener, } from './skills.js';
import { toolGroupOpener } from './toolGroups.js';
/**
 * Declare a profile once, where its prompt is written: the prompt is
 * registered as authored text, so the injection screen subtracts it. Only for
 * a literal of the app's own code; a prompt with data interpolated into it
 * would whitelist that data. A profile not declared this way still works, and
 * its prompt is screened like any text nobody vouched for.
 */
export function defineProfile(profile) {
    if (profile.systemPrompt !== undefined) {
        authoredText.offer(`prompt:${profile.name ?? 'profile'}`, profile.systemPrompt);
    }
    return profile;
}
/**
 * Resolve a profile's tools into its held tools, filtered tool groups, and full
 * starting tool list (held + optional `open_tool_group` opener). With `readOnly`,
 * write tools are stripped from held tools and groups, and empty groups are dropped.
 */
export function resolveProfileTools(base, profile) {
    const excluded = new Set(profile.exclude);
    const kept = base.filter((tool) => !excluded.delete(toolName(tool)));
    if (excluded.size) {
        throw new Error(`Cannot exclude ${[...excluded].join(', ')}: the base tools are ${base.map(toolName).join(', ')}`);
    }
    const allowed = (tools) => profile.readOnly ? tools.filter((tool) => tool.kind !== 'write') : [...tools];
    const held = [...allowed(kept), ...allowed(profile.tools ?? [])];
    // Filtered before the opener is built, so its description and briefings
    // never name a write tool.
    const groups = (profile.toolGroups ?? [])
        .map((group) => ({ ...group, tools: allowed(group.tools) }))
        .filter((group) => group.tools.length);
    const opener = toolGroupOpener(groups);
    const initialSkills = collectInitialSkills(profile.skills, profile.skillStore);
    const hasSkills = initialSkills.length > 0 || Boolean(profile.skillStore);
    const skillRuntime = hasSkills
        ? new SkillCatalogRuntime(initialSkills, profile.skillStore)
        : undefined;
    const openSkillTool = skillRuntime
        ? skillOpener(skillRuntime, groups, Boolean(profile.skillStore))
        : undefined;
    return {
        held,
        groups,
        all: [...held, ...(opener ? [opener] : []), ...(openSkillTool ? [openSkillTool] : [])],
        ...(skillRuntime ? { skillRuntime } : {}),
    };
}
/**
 * What the agent holds from the start: the base tools less the excluded ones,
 * the profile's own, and the opener of its groups; with `readOnly`, no write
 * among them or in its groups. A name clash anywhere, group tools included,
 * is refused by Agent.addTool when the session opens.
 */
export function profileTools(base, profile) {
    return resolveProfileTools(base, profile).all;
}
/**
 * The agent's own rules: a read-only agent's are a hard deny on every write,
 * which also covers any write a held tool unlocks.
 */
export function profilePermissions(profile) {
    return profile.readOnly ? { '*': 'deny' } : (profile.permissions ?? {});
}
//# sourceMappingURL=profile.js.map