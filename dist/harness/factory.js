/**
 * Harness Factory
 *
 * Builds what every agent shares from settings: the route chain (LM Studio
 * and OpenRouter clients), the injection screen (solenoid-security's Gemma
 * judge) and the base tool set (built-ins plus every connected MCP server).
 * Each session's agent is built from a profile (./profile.ts) on top of them.
 */
import { OpenAICompatibleJudge, authoredText, createSecurity, } from '@elicollinson/solenoid-security';
import OpenAI from 'openai';
import { PROVIDER_KEY_ENV, getProviderApiKey, getSearchApiKey, } from '../config/index.js';
import { Agent, OpenAICompatibleProvider, stallGuardedFetch, } from '../core/index.js';
import { McpManager } from '../mcp/index.js';
import { builtinTools } from '../tools/index.js';
import { agentLogger } from '../utils/logger.js';
import { applyEvent } from './ag-ui/reducer.js';
import { createCheckpointStore, } from './checkpoints.js';
import { resolvePermission, withPermissions } from './permissions.js';
import { profilePermissions, resolveProfileTools } from './profile.js';
import { DEFAULT_SYSTEM_PROMPT, SUBAGENT_GUIDE, SUBAGENT_ROLE, SUMMARIZER_PROMPT, withToday, } from './prompt.js';
import { dehydrateMessages, hydrateMessages, needsHydration, } from './references.js';
import { Session, declineUnattended, encodeTurn } from './session.js';
import { SubagentManager } from './subagents.js';
/** Local OpenAI-compatible servers accept any placeholder key when auth is off; the SDK requires one. */
const LMSTUDIO_PLACEHOLDER_KEY = 'lm-studio';
const OMLX_PLACEHOLDER_KEY = 'omlx';
/**
 * The longest timer a runtime allows: in effect none. Given to the SDK and to
 * the judge, whose own defaults are wall-clock deadlines (10 min, 120 s).
 */
const NO_TIMEOUT_MS = 2 ** 31 - 1;
/** The key to send, or undefined when the provider cannot be used without one. */
function providerKey(provider, settings) {
    const key = getProviderApiKey(provider, settings);
    if (key)
        return key;
    if (provider === 'lmstudio')
        return LMSTUDIO_PLACEHOLDER_KEY;
    if (provider === 'omlx')
        return OMLX_PLACEHOLDER_KEY;
    return undefined;
}
function composeTraceFilter(a, b) {
    if (!a)
        return b;
    if (!b)
        return a;
    return () => a() && b();
}
/**
 * Every request to `provider`, the agent's and the judge's alike, fails only
 * when the server goes quiet for longer than its stall limits. Pair it with
 * NO_TIMEOUT_MS, so the guard is the only clock.
 */
function providerFetch(provider, settings) {
    const { first_byte_ms, idle_ms } = settings.providers[provider].stall;
    return stallGuardedFetch({ firstByteMs: first_byte_ms, idleMs: idle_ms, provider });
}
function missingKeyHint(provider) {
    return `export ${PROVIDER_KEY_ENV[provider]} or set providers.${provider}.api_key`;
}
/**
 * Build the route chain. A route whose provider has no credentials is left
 * out rather than failing startup, so the default chain (LM Studio, then
 * OpenRouter) works on a machine without an OpenRouter key. It fails only
 * when no route is left.
 */
