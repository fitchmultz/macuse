import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import nodeTest from "node:test";
import { requestAccess } from "../../lib/request-queue.mjs";
import { validatedInput } from "../../lib/session-validation.mjs";
import { toolByName } from "../../lib/tools.mjs";
import { validator } from "./macuse-session.test-support.mjs";

const act = toolByName.get("macuse_act");
assert.ok(act);
const validate = validator.getValidator(act.inputSchema);
const target = { css: "input" };
const press = { type: "page_press", key: "Enter" };
const scroll = { type: "page_scroll", dy: 1.25 };
const upload = { type: "page_upload", target };
const tabId = "17";

nodeTest("launch and open resolve only path-shaped applications, leaving argv intact", () => {
  const args = ["--flag", "", "./file with spaces"];
  const actions = [
    { type: "launch_app", app: "./build/Test.app", args },
    { type: "launch_app", app: "Safari", args: [] },
    { type: "open_url", url: "https://example.org/", application: "../Browser.app" },
    { type: "open_url", url: "https://example.org/", application: "com.apple.Safari" },
    { type: "open_file", path: "local.txt", application: "Tools/Editor.app" },
    { type: "open_file", path: "/file", application: "~/Applications/Editor.app" },
  ];
  assert.deepEqual(validatedInput("macuse_act", { actions }, "/project/src")["actions"], [
    { ...actions[0], app: "/project/src/build/Test.app" },
    actions[1],
    { ...actions[2], application: "/project/Browser.app" },
    actions[3],
    { ...actions[4], path: "/project/src/local.txt", application: "/project/src/Tools/Editor.app" },
    { ...actions[5], application: join(homedir(), "Applications/Editor.app") },
  ]);
  for (const invalid of ["--flag", [1]]) {
    assert.throws(() => validatedInput("macuse_act", { action: { ...actions[0], args: invalid } }));
  }
  assert.throws(
    () => validatedInput("macuse_act", { action: actions[3], settleMs: 200 }),
    /settleMs requires a target app\/window.*sleep.*ms/u,
  );
});

nodeTest("published and session schemas agree on page controls, modifiers and upload paths", () => {
  const frame = ["iframe#editor"];
  for (const action of [
    press,
    { ...press, target, frame, modifiers: ["alt", "control", "meta", "shift"] },
    scroll,
    { type: "page_scroll", dx: 0 },
    { type: "page_scroll", target },
    { type: "page_scroll", to: "center" },
    { ...upload, path: "note.txt" },
    { ...upload, paths: ["foo.pdf", "bar.png"] },
    { ...upload, frame, paths: ["foo.pdf", "bar.png"] },
  ]) {
    const route = "frame" in action ? { windowId: 5, tabIndex: 1 } : { tabId };
    const input = { ...route, action };
    const { valid, errorMessage } = validate(input);
    assert.ok(valid, errorMessage);
    assert.deepEqual(validatedInput("macuse_act", input)["actions"], [action]);
    assert.equal(requestAccess("act", input), "exclusive");
  }
  for (const action of [
    { ...press, key: "" },
    { ...press, modifiers: ["cmd"] },
    { ...press, frame: [""] },
    { type: "page_scroll" },
    { type: "page_scroll", frame },
    { ...scroll, to: "middle" },
    { ...scroll, dx: "10" },
    { type: "page_upload", path: "document" },
    upload,
    { ...upload, frame },
    { ...upload, path: "" },
    { ...upload, paths: [] },
    { ...upload, paths: [""] },
    { ...upload, path: "one", paths: ["two"] },
  ]) {
    const input = { tabId, action };
    assert.equal(validate(input).valid, false, JSON.stringify(action));
    assert.throws(() => validatedInput("macuse_act", input));
  }
});
