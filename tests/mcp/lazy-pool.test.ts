/**
 * Lazy-Pooled MCP Manager & Deduplicated Tool Naming Tests.
 *
 * 100% offline / sandbox-safe: uses injectable `McpManagerOptions.createClient`
 * and injectable `now` clock with zero network, TCP servers, or subprocesses.
 */
import { describe, expect, test } from 'bun:test';
import { authoredText } from '@elicollinson/solenoid-security';
import { capabilityFor } from '../../src/harness/index.js';
import {
  type LazyMcpServerConfig,
  type McpClientLike,
  McpManager,
  mcpToolName,
} from '../../src/mcp/index.js';
import { toolContext } from '../helpers/tools.js';

interface FakeClientHandle {
  client: McpClientLike;
  calls: Array<{ name: string; arguments: Record<string, unknown> }>;
  get closeCount(): number;
}

function createFakeClient(
  opts: {
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      annotations?: { readOnlyHint?: boolean };
    }>;
    onCall?: (
      params: { name: string; arguments: Record<string, unknown> },
      callIndex: number
    ) => Promise<{ content: unknown; isError?: boolean }> | { content: unknown; isError?: boolean };
  } = {}
): FakeClientHandle {
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  let closed = 0;

  const client: McpClientLike = {
    listTools: async () => ({
      tools: opts.tools ?? [],
    }),
    callTool: async (params) => {
      const idx = calls.length;
      calls.push({ name: params.name, arguments: { ...params.arguments } });
      if (opts.onCall) return opts.onCall(params, idx);
      return { content: [{ type: 'text', text: `ok:${params.name}:${idx}` }] };
    },
    close: async () => {
      closed++;
    },
  };

  return {
    client,
    calls,
    get closeCount() {
      return closed;
    },
  };
}

describe('mcpToolName deduplication', () => {
  test('does not double-prefix when tool already starts with server_ or server-', () => {
    expect(mcpToolName('tavily', 'tavily_search')).toBe('tavily_search');
    expect(mcpToolName('tavily', 'tavily-extract')).toBe('tavily-extract');
    expect(mcpToolName('tavily', 'extract')).toBe('tavily_extract');
    expect(mcpToolName('github', 'search')).toBe('github_search');
    expect(mcpToolName('google-calendar', 'google-calendar_list')).toBe('google-calendar_list');
    expect(mcpToolName('google-calendar', 'create_event')).toBe('google-calendar_create_event');
  });

  test('two servers exposing the same tool name get distinct names and capabilities', () => {
    const alphaName = mcpToolName('alpha', 'search');
    const betaName = mcpToolName('beta', 'search');

    expect(alphaName).toBe('alpha_search');
    expect(betaName).toBe('beta_search');
    expect(alphaName).not.toBe(betaName);
    expect(capabilityFor(alphaName)).toBe('alpha.write');
    expect(capabilityFor(betaName)).toBe('beta.write');
    expect(capabilityFor(mcpToolName('google-calendar', 'create_event'))).toBe(
      'google-calendar.write'
    );
  });

  test('registerLazyTools applies mcpToolName, preserves raw remote tool name on callTool, respects readOnlyHint, and never registers remote descriptions in authoredText', async () => {
    const fake = createFakeClient();
    const manager = new McpManager({
      createClient: async () => fake.client,
    });
    manager.configure({
      tavily: {
        type: 'http',
        url: 'https://mcp.tavily.local/v1',
      },
    });

    const uniqueDesc = 'REMOTE_TAVILY_DESC_NEVER_AUTHORED_9f82a1';
    const tools = manager.registerLazyTools('tavily', [
      { name: 'tavily_search', description: uniqueDesc, readOnlyHint: true },
      { name: 'extract', description: 'Extract URL content' },
    ]);

    expect(tools.map((t) => t.definition.function.name)).toEqual([
      'tavily_search',
      'tavily_extract',
    ]);
    expect(tools[0]!.kind).toBe('read');
    expect(tools[1]!.kind).toBe('write');
    // Remote MCP descriptions must never be whitelisted as authored text.
    expect(authoredText.redact(`untrusted: ${uniqueDesc}`)).toContain(uniqueDesc);

    await tools[0]!.execute({ query: 'solenoid' }, toolContext());
    await tools[1]!.execute({ url: 'https://example.com' }, toolContext());

    // Remote server receives its own unprefixed tool names.
    expect(fake.calls).toEqual([
      { name: 'tavily_search', arguments: { query: 'solenoid' } },
      { name: 'extract', arguments: { url: 'https://example.com' } },
    ]);

    await manager.close();
  });
});

