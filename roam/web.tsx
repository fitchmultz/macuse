import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { macuseCard } from "./macuse-cards.tsx";
import { messages } from "./messages.ts";

const tools = [
  "macuse_list",
  "macuse_observe",
  "macuse_act",
  "macuse_wait",
  "macuse_reset",
  "macuse_record_start",
  "macuse_record_status",
  "macuse_record_stop",
];

export default defineFacet((_host, self) => {
  for (const tool of tools) {
    toolCard(self, tool, macuseCard(tool));
  }
  self.contribute(Translations, messages.translations);
});
