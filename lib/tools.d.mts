import type { JsonSchemaType, JSONValue } from "@modelcontextprotocol/server";

export type JsonSchema = JsonSchemaType & Record<string, JSONValue>;

type ObjectSchema = {
  type: "object";
  properties: Record<string, JsonSchema>;
  required: string[];
};

export type ToolSpec = {
  name: `macuse_${string}`;
  exposure?: "deferred";
  description: string;
  inputSchema: ObjectSchema & { additionalProperties: false; $defs?: Record<string, JsonSchema> };
  outputSchema: ObjectSchema;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
};
export function isGlobalAction(step: Record<string, unknown>): boolean;
export const focusGuidance: string;
export const observeOptionProperties: Record<string, JsonSchema>;
export const primaryTools: ToolSpec[];
export const recordingTools: ToolSpec[];
export const tools: ToolSpec[];
export const toolByName: ReadonlyMap<string, ToolSpec>;