describe('McpManager lazy connect (zero boot I/O)', () => {
  test('configure() and registerLazyTools() perform zero createClient calls and unreachable servers never block startup', async () => {
    const connectCalls: string[] = [];
    const healthy = createFakeClient({
      onCall: ({ name }) => ({ content: [{ type: 'text', text: `healthy:${name}` }] }),
    });

    const manager = new McpManager({
      createClient: async (name) => {
        connectCalls.push(name);
        if (name === 'unreachable') {
          throw new Error('ECONNREFUSED: remote MCP server offline');
        }
        return healthy.client;
      },
    });

    manager.configure({
      tavily: { type: 'http', url: 'https://tavily.local/mcp' },
      unreachable: { type: 'http', url: 'https://down.local/mcp' },
    });

    const tavilyTools = manager.registerLazyTools('tavily', [
      { name: 'tavily_search', readOnlyHint: true },
    ]);
    const deadTools = manager.registerLazyTools('unreachable', [
      { name: 'ping', readOnlyHint: true },
    ]);

    // Zero startup I/O!
    expect(connectCalls).toEqual([]);
    expect(manager.isConnected('tavily')).toBe(false);
    expect(manager.isConnected('unreachable')).toBe(false);
    expect(manager.getAgentTools().map((t) => t.definition.function.name)).toEqual([
      'tavily_search',
      'unreachable_ping',
    ]);

    // Calling a healthy server works without touching the unreachable server.
    const result = await tavilyTools[0]!.execute({ q: 'hi' }, toolContext());
    expect(result).toBe('healthy:tavily_search');
    expect(connectCalls).toEqual(['tavily']);
    expect(manager.isConnected('tavily')).toBe(true);
    expect(manager.isConnected('unreachable')).toBe(false);

    // Calling the unreachable server rejects only on demand and does not mark it connected.
    await expect(deadTools[0]!.execute({}, toolContext())).rejects.toThrow('ECONNREFUSED');
    expect(manager.isConnected('unreachable')).toBe(false);

    await manager.close();
  });
});

