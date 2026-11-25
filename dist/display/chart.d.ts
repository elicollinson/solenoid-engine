/**
 * Chart Component
 *
 * The content of a `solenoid.chart` display: one of four chart types, as a
 * zod schema every surface validates against before drawing. render_chart
 * (../tools/chart.ts) builds it from the model's arguments with
 * parseChartArgs, whose data arrays arrive as JSON strings.
 */
import { z } from 'zod';
declare const BarChartSchema: z.ZodObject<{
    chartType: z.ZodLiteral<"bar">;
    title: z.ZodOptional<z.ZodString>;
    data: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        value: z.ZodNumber;
        color: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    sort: z.ZodOptional<z.ZodEnum<{
        none: "none";
        asc: "asc";
        desc: "desc";
    }>>;
    showValue: z.ZodOptional<z.ZodEnum<{
        none: "none";
        right: "right";
        inside: "inside";
    }>>;
    width: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
declare const StackedBarChartSchema: z.ZodObject<{
    chartType: z.ZodLiteral<"stackedBar">;
    title: z.ZodOptional<z.ZodString>;
    data: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        value: z.ZodNumber;
        color: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    mode: z.ZodOptional<z.ZodEnum<{
        percentage: "percentage";
        absolute: "absolute";
    }>>;
    showLabels: z.ZodOptional<z.ZodBoolean>;
    showValues: z.ZodOptional<z.ZodBoolean>;
    width: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
declare const LineGraphSchema: z.ZodObject<{
    chartType: z.ZodLiteral<"line">;
    title: z.ZodOptional<z.ZodString>;
    series: z.ZodArray<z.ZodObject<{
        label: z.ZodOptional<z.ZodString>;
        data: z.ZodArray<z.ZodNumber>;
        color: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    height: z.ZodOptional<z.ZodNumber>;
    width: z.ZodOptional<z.ZodNumber>;
    showYAxis: z.ZodOptional<z.ZodBoolean>;
    xLabels: z.ZodOptional<z.ZodArray<z.ZodString>>;
    yDomain: z.ZodOptional<z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>>;
}, z.core.$strip>;
declare const SparklineSchema: z.ZodObject<{
    chartType: z.ZodLiteral<"sparkline">;
    title: z.ZodOptional<z.ZodString>;
    data: z.ZodArray<z.ZodNumber>;
    colorScheme: z.ZodOptional<z.ZodEnum<{
        red: "red";
        blue: "blue";
        green: "green";
    }>>;
    mode: z.ZodOptional<z.ZodEnum<{
        block: "block";
        braille: "braille";
    }>>;
    threshold: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
export declare const ChartContentSchema: z.ZodDiscriminatedUnion<[z.ZodObject<{
    chartType: z.ZodLiteral<"bar">;
    title: z.ZodOptional<z.ZodString>;
    data: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        value: z.ZodNumber;
        color: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    sort: z.ZodOptional<z.ZodEnum<{
        none: "none";
        asc: "asc";
        desc: "desc";
    }>>;
    showValue: z.ZodOptional<z.ZodEnum<{
        none: "none";
        right: "right";
        inside: "inside";
    }>>;
    width: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>, z.ZodObject<{
    chartType: z.ZodLiteral<"stackedBar">;
    title: z.ZodOptional<z.ZodString>;
    data: z.ZodArray<z.ZodObject<{
        label: z.ZodString;
        value: z.ZodNumber;
        color: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    mode: z.ZodOptional<z.ZodEnum<{
        percentage: "percentage";
        absolute: "absolute";
    }>>;
    showLabels: z.ZodOptional<z.ZodBoolean>;
    showValues: z.ZodOptional<z.ZodBoolean>;
    width: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>, z.ZodObject<{
    chartType: z.ZodLiteral<"line">;
    title: z.ZodOptional<z.ZodString>;
    series: z.ZodArray<z.ZodObject<{
        label: z.ZodOptional<z.ZodString>;
        data: z.ZodArray<z.ZodNumber>;
        color: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    height: z.ZodOptional<z.ZodNumber>;
    width: z.ZodOptional<z.ZodNumber>;
    showYAxis: z.ZodOptional<z.ZodBoolean>;
    xLabels: z.ZodOptional<z.ZodArray<z.ZodString>>;
    yDomain: z.ZodOptional<z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>>;
}, z.core.$strip>, z.ZodObject<{
    chartType: z.ZodLiteral<"sparkline">;
    title: z.ZodOptional<z.ZodString>;
    data: z.ZodArray<z.ZodNumber>;
    colorScheme: z.ZodOptional<z.ZodEnum<{
        red: "red";
        blue: "blue";
        green: "green";
    }>>;
    mode: z.ZodOptional<z.ZodEnum<{
        block: "block";
        braille: "braille";
    }>>;
    threshold: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>], "chartType">;
export type ChartContent = z.infer<typeof ChartContentSchema>;
export type BarChartConfig = z.infer<typeof BarChartSchema>;
export type StackedBarChartConfig = z.infer<typeof StackedBarChartSchema>;
export type LineGraphConfig = z.infer<typeof LineGraphSchema>;
export type SparklineConfig = z.infer<typeof SparklineSchema>;
/**
 * Parse render_chart arguments into chart content, or say what is wrong with
 * them in terms the model can act on.
 */
export declare function parseChartArgs(args: Record<string, unknown>): {
    success: boolean;
    config?: ChartContent;
    error?: string;
};
export {};
//# sourceMappingURL=chart.d.ts.map