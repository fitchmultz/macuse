import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ComputerIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { MACUSE_TOOLS, MacuseSettingsKind, SETTINGS_READ } from "./settings-contract.ts";
import { macuseCard } from "./macuse-cards.tsx";
import { messages } from "./messages.ts";
import { MacuseSettings, MacuseSettingsMake } from "./settings-ui.tsx";

export default defineFacet((_host, self) => {
  thingPage(self, MacuseSettingsKind, {
    title: messages.message("kindTitle"),
    icon: ComputerIcon,
    views: [],
    configuration: true,
    hiddenLine: messages.message("hiddenLine"),
    make: { component: MacuseSettingsMake },
    settings: { component: MacuseSettings, read: SETTINGS_READ },
  });
  for (const tool of MACUSE_TOOLS) {
    toolCard(self, tool, macuseCard(tool));
  }
  self.contribute(Translations, messages.translations);
});
