import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import * as roamWorker from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { createMacuseDurableHostWithPrimitives } from "../lib/durable/core.mjs";
import type { MacuseDurableOptions, MacuseSessionLike } from "../lib/durable/types.d.mts";
import { contributeSkills } from "./own.ts";
import { macusePlugin } from "./plugin.ts";
import { roamCodeRequester } from "./verification-code.ts";

type SessionOptions = Parameters<NonNullable<MacuseDurableOptions["createSession"]>>[0];
type SessionConstructor = new (options: SessionOptions) => MacuseSessionLike;

function hasSessionConstructor(loaded: unknown): loaded is { MacuseSession: SessionConstructor } {
  if (
    typeof loaded !== "object" ||
    loaded === null ||
    !("MacuseSession" in loaded) ||
    typeof loaded.MacuseSession !== "function"
  ) {
    return false;
  }
  const prototype: unknown = loaded.MacuseSession.prototype;
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    "callTool" in prototype &&
    typeof prototype.callTool === "function" &&
    "reset" in prototype &&
    typeof prototype.reset === "function" &&
    "status" in prototype &&
    typeof prototype.status === "function" &&
    "stop" in prototype &&
    typeof prototype.stop === "function"
  );
}

function loadSessionConstructor(): SessionConstructor {
  const manifestPath = pluginFile("plugin.json");
  const sessionModulePath = resolve(dirname(manifestPath), "..", "lib", "macuse-session.mjs");
  if (!existsSync(sessionModulePath)) {
    throw new Error(
      "Install the full @fitchmultz/macuse package so lib/macuse-session.mjs is available to the fitchmultz.macuse Pi Roam worker.",
    );
  }
  const req = createRequire(manifestPath);
  const loaded: unknown = req(sessionModulePath);
  if (!hasSessionConstructor(loaded)) {
    throw new Error("lib/macuse-session.mjs does not export a MacuseSession constructor.");
  }
  return loaded.MacuseSession;
}

export default defineFacet((host, facet) => {
  const roamSkillAvailable = contributeSkills(facet);
  contribute(host, macusePlugin.id("agent"), (self) => {
    let Session: SessionConstructor | undefined;
    function createMacuseSession(options: SessionOptions): MacuseSessionLike {
      Session ??= loadSessionConstructor();
      return new Session(options);
    }

    const { extension, controller } = createMacuseDurableHostWithPrimitives(roamWorker, {
      name: macusePlugin.id("agent"),
      host: "roam",
      roamSkillAvailable,
      requireLocalEnv: true,
      requestCode: roamCodeRequester(roamWorker),
      createSession: (options) => createMacuseSession(options),
    });
    self.open(
      () => Promise.resolve(controller),
      (active) => active.stopAll(),
    );
    self.contribute(HarnessPlugins, [extension]);
  });
});
