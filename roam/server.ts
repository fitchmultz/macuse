import { defineFacet } from "@earendil-works/pi-roam/v1";
import { contributeSkills } from "./own.ts";

export default defineFacet((_host, self) => {
  contributeSkills(self);
});