function createRoutes(settings) {
    const clients = new Map();
    const routes = [];
    const skipped = [];
    for (const { provider, model } of settings.routes) {
        const apiKey = providerKey(provider, settings);
        if (apiKey === undefined) {
            skipped.push(`Skipped route ${provider}: ${model}: no API key (${missingKeyHint(provider)}).`);
            continue;
        }
        let client = clients.get(provider);
        if (!client) {
            client = new OpenAICompatibleProvider(new OpenAI({
                baseURL: settings.providers[provider].base_url,
                apiKey,
                // The agent loop owns retries and fallback, and the stall guard owns time.
                maxRetries: 0,
                timeout: NO_TIMEOUT_MS,
                fetch: providerFetch(provider, settings),
            }), provider);
            clients.set(provider, client);
        }
        routes.push({ client, model });
    }
    const [first, ...rest] = routes;
    if (!first) {
        throw new Error(`No usable model route: every route needs credentials (${[
            ...new Set(settings.routes.map((r) => missingKeyHint(r.provider))),
        ].join('; ')}).`);
    }
    return { routes: [first, ...rest], skipped };
}
/** The screen, or undefined when `screening.enabled` is false. */
function createScreener(settings) {
    const config = settings.screening;
    if (!config.enabled)
        return undefined;
    const apiKey = providerKey(config.provider, settings);
    if (apiKey === undefined) {
        // Never silently unscreened: a configured screen that cannot run is a
        // startup error, not a quiet downgrade.
        throw new Error(`Screening is configured on ${config.provider}, which has no API key (${missingKeyHint(config.provider)}).`);
    }
    const judge = new OpenAICompatibleJudge({
        baseUrl: settings.providers[config.provider].base_url,
        model: config.model,
        apiKey,
        threshold: config.threshold,
        fetchFn: providerFetch(config.provider, settings),
        timeoutMs: NO_TIMEOUT_MS,
    });
    // The registry is the one defineTool and the system prompt register into,
    // so the screen subtracts this repository's own text before judging.
    return createSecurity({ provider: judge, authoredText }).screen;
}
export async function createHarness(settings, options = {}) {
    const logger = options.logger ?? agentLogger;
    const { routes, skipped } = options.routes
        ? { routes: options.routes, skipped: [] }
        : createRoutes(settings);
    const screen = options.screener === null ? undefined : (options.screener ?? createScreener(settings));
    const mcp = options.mcpManager ?? new McpManager({ logger });
    const mcpFailures = Object.keys(settings.mcp_servers).length > 0 ? await mcp.initialize(settings.mcp_servers) : [];
    const baseTools = options.baseTools ?? builtinTools({ searchApiKey: getSearchApiKey(settings) });
    const tools = [...baseTools, ...mcp.getAgentTools()];
    const checkpoints = options.checkpointStore === null
        ? undefined
        : (options.checkpointStore ?? createCheckpointStore(settings));
    const systemPrompt = settings.agent.system_prompt ?? DEFAULT_SYSTEM_PROMPT;
    const makeAgent = (name, agentTools, prompt, profile = {}) => {
        const shouldTrace = composeTraceFilter(options.shouldTrace, profile.shouldTrace);
        // Keep messages[0] byte-immutable across turns when profile provides ephemeral turnContext.
        const finalPrompt = profile.turnContext ? prompt : withToday(prompt);
        return new Agent({
            name,
            routes: profile.routes ?? routes,
            systemPrompt: finalPrompt,
            tools: agentTools,
            reviewers: profile.reviewers,
            think: profile.think ?? settings.agent.think,
            maxTurns: profile.maxTurns ?? settings.agent.max_turns,
            screen: profile.screening === false ? undefined : screen,
            ...(profile.onToolOutputInjection !== undefined
                ? { onToolOutputInjection: profile.onToolOutputInjection }
                : {}),
            ...(profile.abortOnWriteQuarantine !== undefined
                ? { abortOnWriteQuarantine: profile.abortOnWriteQuarantine }
                : {}),
            ...(shouldTrace ? { shouldTrace } : {}),
            ...(profile.turnContext ? { turnContext: profile.turnContext } : {}),
            ...(profile.onToolSettled ? { onToolSettled: profile.onToolSettled } : {}),
            logger,
        });
    };
    // One summarizer for every session's subagents: no tools, and the
    // transcript it reads is this process's own agents' work.
    const summarizer = makeAgent('solenoid/summarizer', [], SUMMARIZER_PROMPT);
    const summarize = async (task, transcript, signal) => {
        const result = await summarizer.runMessages([{ role: 'user', content: `Task:\n${task}\n\nTranscript:\n${transcript}`, origin: 'agent' }], { signal });
        return result.output;
    };
    const checkpointerFor = (sessionId, parentId) => checkpoints
        ? {
            save: (cp) => checkpoints.save({
                ...cp,
                // A reference is saved, never what it resolved to.
                transcript: dehydrateMessages(cp.transcript),
                sessionId,
                ...(parentId ? { parentId } : {}),
                device: settings.device,
            }),
            clear: () => checkpoints.delete(sessionId),
        }
        : undefined;
    // Every open session, so closing the harness closes them and their subagents.
    const sessions = new Set();
    // The person's standing rules live in `settings.approvals.rules`, which
    // setApprovalRules replaces, so `settings` stays true. The rules answer
    // first, before any asker, and are read at each write, so a rule changed
    // while a session runs applies to its next one.
    const policyFor = (profile) => {
        const agentRules = profilePermissions(profile);
        return (ask) => withPermissions((tool) => resolvePermission(settings.approvals.rules, agentRules, tool), ask);
    };
    const readOnlyPolicy = (ask) => withPermissions((tool) => resolvePermission(settings.approvals.rules, { '*': 'deny' }, tool), ask);
    /** What a profile comes to on this harness: its agent's name, tools, groups, skills and prompt. */
    const resolve = (profile) => {
        const { held, groups, all, skillRuntime } = resolveProfileTools(tools, profile);
        return {
            name: profile.name ?? 'solenoid',
            heldTools: held,
            toolGroups: groups,
            agentTools: all,
            skillRuntime,
            prompt: profile.systemPrompt ?? systemPrompt,
        };
    };
    const openSession = (profile = {}, restored, placement = {}) => {
        const threadId = restored?.threadId ?? placement.threadId ?? crypto.randomUUID();
        const { name, heldTools, toolGroups, agentTools, skillRuntime, prompt } = resolve(profile);
        const policy = profile.policy ?? policyFor(profile);
        const manager = profile.canSpawn
            ? new SubagentManager({
                tools: heldTools,
                toolGroups,
                readOnly: profile.readOnly,
                createSession: (childName, childTools, childOptions) => {
                    const childThreadId = crypto.randomUUID();
                    const childPolicy = childOptions?.readOnly ? readOnlyPolicy : policy;
                    const childApprove = profile.subagentApproval === 'defer' && profile.onSubagentDefer
                        ? (req) => profile.onSubagentDefer({
                            ...req,
                            subagentId: childOptions?.subagentId ?? childThreadId,
                            subagentName: childName,
                        })
                        : typeof profile.subagentApproval === 'function'
                            ? profile.subagentApproval
                            : declineUnattended;
                    return new Session(makeAgent(`${name}/${childName}`, childTools, `${prompt}\n\n${SUBAGENT_ROLE}`, {
                        ...profile,
                        reviewers: undefined,
                    }), {
                        threadId: childThreadId,
                        approve: childApprove,
                        policy: childPolicy,
                        checkpoint: checkpointerFor(childThreadId, threadId),
                    });
                },
                summarize,
            })
            : undefined;
        const agent = manager
            ? makeAgent(name, [...agentTools, ...manager.tools()], `${prompt}\n\n${SUBAGENT_GUIDE}`, profile)
            : makeAgent(name, agentTools, prompt, profile);
        const session = new Session(agent, {
            threadId,
            initialTranscript: restored?.transcript,
            initialThread: restored?.thread,
            initialPending: restored?.pending,
            initialCommitted: restored?.committed,
            checkpoint: checkpointerFor(threadId, placement.parentId),
            approve: profile.approve,
            policy,
            ...(profile.onInterrupt ? { onInterrupt: profile.onInterrupt } : {}),
            ...(profile.turnContext ? { turnContext: profile.turnContext } : {}),
            ...(skillRuntime ? { skillRuntime, toolGroups } : {}),
            background: manager,
            onClose: () => {
                manager?.close();
                sessions.delete(session);
            },
        });
        sessions.add(session);
        return session;
    };
    const createSession = (profile = {}, placement = {}) => openSession(profile, undefined, placement);
    const resumeSession = async (sessionIdOrPrefix, profile = {}) => {
        if (!checkpoints) {
            throw new Error('Checkpoints are disabled in settings (checkpoints.enabled: false).');
        }
        const key = sessionIdOrPrefix?.trim();
        const loaded = key ? await checkpoints.load(key) : await checkpoints.loadLatest();
        if (!loaded) {
            throw new Error(key ? `No saved session matching "${key}".` : 'No saved sessions to resume.');
        }
        const transcript = needsHydration(loaded.checkpoint.transcript)
            ? await hydrateMessages(loaded.checkpoint.transcript, options.references)
            : loaded.checkpoint.transcript;
        const session = openSession(profile, {
            threadId: loaded.session.id,
            transcript,
            thread: loaded.checkpoint.thread,
            pending: loaded.checkpoint.pending,
            committed: loaded.checkpoint.committed,
        }, loaded.session.parentId ? { parentId: loaded.session.parentId } : {});
        return {
            session,
            summary: loaded.session,
            isRemote: loaded.session.lastDeviceId !== settings.device.id,
        };
    };
    const listSessions = async (limit = 20) => {
        if (!checkpoints)
            return [];
        const list = await checkpoints.list(limit);
        return list.map((s) => ({
            ...s,
            isRemote: s.lastDeviceId !== settings.device.id,
        }));
    };
    let deviceRenameChain = Promise.resolve();
    const setDeviceName = (name) => {
        const trimmed = name.trim();
        if (!trimmed)
            return Promise.reject(new Error('Device name cannot be empty.'));
        const next = deviceRenameChain.then(async () => {
            const oldName = settings.device.name;
            settings.device.name = trimmed;
            if (!checkpoints)
                return 0;
            return checkpoints.renameDevice(settings.device.id, trimmed, oldName);
        });
        deviceRenameChain = next.then(() => { }, () => { });
        return next;
    };
    const runStructured = (prompt, schema, options = {}) => {
        const { profile = {}, signal, onEvent } = options;
        const { name, agentTools, prompt: system } = resolve(profile);
        const agent = makeAgent(name, agentTools, system, profile);
        // A turn with no session behind it: the thread is kept only for the
        // encoder's own snapshots.
        let thread = [];
        const sink = {
            emit: (event) => {
                thread = applyEvent(thread, event);
                onEvent?.(event);
            },
            thread: () => thread,
        };
        return encodeTurn(crypto.randomUUID(), sink, { text: prompt, role: 'user' }, async (encoder) => {
            const result = await agent.runMessages([{ role: 'user', content: prompt, origin: 'operator' }], {
                signal,
                schema,
                onEvent: (event) => encoder.handle(event),
                approve: policyFor(profile)(profile.approve ?? declineUnattended),
            });
            return result.output;
        });
    };
    const routeRefs = routes.map((r) => ({ provider: r.client.providerName, model: r.model }));
    logger.info({
        ...(options.settingsPath ? { settingsPath: options.settingsPath } : {}),
        routes: routeRefs,
        screening: Boolean(screen),
        device: settings.device,
        checkpoints: Boolean(checkpoints),
        baseTools: tools.map((t) => t.definition.function.name),
    }, 'Harness ready');
    return {
        settings,
        routes: routeRefs,
        checkpoints,
        warnings: [
            ...skipped,
            ...mcpFailures.map((name) => `Could not connect to MCP server ${name}. See logs/server.log.`),
            // Its tools are `<server>_<tool>`, so its capability would end at the
            // server name's own `_` (see capabilityFor).
            ...Object.keys(settings.mcp_servers)
                .filter((name) => name.includes('_'))
                .map((name) => `MCP server ${name}: approval rules on ${name}.write will not match its tools; rename it with - instead of _.`),
        ],
        createSession,
        runStructured,
        resumeSession,
        listSessions,
        setDeviceName,
        setApprovalRules: (rules) => {
            settings.approvals.rules = rules;
        },
        close: async () => {
            for (const session of sessions)
                session.close();
            await mcp.close();
            await checkpoints?.close();
        },
    };
}
//# sourceMappingURL=factory.js.map