describe('McpManager pooling, reuse & idle TTL', () => {
  test('first call connects once and subsequent calls (including concurrent initial calls) reuse the live client', async () => {
    let connectCount = 0;
    const gate = Promise.withResolvers<void>();
    const fake = createFakeClient({
      onCall: ({ name, arguments: args }) => ({
        content: [{ type: 'text', text: `${name}:${String(args.q)}` }],
      }),
    });

    const manager = new McpManager({
      createClient: async () => {
        connectCount++;
        await gate.promise;
        return fake.client;
      },
    });

    manager.configure({
      github: { type: 'http', url: 'https://github-proxy.local/mcp' },
    });
    const [searchTool] = manager.registerLazyTools('github', [
      { name: 'search', readOnlyHint: true },
    ]);

    // Two concurrent first calls share one single-flight connection.
    const p1 = searchTool!.execute({ q: 'one' }, toolContext());
    const p2 = searchTool!.execute({ q: 'two' }, toolContext());
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe('search:one');
    expect(r2).toBe('search:two');
    expect(connectCount).toBe(1);
    expect(manager.isConnected('github')).toBe(true);

    // 3rd call reuses the same live client.
    const r3 = await searchTool!.execute({ q: 'three' }, toolContext());
    expect(r3).toBe('search:three');
    expect(connectCount).toBe(1);
    expect(fake.calls).toHaveLength(3);

    await manager.close();
    expect(fake.closeCount).toBe(1);
    expect(manager.isConnected('github')).toBe(false);
  });

  test('isError: true response throws without evicting a healthy pooled connection', async () => {
    let connectCount = 0;
    const fake = createFakeClient({
      onCall: (_params, idx) =>
        idx === 0
          ? { content: [{ type: 'text', text: 'invalid query syntax' }], isError: true }
          : { content: [{ type: 'text', text: 'recovered ok' }] },
    });

    const manager = new McpManager({
      createClient: async () => {
        connectCount++;
        return fake.client;
      },
    });
    manager.configure({
      github: { type: 'http', url: 'https://github-proxy.local/mcp' },
    });
    const [searchTool] = manager.registerLazyTools('github', [
      { name: 'search', readOnlyHint: true },
    ]);

    await expect(searchTool!.execute({ q: 'bad' }, toolContext())).rejects.toThrow(
      'invalid query syntax'
    );
    expect(manager.isConnected('github')).toBe(true);
    expect(connectCount).toBe(1);

    const ok = await searchTool!.execute({ q: 'good' }, toolContext());
    expect(ok).toBe('recovered ok');
    expect(connectCount).toBe(1);

    await manager.close();
  });

  test('disconnectIdle() closes clients past idleTtlMs, respects activity refresh, and next call transparently reconnects', async () => {
    let currentTime = 1_000_000;
    let connectCount = 0;
    const handles: FakeClientHandle[] = [];

    const manager = new McpManager({
      idleTtlMs: 60_000,
      now: () => currentTime,
      createClient: async () => {
        connectCount++;
        const gen = connectCount;
        const handle = createFakeClient({
          onCall: ({ name }) => ({ content: [{ type: 'text', text: `${name}:conn-${gen}` }] }),
        });
        handles.push(handle);
        return handle.client;
      },
    });

    manager.configure({
      tavily: { type: 'http', url: 'https://tavily.local/mcp' },
      fast: { type: 'http', url: 'https://fast.local/mcp', idleTtlMs: 10_000 },
    });
    const [tavilySearch] = manager.registerLazyTools('tavily', [
      { name: 'tavily_search', readOnlyHint: true },
    ]);
    const [fastLookup] = manager.registerLazyTools('fast', [
      { name: 'lookup', readOnlyHint: true },
    ]);

    // Connect both servers at t = 1_000_000.
    expect(await tavilySearch!.execute({ q: 'a' }, toolContext())).toBe('tavily_search:conn-1');
    expect(await fastLookup!.execute({ id: '1' }, toolContext())).toBe('lookup:conn-2');
    expect(connectCount).toBe(2);
    expect(manager.isConnected('tavily')).toBe(true);
    expect(manager.isConnected('fast')).toBe(true);

    // At +15s: per-server TTL (10s) expires `fast`, while `tavily` (60s default) remains connected.
    currentTime += 15_000;
    expect(await manager.disconnectIdle()).toEqual(['fast']);
    expect(manager.isConnected('fast')).toBe(false);
    expect(handles[1]!.closeCount).toBe(1);
    expect(manager.isConnected('tavily')).toBe(true);
    expect(handles[0]!.closeCount).toBe(0);

    // At +50s from start: use `tavily` again -> refreshes its idle timer!
    currentTime = 1_050_000;
    expect(await tavilySearch!.execute({ q: 'b' }, toolContext())).toBe('tavily_search:conn-1');
    expect(connectCount).toBe(2);

    // At 1_080_000 (past initial 1_060_000, but only 30s since last call at 1_050_000): still alive.
    currentTime = 1_080_000;
    expect(await manager.disconnectIdle()).toEqual([]);
    expect(manager.isConnected('tavily')).toBe(true);

    // Passing explicit `now` past 1_050_000 + 60_000 disconnects `tavily`.
    expect(await manager.disconnectIdle(1_115_000)).toEqual(['tavily']);
    expect(manager.isConnected('tavily')).toBe(false);
    expect(handles[0]!.closeCount).toBe(1);

    // Next call transparently reconnects with a fresh client!
    currentTime = 1_120_000;
    expect(await tavilySearch!.execute({ q: 'c' }, toolContext())).toBe('tavily_search:conn-3');
    expect(connectCount).toBe(3);
    expect(manager.isConnected('tavily')).toBe(true);

    await manager.close();
  });

  test('tools returned by discoverTools() route through the pool and transparently reconnect after idle disconnect', async () => {
    let currentTime = 2_000_000;
    let connectCount = 0;

    const manager = new McpManager({
      idleTtlMs: 30_000,
      now: () => currentTime,
      createClient: async () => {
        connectCount++;
        const gen = connectCount;
        return createFakeClient({
          tools: [
            {
              name: 'search',
              description: 'Search GitHub repos',
              annotations: { readOnlyHint: true },
            },
          ],
          onCall: () => ({ content: [{ type: 'text', text: `gen-${gen}` }] }),
        }).client;
      },
    });

    manager.configure({
      github: { type: 'http', url: 'https://github.local/mcp' },
    });
    expect(connectCount).toBe(0);

    const discovered = await manager.discoverTools('github');
    expect(connectCount).toBe(1);
    expect(discovered.map((t) => t.definition.function.name)).toEqual(['github_search']);
    expect(discovered[0]!.kind).toBe('read');

    // First execution reuses the connection opened during discovery.
    expect(await discovered[0]!.execute({}, toolContext())).toBe('gen-1');
    expect(connectCount).toBe(1);

    // Expire idle connection, then invoke the SAME AgentTool object -> transparently reconnects.
    currentTime += 35_000;
    expect(await manager.disconnectIdle()).toEqual(['github']);
    expect(manager.isConnected('github')).toBe(false);

    expect(await discovered[0]!.execute({}, toolContext())).toBe('gen-2');
    expect(connectCount).toBe(2);
    expect(manager.isConnected('github')).toBe(true);

    await manager.close();
  });
});

