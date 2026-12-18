import {
  action,
  boolean,
  integer,
  nonempty,
  positiveInteger,
  schema,
  string,
  timeoutMs,
} from "./tool-schema.mjs";

const appTarget = { app: string, pid: integer };

const clipboardItem = {
  ...schema({
    text: string,
    html: string,
    rtfPath: nonempty,
    pngPath: nonempty,
    fileURL: nonempty,
  }),
  minProperties: 1,
};

export const globalActions = {
  sleep: action("sleep", { ms: { type: "integer", minimum: 0, maximum: 60_000 } }),
  launch_app: action("launch_app", { app: string, newInstance: boolean, activate: boolean }, [
    "app",
  ]),
  app_activate: action("app_activate", appTarget, []),
  app_hide: action("app_hide", appTarget, []),
  app_unhide: action("app_unhide", appTarget, []),
  app_quit: action("app_quit", { ...appTarget, force: boolean }, []),
  run_applescript: action("run_applescript", { script: nonempty, timeoutMs }, ["script"]),
  run_jxa: action("run_jxa", { script: nonempty, timeoutMs }, ["script"]),
  clipboard_write: action("clipboard_write", {
    items: { type: "array", items: clipboardItem, minItems: 1 },
  }),
  open_url: action(
    "open_url",
    {
      url: nonempty,
      application: nonempty,
      windowId: positiveInteger,
      newTab: boolean,
      activate: boolean,
    },
    ["url"],
  ),
  open_file: action("open_file", { path: nonempty, application: nonempty, activate: boolean }, [
    "path",
  ]),
  run_shortcut: action(
    "run_shortcut",
    {
      shortcut: nonempty,
      inputPaths: { type: "array", items: nonempty },
      outputPath: nonempty,
      outputType: nonempty,
      overwrite: boolean,
    },
    ["shortcut"],
  ),
};
