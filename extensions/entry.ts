import { isNativeMacosArm64 } from "../lib/host-locality.mjs";

// Keep the Darwin import inside module evaluation: official Pi retries unresolved
// host peers through its loader only while importing the entry, not in the factory.
export default isNativeMacosArm64()
  ? (await import("./macuse.ts")).default
  : () => {
      /* Macuse registers nothing on other platforms. */
    };
