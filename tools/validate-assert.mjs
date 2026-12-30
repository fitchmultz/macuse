import { deepStrictEqual, strictEqual } from "node:assert/strict";

/** @type {<T>(actual: T, expected: T, message?: string) => void} */
export const expectSame = strictEqual;

/** @type {<T>(actual: T, expected: T, message?: string) => void} */
export const expectDeepEqual = deepStrictEqual;
