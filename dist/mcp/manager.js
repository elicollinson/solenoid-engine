/**
 * MCP Manager
 *
 * Manages connections to Model Context Protocol (MCP) servers. Handles
 * server discovery from configuration, connection establishment (stdio or HTTP),
 * tool discovery, and tool invocation. Supports multiple concurrent server
 * connections with namespaced tool names, exposed to the agent as AgentTools.
 *
 * Dependencies:
 * - @modelcontextprotocol/sdk: Official MCP client SDK for server communication
 *   - StdioClientTransport: Connects to MCP servers via subprocess stdio
 *   - StreamableHTTPClientTransport: Connects to MCP servers via HTTP
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { serverLogger } from '../utils/logger.js';
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
/**
 * Deduplicated MCP tool naming:
 * - If `toolName` already starts with `${serverName}_` or `${serverName}-`, returns `toolName` unchanged.
 * - Otherwise returns `${serverName}_${toolName}`.
 */
export function mcpToolName(serverName, toolName) {
    //@ verify
    //@ ensures (toolName.startsWith(serverName + "_") || toolName.startsWith(serverName + "-")) ==> \result === toolName
    //@ ensures !(toolName.startsWith(serverName + "_") || toolName.startsWith(serverName + "-")) ==> \result === serverName + "_" + toolName
    if (toolName.startsWith(`${serverName}_`) || toolName.startsWith(`${serverName}-`)) {
        return toolName;
    }
    return `${serverName}_${toolName}`;
}
async function defaultCreateClient(name, config) {
    const client = new Client({
        name: `solenoid-${name}`,
        version: '2.0.0',
    });
    const transport = config.type === 'http'
        ? new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: config.headers ? { headers: config.headers } : undefined,
        })
        : new StdioClientTransport({
            command: config.command,
            args: config.args,
            env: config.env,
        });
    await client.connect(transport);
    return {
        listTools: () => client.listTools(),
        callTool: async (params) => {
            const result = await client.callTool(params);
            if ('content' in result) {
                return {
                    content: result.content,
                    ...(typeof result.isError === 'boolean' ? { isError: result.isError } : {}),
                };
            }
            return { content: result.toolResult };
        },
        close: () => client.close(),
    };
}
function formatToolOutput(content) {
    if (Array.isArray(content)) {
        const text = content
            .filter((c) => typeof c === 'object' &&
            c !== null &&
            c.type === 'text' &&
            typeof c.text === 'string')
            .map((c) => c.text)
            .join('\n');
        if (text)
            return text;
    }
    return typeof content === 'string' ? content : (JSON.stringify(content) ?? '');
}
export class McpManager {
    defaultIdleTtlMs;
    createClient;
    now;
    logger;
    configs = new Map();
    pool = new Map();
    inflight = new Map();
    tools = [];
    generation = 0;
    constructor(options = {}) {
        this.defaultIdleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
        this.createClient = options.createClient ?? defaultCreateClient;
        this.now = options.now ?? Date.now;
        this.logger = options.logger ?? serverLogger;
    }
    /** Register server configs for lazy on-demand connection (zero boot I/O). */
    configure(servers) {
        for (const [name, config] of Object.entries(servers)) {
            this.configs.set(name, config);
        }
    }
    /** Create lazy AgentTools for a server whose specs are known upfront (connects on first call). */
    registerLazyTools(serverName, specs) {
        const built = specs.map((spec) => this.buildPooledTool(serverName, spec));
        this.recordTools(built);
        return built;
    }
    /** Lazily connect to a configured server and discover its tools. */
    async discoverTools(serverName) {
        const built = await this.fetchServerTools(serverName);
        this.recordTools(built);
        this.logger.info({ server: serverName, tools: built.length }, `MCP: Connected to ${serverName} with ${built.length} tools`);
        return built;
    }
    /** Whether a configured server currently has an active pooled connection. */
    isConnected(serverName) {
        return this.pool.has(serverName);
    }
    /** Close any pooled server connections idle past their TTL. Returns disconnected server names. */
    async disconnectIdle(now) {
        const current = now ?? this.now();
        const toClose = [];
        for (const [name, entry] of this.pool.entries()) {
            if (current - entry.lastUsedAt >= entry.idleTtlMs) {
                this.pool.delete(name);
                toClose.push({ name, client: entry.client });
            }
        }
        await Promise.all(toClose.map(({ name, client }) => this.safeClose(name, client)));
        return toClose.map(({ name }) => name);
    }
    /** Connect to every configured server, concurrently. Returns the names that failed. */
    async initialize(servers) {
        this.configure(servers);
        const entries = Object.entries(servers);
        const results = await Promise.allSettled(entries.map(([name]) => this.fetchServerTools(name)));
        const failures = [];
        results.forEach((result, i) => {
            const name = entries[i][0];
            if (result.status === 'fulfilled') {
                this.recordTools(result.value);
                this.logger.info({ server: name, tools: result.value.length }, `MCP: Connected to ${name} with ${result.value.length} tools`);
                return;
            }
            failures.push(name);
            this.logger.warn({ error: String(result.reason) }, `MCP: Failed to connect to ${name}`);
        });
        return failures;
    }
    /** Every registered or discovered tool, in registration order. */
    getAgentTools() {
        return [...this.tools];
    }
    async close() {
        this.generation++;
        this.inflight.clear();
        const entries = [...this.pool.entries()];
        this.pool.clear();
        this.tools = [];
        await Promise.all(entries.map(([name, entry]) => this.safeClose(name, entry.client)));
    }
    async fetchServerTools(serverName) {
        const client = await this.getClient(serverName);
        let listed;
        try {
            listed = await client.listTools();
        }
        catch (error) {
            await this.evictClient(serverName, client);
            throw error;
        }
        this.touch(serverName, client);
        return listed.tools.map((tool) => this.buildPooledTool(serverName, {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            readOnlyHint: tool.annotations?.readOnlyHint === true,
        }));
    }
    async getClient(serverName) {
        const existing = this.pool.get(serverName);
        if (existing) {
            const current = this.now();
            if (current - existing.lastUsedAt < existing.idleTtlMs) {
                existing.lastUsedAt = current;
                return existing.client;
            }
            this.pool.delete(serverName);
            return this.connectSingleFlight(serverName, existing.client);
        }
        const pending = this.inflight.get(serverName);
        if (pending) {
            return pending;
        }
        return this.connectSingleFlight(serverName);
    }
    connectSingleFlight(serverName, expiredClient) {
        const existingInflight = this.inflight.get(serverName);
        if (existingInflight) {
            if (expiredClient) {
                void this.safeClose(serverName, expiredClient);
            }
            return existingInflight;
        }
        const config = this.configs.get(serverName);
        if (!config) {
            if (expiredClient) {
                void this.safeClose(serverName, expiredClient);
            }
            return Promise.reject(new Error(`MCP server "${serverName}" is not configured`));
        }
        const gen = this.generation;
        const idleTtlMs = config.idleTtlMs ?? this.defaultIdleTtlMs;
        let settled = false;
        let promise;
        promise = (async () => {
            try {
                if (expiredClient) {
                    await this.safeClose(serverName, expiredClient);
                }
                const client = await this.createClient(serverName, config);
                if (gen !== this.generation) {
                    await this.safeClose(serverName, client);
                    throw new Error(`MCP manager closed while connecting to "${serverName}"`);
                }
                this.pool.set(serverName, {
                    client,
                    lastUsedAt: this.now(),
                    idleTtlMs,
                });
                return client;
            }
            finally {
                settled = true;
                if (this.inflight.get(serverName) === promise) {
                    this.inflight.delete(serverName);
                }
            }
        })();
        if (!settled) {
            this.inflight.set(serverName, promise);
        }
        return promise;
    }
    touch(serverName, client) {
        const entry = this.pool.get(serverName);
        if (entry?.client === client) {
            entry.lastUsedAt = this.now();
        }
    }
    async evictClient(serverName, client) {
        const entry = this.pool.get(serverName);
        if (entry?.client !== client)
            return;
        this.pool.delete(serverName);
        await this.safeClose(serverName, client);
    }
    async safeClose(serverName, client) {
        try {
            await client.close();
        }
        catch (error) {
            this.logger.warn({ error }, `MCP: Error closing ${serverName}`);
        }
    }
    recordTools(newTools) {
        for (const tool of newTools) {
            const name = tool.definition.function.name;
            const idx = this.tools.findIndex((existing) => existing.definition.function.name === name);
            if (idx >= 0) {
                this.tools[idx] = tool;
            }
            else {
                this.tools.push(tool);
            }
        }
    }
    /**
     * One remote tool as an AgentTool. Built by hand rather than through
     * defineTool: a remote server's description is that server's text, not ours,
     * and must never be registered as authored text the injection screen would
     * subtract. The argument schema is permissive because the server validates
     * its own arguments.
     */
    buildPooledTool(serverName, spec) {
        const fullName = mcpToolName(serverName, spec.name);
        return {
            // A server only tells us whether a call changes anything through the
            // readOnlyHint annotation. Without it, nothing here can work it out, so
            // the tool is a write and asks before it runs.
            kind: spec.readOnlyHint === true ? 'read' : 'write',
            schema: z.record(z.string(), z.unknown()),
            definition: {
                type: 'function',
                function: {
                    name: fullName,
                    description: `[MCP:${serverName}] ${spec.description ?? ''}`,
                    parameters: { properties: {}, ...spec.inputSchema },
                },
            },
            execute: async (args) => {
                const client = await this.getClient(serverName);
                let result;
                try {
                    result = await client.callTool({
                        name: spec.name,
                        arguments: (args ?? {}),
                    });
                }
                catch (error) {
                    await this.evictClient(serverName, client);
                    throw error;
                }
                this.touch(serverName, client);
                const output = formatToolOutput(result.content);
                if (result.isError === true)
                    throw new Error(output);
                return output;
            },
        };
    }
}
//# sourceMappingURL=manager.js.map