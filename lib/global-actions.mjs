import {
  action,
  boolean,
  deepFreeze,
  flag,
  milliseconds,
  nonempty,
  positiveWholeNumber,
  schema,
  string,
  timeoutMs,
} from "./tool-schema.mjs";

const appTarget = { app: nonempty, pid: positiveWholeNumber };
const automation = {
  ...nonempty,
  description: "Can change focus even with allowFocus: false.",
};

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

export const globalActions = deepFreeze({
  sleep: action("sleep", { ms: milliseconds }),
  launch_app: {
    ...action(
      "launch_app",
      {
        app: nonempty,
        args: { type: "array", items: string },
        newInstance: boolean,
        activate: boolean,
      },
      ["app"],
    ),
    description:
      "Launch a .app bundle (activate defaults to false for background launch; supports args). Prefer over launching GUI binaries in bash.",
  },
  app_activate: action("app_activate", appTarget, []),
  app_hide: action("app_hide", appTarget, []),
  app_unhide: action("app_unhide", appTarget, []),
  app_quit: action("app_quit", { ...appTarget, force: boolean }, []),
  run_applescript: action("run_applescript", { script: automation, timeoutMs }, ["script"]),
  run_jxa: action("run_jxa", { script: automation, timeoutMs }, ["script"]),
  clipboard_write: action("clipboard_write", {
    items: { type: "array", items: clipboardItem, minItems: 1 },
  }),
  open_url: {
    ...action(
      "open_url",
      {
        url: nonempty,
        application: nonempty,
        windowId: positiveWholeNumber,
        newTab: boolean,
        activate: boolean,
      },
      ["url"],
    ),
    description:
      "Active window by default. newTab requires action-level windowId. Prefer page_open on linked Chrome/Brave.",
  },
  open_file: action("open_file", { path: nonempty, application: nonempty, activate: boolean }, [
    "path",
  ]),
  run_shortcut: action(
    "run_shortcut",
    {
      shortcut: automation,
      inputPaths: { type: "array", items: nonempty },
      outputPath: nonempty,
      outputType: nonempty,
      overwrite: flag(true),
    },
    ["shortcut"],
  ),
});
