// Keep the Darwin import inside module evaluation: official Pi retries unresolved
// host peers through its loader only while importing the entry, not in the factory.
export default process.platform === "darwin"
  ? (await import("./macuse.ts")).default
  : () => {
      /* Macuse registers nothing on other platforms. */
    };
