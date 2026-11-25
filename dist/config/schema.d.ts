/**
 * Configuration Schema
 *
 * Zod validation schemas for app_settings.yaml: model providers and the
 * ordered route chain, the agent, injection screening, search, MCP servers,
 * and UI preferences.
 *
 * Unknown keys are stripped, so a settings file from the ADK era (models,
 * agent_prompts, ollama_host, embeddings) still loads; every new section has
 * a default.
 */
import { z } from 'zod';
export declare const PROVIDER_NAMES: readonly ["lmstudio", "openrouter", "omlx"];
export type ProviderName = (typeof PROVIDER_NAMES)[number];
export declare const DEFAULT_LMSTUDIO_MODEL = "google/gemma-4-26b-a4b";
export declare const DEFAULT_OPENROUTER_MODEL = "google/gemma-4-26b-a4b-it";
/**
 * When a request to the provider counts as stalled. Only silence counts: a
 * model still streaming is never cut off, however slow. A stalled request
 * fails the attempt and the agent moves to the next route.
 */
export declare const StallConfigSchema: z.ZodPrefault<z.ZodObject<{
    first_byte_ms: z.ZodDefault<z.ZodNumber>;
    idle_ms: z.ZodDefault<z.ZodNumber>;
}, z.core.$strip>>;
export declare const ProviderConfigSchema: z.ZodObject<{
    base_url: z.ZodURL;
    api_key: z.ZodOptional<z.ZodString>;
    stall: z.ZodPrefault<z.ZodObject<{
        first_byte_ms: z.ZodDefault<z.ZodNumber>;
        idle_ms: z.ZodDefault<z.ZodNumber>;
    }, z.core.$strip>>;
}, z.core.$strip>;
export declare const ProvidersConfigSchema: z.ZodPrefault<z.ZodObject<{
    lmstudio: z.ZodPrefault<z.ZodObject<{
        base_url: z.ZodURL;
        api_key: z.ZodOptional<z.ZodString>;
        stall: z.ZodPrefault<z.ZodObject<{
            first_byte_ms: z.ZodDefault<z.ZodNumber>;
            idle_ms: z.ZodDefault<z.ZodNumber>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
    openrouter: z.ZodPrefault<z.ZodObject<{
        base_url: z.ZodURL;
        api_key: z.ZodOptional<z.ZodString>;
        stall: z.ZodPrefault<z.ZodObject<{
            first_byte_ms: z.ZodDefault<z.ZodNumber>;
            idle_ms: z.ZodDefault<z.ZodNumber>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
    omlx: z.ZodPrefault<z.ZodObject<{
        base_url: z.ZodURL;
        api_key: z.ZodOptional<z.ZodString>;
        stall: z.ZodPrefault<z.ZodObject<{
            first_byte_ms: z.ZodDefault<z.ZodNumber>;
            idle_ms: z.ZodDefault<z.ZodNumber>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
}, z.core.$strip>>;
export declare const RouteConfigSchema: z.ZodObject<{
    provider: z.ZodEnum<{
        lmstudio: "lmstudio";
        openrouter: "openrouter";
        omlx: "omlx";
    }>;
    model: z.ZodString;
}, z.core.$strip>;
export declare const RoutesConfigSchema: z.ZodDefault<z.ZodArray<z.ZodObject<{
    provider: z.ZodEnum<{
        lmstudio: "lmstudio";
        openrouter: "openrouter";
        omlx: "omlx";
    }>;
    model: z.ZodString;
}, z.core.$strip>>>;
export declare const ThinkSchema: z.ZodUnion<readonly [z.ZodBoolean, z.ZodEnum<{
    low: "low";
    medium: "medium";
    high: "high";
}>]>;
export declare const AgentConfigSchema: z.ZodPrefault<z.ZodObject<{
    think: z.ZodDefault<z.ZodUnion<readonly [z.ZodBoolean, z.ZodEnum<{
        low: "low";
        medium: "medium";
        high: "high";
    }>]>>;
    max_turns: z.ZodDefault<z.ZodNumber>;
    system_prompt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>>;
export declare const ScreeningConfigSchema: z.ZodPrefault<z.ZodObject<{
    enabled: z.ZodDefault<z.ZodBoolean>;
    provider: z.ZodDefault<z.ZodEnum<{
        lmstudio: "lmstudio";
        openrouter: "openrouter";
        omlx: "omlx";
    }>>;
    model: z.ZodDefault<z.ZodString>;
    threshold: z.ZodDefault<z.ZodNumber>;
}, z.core.$strip>>;
export declare const SearchConfigSchema: z.ZodPrefault<z.ZodObject<{
    provider: z.ZodDefault<z.ZodEnum<{
        none: "none";
        brave: "brave";
    }>>;
    brave_search_api_key: z.ZodOptional<z.ZodString>;
}, z.core.$strip>>;
export declare const McpStdioServerSchema: z.ZodObject<{
    type: z.ZodDefault<z.ZodOptional<z.ZodLiteral<"stdio">>>;
    command: z.ZodString;
    args: z.ZodDefault<z.ZodArray<z.ZodString>>;
    env: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
}, z.core.$strip>;
export declare const McpHttpServerSchema: z.ZodObject<{
    type: z.ZodLiteral<"http">;
    url: z.ZodURL;
    headers: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
}, z.core.$strip>;
export declare const McpServerSchema: z.ZodUnion<readonly [z.ZodObject<{
    type: z.ZodDefault<z.ZodOptional<z.ZodLiteral<"stdio">>>;
    command: z.ZodString;
    args: z.ZodDefault<z.ZodArray<z.ZodString>>;
    env: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
}, z.core.$strip>, z.ZodObject<{
    type: z.ZodLiteral<"http">;
    url: z.ZodURL;
    headers: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
}, z.core.$strip>]>;
export declare const KeyboardConfigSchema: z.ZodPrefault<z.ZodObject<{
    interrupt: z.ZodDefault<z.ZodString>;
}, z.core.$strip>>;
export declare const DisplayConfigSchema: z.ZodPrefault<z.ZodObject<{
    show_reasoning: z.ZodDefault<z.ZodBoolean>;
}, z.core.$strip>>;
export declare const PERMISSION_MODES: readonly ["allow", "ask", "deny"];
export declare const ApprovalsConfigSchema: z.ZodPrefault<z.ZodObject<{
    rules: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodEnum<{
        allow: "allow";
        ask: "ask";
        deny: "deny";
    }>>>;
}, z.core.$strip>>;
export declare const DeviceConfigSchema: z.ZodPrefault<z.ZodObject<{
    id: z.ZodDefault<z.ZodString>;
    name: z.ZodDefault<z.ZodString>;
}, z.core.$strip>>;
export declare const SupabaseCheckpointConfigSchema: z.ZodPrefault<z.ZodObject<{
    url: z.ZodOptional<z.ZodURL>;
    api_key: z.ZodOptional<z.ZodString>;
    table_prefix: z.ZodDefault<z.ZodString>;
}, z.core.$strip>>;
export declare const CheckpointsConfigSchema: z.ZodPrefault<z.ZodObject<{
    enabled: z.ZodDefault<z.ZodBoolean>;
    sqlite_path: z.ZodOptional<z.ZodString>;
    supabase: z.ZodPrefault<z.ZodObject<{
        url: z.ZodOptional<z.ZodURL>;
        api_key: z.ZodOptional<z.ZodString>;
        table_prefix: z.ZodDefault<z.ZodString>;
    }, z.core.$strip>>;
}, z.core.$strip>>;
export declare const AppSettingsSchema: z.ZodObject<{
    providers: z.ZodPrefault<z.ZodObject<{
        lmstudio: z.ZodPrefault<z.ZodObject<{
            base_url: z.ZodURL;
            api_key: z.ZodOptional<z.ZodString>;
            stall: z.ZodPrefault<z.ZodObject<{
                first_byte_ms: z.ZodDefault<z.ZodNumber>;
                idle_ms: z.ZodDefault<z.ZodNumber>;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
        openrouter: z.ZodPrefault<z.ZodObject<{
            base_url: z.ZodURL;
            api_key: z.ZodOptional<z.ZodString>;
            stall: z.ZodPrefault<z.ZodObject<{
                first_byte_ms: z.ZodDefault<z.ZodNumber>;
                idle_ms: z.ZodDefault<z.ZodNumber>;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
        omlx: z.ZodPrefault<z.ZodObject<{
            base_url: z.ZodURL;
            api_key: z.ZodOptional<z.ZodString>;
            stall: z.ZodPrefault<z.ZodObject<{
                first_byte_ms: z.ZodDefault<z.ZodNumber>;
                idle_ms: z.ZodDefault<z.ZodNumber>;
            }, z.core.$strip>>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
    routes: z.ZodDefault<z.ZodArray<z.ZodObject<{
        provider: z.ZodEnum<{
            lmstudio: "lmstudio";
            openrouter: "openrouter";
            omlx: "omlx";
        }>;
        model: z.ZodString;
    }, z.core.$strip>>>;
    agent: z.ZodPrefault<z.ZodObject<{
        think: z.ZodDefault<z.ZodUnion<readonly [z.ZodBoolean, z.ZodEnum<{
            low: "low";
            medium: "medium";
            high: "high";
        }>]>>;
        max_turns: z.ZodDefault<z.ZodNumber>;
        system_prompt: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    screening: z.ZodPrefault<z.ZodObject<{
        enabled: z.ZodDefault<z.ZodBoolean>;
        provider: z.ZodDefault<z.ZodEnum<{
            lmstudio: "lmstudio";
            openrouter: "openrouter";
            omlx: "omlx";
        }>>;
        model: z.ZodDefault<z.ZodString>;
        threshold: z.ZodDefault<z.ZodNumber>;
    }, z.core.$strip>>;
    search: z.ZodPrefault<z.ZodObject<{
        provider: z.ZodDefault<z.ZodEnum<{
            none: "none";
            brave: "brave";
        }>>;
        brave_search_api_key: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    mcp_servers: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodUnion<readonly [z.ZodObject<{
        type: z.ZodDefault<z.ZodOptional<z.ZodLiteral<"stdio">>>;
        command: z.ZodString;
        args: z.ZodDefault<z.ZodArray<z.ZodString>>;
        env: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
    }, z.core.$strip>, z.ZodObject<{
        type: z.ZodLiteral<"http">;
        url: z.ZodURL;
        headers: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
    }, z.core.$strip>]>>>;
    keyboard: z.ZodPrefault<z.ZodObject<{
        interrupt: z.ZodDefault<z.ZodString>;
    }, z.core.$strip>>;
    display: z.ZodPrefault<z.ZodObject<{
        show_reasoning: z.ZodDefault<z.ZodBoolean>;
    }, z.core.$strip>>;
    approvals: z.ZodPrefault<z.ZodObject<{
        rules: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodEnum<{
            allow: "allow";
            ask: "ask";
            deny: "deny";
        }>>>;
    }, z.core.$strip>>;
    device: z.ZodPrefault<z.ZodObject<{
        id: z.ZodDefault<z.ZodString>;
        name: z.ZodDefault<z.ZodString>;
    }, z.core.$strip>>;
    checkpoints: z.ZodPrefault<z.ZodObject<{
        enabled: z.ZodDefault<z.ZodBoolean>;
        sqlite_path: z.ZodOptional<z.ZodString>;
        supabase: z.ZodPrefault<z.ZodObject<{
            url: z.ZodOptional<z.ZodURL>;
            api_key: z.ZodOptional<z.ZodString>;
            table_prefix: z.ZodDefault<z.ZodString>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;
export type ProvidersConfig = z.infer<typeof ProvidersConfigSchema>;
export type RouteConfig = z.infer<typeof RouteConfigSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type ScreeningConfig = z.infer<typeof ScreeningConfigSchema>;
export type SearchConfig = z.infer<typeof SearchConfigSchema>;
export type McpStdioServer = z.infer<typeof McpStdioServerSchema>;
export type McpHttpServer = z.infer<typeof McpHttpServerSchema>;
export type McpServer = z.infer<typeof McpServerSchema>;
export type KeyboardConfig = z.infer<typeof KeyboardConfigSchema>;
export type DisplayConfig = z.infer<typeof DisplayConfigSchema>;
export type DeviceConfig = z.infer<typeof DeviceConfigSchema>;
export type SupabaseCheckpointConfig = z.infer<typeof SupabaseCheckpointConfigSchema>;
export type CheckpointsConfig = z.infer<typeof CheckpointsConfigSchema>;
export type AppSettings = z.infer<typeof AppSettingsSchema>;
//# sourceMappingURL=schema.d.ts.map