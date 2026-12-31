import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile as fsReadFile, readdir as fsReaddir } from "node:fs/promises";
import { callbackify, promisify } from "node:util";

export { access, lstat, mkdir, mkdtempDisposable, realpath } from "node:fs/promises";

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   config?: { signal?: AbortSignal },
 * ) => Promise<void>} RunCommand
 */

/**
 * @typedef {{
 *   run: RunCommand,
 *   runningChecks: number,
 *   manifestJson: string,
 *   afterReaddir: ((path: string) => Promise<void>) | undefined,
 * }} ReleaseScope
 */

/** @type {ReleaseScope} */
export const scope = {
  async run(file, args, _config) {
    assert.fail(`Unexpected command ${file} ${args.join(" ")}`);
  },
  runningChecks: 0,
  manifestJson: "",
  afterReaddir: undefined,
};

/** @type {RunCommand} */
const invoke = (file, args, config) => scope.run(file, args, config);

export const execFile = Object.assign(callbackify(invoke), {
  [promisify.custom]: (/** @type {Parameters<RunCommand>} */ ...args) => {
    const result = invoke(...args);
    const child = Object.assign(new EventEmitter(), { pid: 123 });
    scope.runningChecks++;
    const finish = () => {
      setImmediate(() => {
        scope.runningChecks--;
        child.emit("close");
      });
    };
    void result.then(finish, finish);
    return Object.assign(result, { child });
  },
});

/**
 * @param {import("node:fs").PathLike} path
 * @param {"utf8"} encoding
 * @returns {Promise<string>}
 */
export async function readFile(path, encoding) {
  if (path instanceof URL && path.pathname.endsWith("/helper-release.json")) {
    return scope.manifestJson;
  }
  return fsReadFile(path, encoding);
}

/**
 * @param {string} path
 * @param {{ recursive?: boolean }} [options]
 * @returns {Promise<string[]>}
 */
export async function readdir(path, options) {
  const entries =
    options?.recursive === true
      ? await fsReaddir(path, { recursive: true })
      : await fsReaddir(path);
  if (scope.afterReaddir !== undefined) {
    await scope.afterReaddir(path);
  }
  return entries;
}
