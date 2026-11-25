/**
 * Web Tools
 *
 * universal_search (Brave Search) and read_webpage, as agent tools. Both
 * return text written by strangers, so both are reads and their output
 * passes the injection screen at the tool_output boundary.
 */
import { z } from 'zod';
/** Built per harness because it holds the Brave key; offered only when there is one. */
export declare function createWebSearchTool(apiKey: string): import("../core/tools.js").AgentTool<z.ZodObject<{
    query: z.ZodString;
}, z.core.$strip>>;
export declare const readWebpageTool: import("../core/tools.js").AgentTool<z.ZodObject<{
    url: z.ZodString;
}, z.core.$strip>>;
//# sourceMappingURL=web.d.ts.map