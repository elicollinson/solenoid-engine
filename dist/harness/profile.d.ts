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
import { type ToolVerdict } from '@elicollinson/solenoid-security';
import { type AgentTool, type ApprovalHandler, type ApprovalRequest, type ModelRouteChain, type Reviewer, type ThinkLevel, type ToolSettledInfo, type TraceFilter } from '../core/index.js';
import type { PendingInterrupt } from './checkpoints.js';
import type { PermissionRules } from './permissions.js';
import { type Skill, SkillCatalogRuntime, type SkillStore } from './skills.js';
import { type ToolGroup } from './toolGroups.js';
export interface SubagentDeferRequest extends ApprovalRequest {
    subagentId: string;
    subagentName: string;
}
export interface AgentProfile {
    /** Shown on spans and in logs. Defaults to `solenoid`. */
    name?: string;
    /**
     * Replaces the base system prompt (`agent.system_prompt`, else the default).
     * Build it from DEFAULT_SYSTEM_PROMPT to extend rather than replace, and
     * declare the profile with `defineProfile` so the screen knows you wrote it.
     */
    systemPrompt?: string;
    /** Tools added to the base set. To replace a base tool, exclude it and add your own. */
    tools?: AgentTool[];
    /** Base tools this agent does not get, by name. A name the base set lacks is an error. */
    exclude?: string[];
    /**
     * Groups the agent opens when it needs them (./toolGroups.ts). Each starts
     * closed; to hold one open from the start, pass its tools in `tools`.
     */
    toolGroups?: ToolGroup[];
    /**
     * Reusable skills the agent may open on demand (`open_skill`) or that the
     * operator may invoke via `/<name>` slash commands (./skills.ts).
     */
    skills?: readonly Skill[];
    /** Optional dynamic skill backing store (e.g. SQLite) consulted live by `open_skill` and `Session`. */
    skillStore?: SkillStore;
    /**
     * Hold no write tool at all: base, own and group tools alike. For an agent
     * that reads text a stranger wrote, so that text cannot steer it into a
     * change. Briefings list only the tools left; a group left with none is
     * dropped. Write a group's briefing about acts, not write tools by name.
     */
    readOnly?: boolean;
    /** Hold the subagent tools. Children get this profile's tools, prompt and rules. */
    canSpawn?: boolean;
    /**
     * Standing rules for this agent's writes (./permissions.ts), checked
     * together with the person's from settings. A deny in either is final;
     * otherwise the person's rule decides, then these.
     */
    permissions?: PermissionRules;
    /**
     * Who answers a write the rules leave at ask: by default the person, through
     * an interrupt. The rules always answer first, so an app that decides every
     * write itself runs with no `approvals.rules` and no `permissions`.
     */
    approve?: ApprovalHandler;
    /**
     * What stands in front of whoever is asked, in place of the standing rules
     * (the person's and `permissions`): given the asker, the handler every
     * write goes through. For a session whose writes are decided some other
     * way, such as an unattended run's declared capabilities and grants
     * (./headless/). Wrap the asker, never drop it.
     */
    policy?: (ask: ApprovalHandler) => ApprovalHandler;
    /**
     * Asked when a write stops for a person (Session's `onInterrupt`):
     * `suspend` ends the turn at that checkpoint instead of waiting.
     */
    onInterrupt?: (interrupt: PendingInterrupt) => 'wait' | 'suspend' | Promise<'wait' | 'suspend'>;
    /** Optional reviewers attached to this profile's agent (e.g. GraderReviewer). */
    reviewers?: Reviewer[];
    /** Override reasoning level for this profile. */
    think?: ThinkLevel;
    /** Override max model turns per attempt for this profile. */
    maxTurns?: number;
    /** Override model routes for this profile. */
    routes?: ModelRouteChain;
    /** Explicitly disable injection screening for this profile (e.g. safety-classifier). */
    screening?: boolean;
    /** Read-tool injection response policy ('quarantine' default, 'abort' for log-monitor). */
    onToolOutputInjection?: 'quarantine' | 'abort';
    /** Throw immediately when a write tool's output is quarantined (default true). */
    abortOnWriteQuarantine?: boolean;
    /** Per-profile trace suppression predicate (e.g. privateSourceContext). */
    shouldTrace?: TraceFilter;
    /** Ephemeral per-turn context appended to latest user message (KV-cache friendly). */
    turnContext?: () => string | undefined;
    /** How child subagents handle `ask` writes: 'decline' (default), 'defer', or a custom handler. */
    subagentApproval?: 'decline' | 'defer' | ApprovalHandler;
    /** Handler invoked when `subagentApproval === 'defer'` and a child hits an `ask` write. */
    onSubagentDefer?: (request: SubagentDeferRequest) => ToolVerdict | Promise<ToolVerdict>;
    /** Hook fired when a tool call finishes (ok, failed, or responseQuarantined). */
    onToolSettled?: (info: ToolSettledInfo) => void | Promise<void>;
}
/**
 * Declare a profile once, where its prompt is written: the prompt is
 * registered as authored text, so the injection screen subtracts it. Only for
 * a literal of the app's own code; a prompt with data interpolated into it
 * would whitelist that data. A profile not declared this way still works, and
 * its prompt is screened like any text nobody vouched for.
 */
export declare function defineProfile(profile: AgentProfile): AgentProfile;
/**
 * Resolve a profile's tools into its held tools, filtered tool groups, and full
 * starting tool list (held + optional `open_tool_group` opener). With `readOnly`,
 * write tools are stripped from held tools and groups, and empty groups are dropped.
 */
export declare function resolveProfileTools(base: readonly AgentTool[], profile: AgentProfile): {
    held: AgentTool[];
    groups: ToolGroup[];
    all: AgentTool[];
    skillRuntime?: SkillCatalogRuntime;
};
/**
 * What the agent holds from the start: the base tools less the excluded ones,
 * the profile's own, and the opener of its groups; with `readOnly`, no write
 * among them or in its groups. A name clash anywhere, group tools included,
 * is refused by Agent.addTool when the session opens.
 */
export declare function profileTools(base: readonly AgentTool[], profile: AgentProfile): AgentTool[];
/**
 * The agent's own rules: a read-only agent's are a hard deny on every write,
 * which also covers any write a held tool unlocks.
 */
export declare function profilePermissions(profile: AgentProfile): PermissionRules;
//# sourceMappingURL=profile.d.ts.map