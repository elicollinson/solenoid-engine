import { renderChartTool } from './chart.js';
import { createWebSearchTool, readWebpageTool } from './web.js';
export * from './brave-search.js';
export * from './chart.js';
export * from './web-reader.js';
export * from './web.js';
export function builtinTools(options) {
    return [
        ...(options.searchApiKey ? [createWebSearchTool(options.searchApiKey)] : []),
        readWebpageTool,
        renderChartTool,
    ];
}
//# sourceMappingURL=index.js.map