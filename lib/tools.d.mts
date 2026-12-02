import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation";

export type ToolSpec = {
  name: string;
  description: string;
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
export const tools: ToolSpec[];
