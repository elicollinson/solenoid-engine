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
export declare function mcpToolName(_serverName: string, _toolName: string): string;
export declare class McpManager {
    private clients;
    private tools;
    constructor(_options?: McpManagerOptions);
    /** Register server configs for lazy on-demand connection (zero boot I/O). */
    configure(_servers: Record<string, LazyMcpServerConfig>): void;
    /** Create lazy AgentTools for a server whose specs are known upfront (connects on first call). */
    registerLazyTools(_serverName: string, _specs: readonly McpToolSpec[]): AgentTool[];
    /** Lazily connect to a configured server and discover its tools. */
    discoverTools(_serverName: string): Promise<AgentTool[]>;
    /** Whether a configured server currently has an active pooled connection. */
    isConnected(_serverName: string): boolean;
    /** Close any pooled server connections idle past their TTL. Returns disconnected server names. */
    disconnectIdle(_now?: number): Promise<string[]>;
    /** Connect to every configured server, concurrently. Returns the names that failed. */
    initialize(servers: Record<string, McpServer>): Promise<string[]>;
    private connectServer;
    /** Every discovered tool, in server order. */
    getAgentTools(): AgentTool[];
    close(): Promise<void>;
}
//# sourceMappingURL=manager.d.ts.map