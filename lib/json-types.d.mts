export type JsonPrimitive = null | boolean | number | string;

export type JsonArray = readonly JsonValue[];

export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export type JsonObject = {
  [key: string]: JsonValue;
};
