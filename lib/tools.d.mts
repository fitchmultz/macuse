import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";

export type ToolSpec = {
  name: string;
  description: string;
  exposure?: "deferred";
  inputSchema: JsonSchemaType & {
    type: "object";
    properties: Record<string, JsonSchemaType>;
    required: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
};
export function isGlobalAction(kind: unknown): boolean;
export const primaryTools: ToolSpec[];
export const auxiliaryTools: ToolSpec[];
export const tools: ToolSpec[];
export const toolByName: Map<string, ToolSpec>;
