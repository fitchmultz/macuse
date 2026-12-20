import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

async function macuseExtension(pi: ExtensionAPI): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }
  const { default: registerMacuse } = await import("./macuse.ts");
  registerMacuse(pi);
}
export default Object.assign(macuseExtension, { supportsLiveSteering: true as const });
