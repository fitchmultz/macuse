import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";

export type ToolSpec = {
  name: `macuse_${string}`;
  exposure?: "deferred";
  description: string;
  inputSchema: JsonSchemaType & {
    type: "object";
    properties: Record<string, JsonSchemaType>;
    required: string[];
    additionalProperties: false;
  };
  outputSchema: JsonSchemaType & {
    type: "object";
    properties: Record<string, JsonSchemaType>;
    required: string[];
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
};
export function isGlobalAction(step: Record<string, unknown>): boolean;
export const focusGuidance: string;
export const observeOptionProperties: Record<string, JsonSchemaType>;
export const primaryTools: ToolSpec[];
export const recordingTools: ToolSpec[];
export const tools: ToolSpec[];
export const toolByName: ReadonlyMap<string, ToolSpec>;
