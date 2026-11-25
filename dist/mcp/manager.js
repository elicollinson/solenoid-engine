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
/**
 * Deduplicated MCP tool naming:
 * - If `toolName` already starts with `${serverName}_` or `${serverName}-`, returns `toolName` unchanged.
 * - Otherwise returns `${serverName}_${toolName}`.
 */
export function mcpToolName(_serverName, _toolName) {
    throw new Error('Not implemented: mcpToolName');
}
export class McpManager {
    clients = [];
    tools = [];
    constructor(_options = {}) { }
    /** Register server configs for lazy on-demand connection (zero boot I/O). */
    configure(_servers) {
        throw new Error('Not implemented: McpManager.configure');
    }
    /** Create lazy AgentTools for a server whose specs are known upfront (connects on first call). */
    registerLazyTools(_serverName, _specs) {
        throw new Error('Not implemented: McpManager.registerLazyTools');
    }
    /** Lazily connect to a configured server and discover its tools. */
    discoverTools(_serverName) {
        return Promise.reject(new Error('Not implemented: McpManager.discoverTools'));
    }
    /** Whether a configured server currently has an active pooled connection. */
    isConnected(_serverName) {
        throw new Error('Not implemented: McpManager.isConnected');
    }
    /** Close any pooled server connections idle past their TTL. Returns disconnected server names. */
    disconnectIdle(_now) {
        return Promise.reject(new Error('Not implemented: McpManager.disconnectIdle'));
    }
    /** Connect to every configured server, concurrently. Returns the names that failed. */
    async initialize(servers) {
        const entries = Object.entries(servers);
        const results = await Promise.allSettled(entries.map(([name, config]) => this.connectServer(name, config)));
        const failures = [];
        results.forEach((result, i) => {
            if (result.status === 'fulfilled')
                return;
            const name = entries[i][0];
            failures.push(name);
            serverLogger.warn({ error: String(result.reason) }, `MCP: Failed to connect to ${name}`);
        });
        return failures;
    }
    async connectServer(name, config) {
        const client = new Client({
            name: `solenoid-${name}`,
            version: '2.0.0',
        });
        const transport = config.type === 'http'
            ? new StreamableHTTPClientTransport(new URL(config.url), {
                requestInit: { headers: config.headers },
            })
            : new StdioClientTransport({ command: config.command, args: config.args, env: config.env });
        await client.connect(transport);
        this.clients.push({ name, client });
        const { tools } = await client.listTools();
        for (const tool of tools) {
            this.tools.push(mcpTool(client, name, tool));
        }
        serverLogger.info({ server: name, tools: tools.length }, `MCP: Connected to ${name} with ${tools.length} tools`);
    }
    /** Every discovered tool, in server order. */
    getAgentTools() {
        return [...this.tools];
    }
    async close() {
        await Promise.all(this.clients.map(async ({ name, client }) => {
            try {
                await client.close();
            }
            catch (error) {
                serverLogger.warn({ error }, `MCP: Error closing ${name}`);
            }
        }));
        this.clients = [];
        this.tools = [];
    }
}
/**
 * One remote tool as an AgentTool. Built by hand rather than through
 * defineTool: a remote server's description is that server's text, not ours,
 * and must never be registered as authored text the injection screen would
 * subtract. The argument schema is permissive because the server validates
 * its own arguments.
 */
function mcpTool(client, serverName, tool) {
    const fullName = `${serverName}_${tool.name}`;
    return {
        // A server only tells us whether a call changes anything through the
        // readOnlyHint annotation. Without it, nothing here can work it out, so
        // the tool is a write and asks before it runs.
        kind: tool.annotations?.readOnlyHint === true ? 'read' : 'write',
        schema: z.record(z.string(), z.unknown()),
        definition: {
            type: 'function',
            function: {
                name: fullName,
                description: `[MCP:${serverName}] ${tool.description ?? ''}`,
                parameters: { properties: {}, ...tool.inputSchema },
            },
        },
        execute: async (args) => {
            const result = await client.callTool({
                name: tool.name,
                arguments: args,
            });
            const content = result.content;
            const output = content
                .filter((c) => c.type === 'text' && typeof c.text === 'string')
                .map((c) => c.text)
                .join('\n') || JSON.stringify(result.content);
            if (result.isError === true)
                throw new Error(output);
            return output;
        },
    };
}
//# sourceMappingURL=manager.js.map