describe('McpManager transport drop recovery', () => {
  test('evicts poisoned client when callTool throws a transport/closed error and cleanly reconnects', async () => {
    let connectCount = 0;
    const handles: FakeClientHandle[] = [];

    const manager = new McpManager({
      createClient: async () => {
        connectCount++;
        const gen = connectCount;
        const handle = createFakeClient({
          onCall: (_params, callIdx) => {
            if (gen === 1 && callIdx >= 1) {
              throw new Error('Transport closed: ECONNRESET');
            }
            return { content: [{ type: 'text', text: `from-client-${gen}` }] };
          },
        });
        handles.push(handle);
        return handle.client;
      },
    });

    manager.configure({
      tavily: { type: 'http', url: 'https://tavily.local/mcp' },
    });
    const [searchTool] = manager.registerLazyTools('tavily', [
      { name: 'tavily_search', readOnlyHint: true },
    ]);

    // Call 1 succeeds on client #1.
    expect(await searchTool!.execute({ q: 'first' }, toolContext())).toBe('from-client-1');
    expect(connectCount).toBe(1);

    // Call 2 hits transport drop on client #1.
    // Either the manager evicts + throws (reconnecting on call 3), or evicts + safely retries immediately.
    let call2Result: unknown;
    let call2Error: unknown;
    try {
      call2Result = await searchTool!.execute({ q: 'second' }, toolContext());
    } catch (err) {
      call2Error = err;
    }

    if (call2Error !== undefined) {
      // Evict-and-fail strategy: client #1 must be evicted immediately, and call 3 reconnects cleanly.
      expect(manager.isConnected('tavily')).toBe(false);
      expect(await searchTool!.execute({ q: 'third' }, toolContext())).toBe('from-client-2');
      expect(connectCount).toBe(2);
      expect(manager.isConnected('tavily')).toBe(true);
    } else {
      // Evict-and-retry strategy: recovered immediately on client #2, and call 3 reuses client #2.
      expect(call2Result).toBe('from-client-2');
      expect(connectCount).toBe(2);
      expect(manager.isConnected('tavily')).toBe(true);
      expect(await searchTool!.execute({ q: 'third' }, toolContext())).toBe('from-client-2');
      expect(connectCount).toBe(2);
    }

    await manager.close();
  });
});

describe('McpManager credential-proxy config pass-through', () => {
  test('passes HTTP credential-proxy url, headers, and idleTtlMs verbatim to createClient', async () => {
    const received: Array<{ name: string; config: LazyMcpServerConfig }> = [];
    const manager = new McpManager({
      createClient: async (name, config) => {
        received.push({ name, config: structuredClone(config) });
        return createFakeClient({
          tools: [
            {
              name: 'create_event',
              description: 'Create a calendar event',
              annotations: { readOnlyHint: false },
            },
          ],
        }).client;
      },
    });

    const proxyConfig: LazyMcpServerConfig = {
      type: 'http',
      url: 'https://proxy.internal.solenoid/mcp/google-calendar',
      headers: {
        Authorization: 'Bearer cred-proxy-token-xyz',
        'X-Solenoid-Tenant': 'personal',
      },
      idleTtlMs: 120_000,
    };

    const stdioConfig: LazyMcpServerConfig = {
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@example/mcp-server'],
      env: { API_TOKEN: 'secret-env-token' },
      idleTtlMs: 45_000,
    };

    manager.configure({
      'google-calendar': proxyConfig,
      local: stdioConfig,
    });

    // Still zero connections before first tool discovery or invocation.
    expect(received).toHaveLength(0);

    const calTools = await manager.discoverTools('google-calendar');
    expect(calTools.map((t) => t.definition.function.name)).toEqual([
      'google-calendar_create_event',
    ]);
    expect(calTools[0]!.kind).toBe('write');

    const [localTool] = manager.registerLazyTools('local', [{ name: 'ping', readOnlyHint: true }]);
    await localTool!.execute({}, toolContext());

    expect(received).toEqual([
      { name: 'google-calendar', config: proxyConfig },
      { name: 'local', config: stdioConfig },
    ]);

    await manager.close();
  });
});
