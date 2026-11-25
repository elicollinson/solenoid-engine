import type { McpServer } from '../config/schema.js';
import type { AgentLogger, AgentTool } from '../core/index.js';
export type LazyMcpServerConfig = McpServer & {
    /** Idle disconnect TTL in milliseconds (defaults to 5 minutes). */
    idleTtlMs?: number;
};
export interface McpToolSpec {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    readOnlyHint?: boolean;
}
export interface McpClientLike {
    listTools(): Promise<{
        tools: Array<{
            name: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
            annotations?: {
                readOnlyHint?: boolean;
            };
        }>;
    }>;
    callTool(params: {
        name: string;
        arguments: Record<string, unknown>;
    }): Promise<{
        content: unknown;
        isError?: boolean;
    }>;
    close(): Promise<void>;
}
export interface McpManagerOptions {
    /** Default idle TTL for lazy-pooled servers (ms). */
    idleTtlMs?: number;
    /** Injectable client factory for deterministic unit tests. */
    createClient?: (name: string, config: LazyMcpServerConfig) => Promise<McpClientLike>;
    /** Clock function for testing idle TTL expiry deterministically. */
    now?: () => number;
    logger?: AgentLogger;
}
/**
 * Deduplicated MCP tool naming:
 * - If `toolName` already starts with `${serverName}_` or `${serverName}-`, returns `toolName` unchanged.
 * - Otherwise returns `${serverName}_${toolName}`.
 */
export declare function mcpToolName(serverName: string, toolName: string): string;
export declare class McpManager {
    private readonly defaultIdleTtlMs;
    private readonly createClient;
    private readonly now;
    private readonly logger;
    private readonly configs;
    private readonly pool;
    private readonly inflight;
    private tools;
    private generation;
    constructor(options?: McpManagerOptions);
    /** Register server configs for lazy on-demand connection (zero boot I/O). */
    configure(servers: Record<string, LazyMcpServerConfig>): void;
    /** Create lazy AgentTools for a server whose specs are known upfront (connects on first call). */
    registerLazyTools(serverName: string, specs: readonly McpToolSpec[]): AgentTool[];
    /** Lazily connect to a configured server and discover its tools. */
    discoverTools(serverName: string): Promise<AgentTool[]>;
    /** Whether a configured server currently has an active pooled connection. */
    isConnected(serverName: string): boolean;
    /** Close any pooled server connections idle past their TTL. Returns disconnected server names. */
    disconnectIdle(now?: number): Promise<string[]>;
    /** Connect to every configured server, concurrently. Returns the names that failed. */
    initialize(servers: Record<string, LazyMcpServerConfig>): Promise<string[]>;
    /** Every registered or discovered tool, in registration order. */
    getAgentTools(): AgentTool[];
    close(): Promise<void>;
    private fetchServerTools;
    private getClient;
    private connectSingleFlight;
    private touch;
    private evictClient;
    private safeClose;
    private recordTools;
    /**
     * One remote tool as an AgentTool. Built by hand rather than through
     * defineTool: a remote server's description is that server's text, not ours,
     * and must never be registered as authored text the injection screen would
     * subtract. The argument schema is permissive because the server validates
     * its own arguments.
     */
    private buildPooledTool;
}
//# sourceMappingURL=manager.d.ts.map