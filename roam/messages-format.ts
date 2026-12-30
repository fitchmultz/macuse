import { formatNumber } from "@earendil-works/pi-roam/v1";

export function capitalizeFirst(value: string): string {
  return value === "" ? "" : value.charAt(0).toUpperCase() + value.slice(1);
}

export interface LocaleTargetWords {
  readonly surfaces: ReadonlyMap<string, string>;
  readonly display: string;
  readonly browserTab: string;
  readonly window: string;
}

export function formatTarget(words: LocaleTargetWords, kind: string, arg: string): string {
  switch (kind) {
    case "surface":
      return words.surfaces.get(arg) ?? "";
    case "display":
      return words.display;
    case "displayId":
      return `${words.display} ${arg}`;
    case "browserTab":
      return words.browserTab;
    case "windowId":
      return `${words.window} ${arg}`;
    case "pid":
      return `PID ${arg}`;
    default:
      return arg;
  }
}

export function formatCounts(
  entries: readonly (readonly [count: number | null, singular: string, plural: string])[],
): string {
  const parts: string[] = [];
  for (const [count, singular, plural] of entries) {
    if (count !== null) {
      parts.push(`${formatNumber(count)} ${count === 1 ? singular : plural}`);
    }
  }
  return parts.join(" · ");
}
