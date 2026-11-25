/**
 * Chart Tool
 *
 * render_chart draws a terminal chart in the chat. A display tool: it turns
 * the model's arguments into `solenoid.chart` content (../display/chart.ts),
 * which reaches the person as an AG-UI activity, and the model is told only
 * that it was shown.
 *
 * Data arrays are JSON strings rather than nested arrays, the shape every
 * backend's tool calling handled reliably.
 */
import { z } from 'zod';
export declare const renderChartTool: import("../core/tools.js").AgentTool<z.ZodObject<{
    chartType: z.ZodEnum<{
        bar: "bar";
        stackedBar: "stackedBar";
        line: "line";
        sparkline: "sparkline";
    }>;
    title: z.ZodOptional<z.ZodString>;
    barData: z.ZodOptional<z.ZodString>;
    barSort: z.ZodOptional<z.ZodEnum<{
        none: "none";
        asc: "asc";
        desc: "desc";
    }>>;
    barShowValue: z.ZodOptional<z.ZodEnum<{
        none: "none";
        right: "right";
        inside: "inside";
    }>>;
    stackedData: z.ZodOptional<z.ZodString>;
    stackedMode: z.ZodOptional<z.ZodEnum<{
        percentage: "percentage";
        absolute: "absolute";
    }>>;
    lineSeries: z.ZodOptional<z.ZodString>;
    lineHeight: z.ZodOptional<z.ZodString>;
    lineXLabels: z.ZodOptional<z.ZodString>;
    sparklineData: z.ZodOptional<z.ZodString>;
    sparklineColor: z.ZodOptional<z.ZodEnum<{
        red: "red";
        blue: "blue";
        green: "green";
    }>>;
    sparklineMode: z.ZodOptional<z.ZodEnum<{
        block: "block";
        braille: "braille";
    }>>;
    width: z.ZodOptional<z.ZodString>;
}, z.core.$strip>>;
//# sourceMappingURL=chart.d.ts.map