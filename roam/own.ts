import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import type { FacetSelf, Registry } from "@earendil-works/pi-roam/v1";
import * as promptApi from "@earendil-works/pi-roam/v1/prompt";
import { isObject } from "../lib/guards.mjs";

type SkillsRegistry = Registry<readonly { id: string; text: string }[], unknown>;

function isSkillsRegistry(value: unknown): value is SkillsRegistry {
  return isObject(value) && value["kind"] === "registry";
}

export function contributeSkills(self: FacetSelf): boolean {
  const api: object = promptApi;
  const registry = "PluginSkills" in api ? api.PluginSkills : undefined;
  if (!isSkillsRegistry(registry)) {
    return false;
  }

  const id = "macuse";
  const root = dirname(dirname(pluginFile("plugin.json")));
  const path = join(root, "skills", id, "SKILL.md");
  let text;
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    const file = realpathSync(path);
    if (!file.startsWith(root + sep)) {
      return false;
    }
    text = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  self.contribute(registry, [{ id, text }]);
  return true;
}
