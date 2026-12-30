import { formatNumber, type MessagesOf, type Translator } from "@earendil-works/pi-roam/v1";
import { macusePlugin } from "./plugin.ts";

type EnVerb = readonly [
  running: string,
  past: string,
  fallback: string,
  plain: string,
  inFallback?: true,
];

type DeVerbMode =
  | "plural"
  | "prepAuf"
  | "prepNach"
  | "hover"
  | "text"
  | "tab"
  | "navigate"
  | "return"
  | "bare";

type DeVerb = readonly [
  pastParticiple: string,
  infinitive: string,
  fallback: string,
  mode?: DeVerbMode,
];

const EN_SPECIAL_HEADLINES = new Map<string, readonly [running: string, past: string]>([
  ["macuse_list", ["Listing Mac targets", "Listed Mac targets"]],
  ["tabs", ["Listing browser tabs", "Listed browser tabs"]],
  ["macuse_reset", ["Resetting Macuse", "Reset Macuse"]],
  ["restart", ["Restarting Macuse helper", "Restarted Macuse helper"]],
  ["macuse_record_start", ["Starting workflow recording", "Started workflow recording"]],
  ["macuse_record_status", ["Checking workflow recording", "Checked workflow recording"]],
  ["macuse_record_stop", ["Stopping workflow recording", "Stopped workflow recording"]],
]);

const DE_SPECIAL_HEADLINES = new Map<string, readonly [running: string, past: string]>([
  ["macuse_list", ["Mac-Ziele werden aufgelistet", "Mac-Ziele aufgelistet"]],
  ["tabs", ["Browser-Tabs werden aufgelistet", "Browser-Tabs aufgelistet"]],
  ["macuse_reset", ["Macuse wird zurückgesetzt", "Macuse zurückgesetzt"]],
  ["restart", ["Macuse-Hilfsprogramm wird neu gestartet", "Macuse-Hilfsprogramm neu gestartet"]],
  ["macuse_record_start", ["Ablaufaufzeichnung wird gestartet", "Ablaufaufzeichnung gestartet"]],
  ["macuse_record_status", ["Ablaufaufzeichnung wird geprüft", "Ablaufaufzeichnung geprüft"]],
  ["macuse_record_stop", ["Ablaufaufzeichnung wird gestoppt", "Ablaufaufzeichnung gestoppt"]],
]);

// Each verb has [running, past, fallbackSubject, plain] for complete wording including cut script arguments.
const EN_VERBS = new Map<string, EnVerb>([
  ["observe", ["Observing", "Observed", "the Mac screen", "Observe"]],
  ["wait", ["Waiting for", "Waited for", "a change", "Wait for"]],
  ["click", ["Clicking", "Clicked", "a control", "Click"]],
  ["press", ["Pressing", "Pressed", "a control", "Press"]],
  ["action", ["Performing", "Performed", "an action", "Perform"]],
  ["type", ["Typing", "Typed", "text", "Type"]],
  ["paste", ["Pasting", "Pasted", "text", "Paste"]],
  ["read", ["Reading", "Read", "a control", "Read"]],
  ["page_read", ["Reading", "Read", "a browser tab", "Read"]],
  ["page_open", ["Opening tab", "Opened tab", "", "Open tab"]],
  ["page_navigate", ["Navigating", "Navigated", "a browser tab", "Navigate"]],
  ["page_close", ["Closing tab", "Closed tab", "", "Close tab"]],
  ["page_wait", ["Waiting for", "Waited for", "a page change", "Wait for"]],
  ["page_show", ["Showing", "Showed", "a browser tab", "Show"]],
  ["page_return", ["Returning", "Returned", "a browser tab", "Return"]],
  ["page_select", ["Selecting", "Selected", "an option", "Select", true]],
  ["page_upload", ["Uploading", "Uploaded", "a file", "Upload", true]],
  ["page_eval", ["Running", "Ran", "a page script", "Run"]],
  ["page_enter_code", ["Entering", "Entered", "a private code", "Enter", true]],
  ["set_checked", ["Updating", "Updated", "a checkbox", "Update"]],
  ["scroll", ["Scrolling", "Scrolled", "", "Scroll"]],
  ["hover", ["Hovering over", "Hovered over", "a control", "Hover over"]],
  ["drag", ["Dragging", "Dragged", "an item", "Drag"]],
  ["select_menu", ["Choosing", "Chose", "a menu item", "Choose"]],
  ["launch_app", ["Launching", "Launched", "an app", "Launch"]],
  ["open_file", ["Opening", "Opened", "a file", "Open"]],
  ["window_close", ["Closing", "Closed", "a window", "Close"]],
  ["window_move", ["Moving", "Moved", "a window", "Move"]],
  ["window_resize", ["Resizing", "Resized", "a window", "Resize"]],
  ["window_focus", ["Focusing", "Focused", "a window", "Focus"]],
  ["run_shortcut", ["Running", "Ran", "a shortcut", "Run"]],
  ["clipboard_write", ["Updating", "Updated", "the clipboard", "Update"]],
  ["sleep", ["Pausing", "Paused", "", "Pause"]],
  ["app_activate", ["Activating", "Activated", "an app", "Activate"]],
  ["app_hide", ["Hiding", "Hid", "an app", "Hide"]],
  ["app_unhide", ["Showing", "Showed", "an app", "Show"]],
  ["app_quit", ["Quitting", "Quit", "an app", "Quit"]],
  ["run_script", ["Running", "Ran", "a script", "Run"]],
  ["open_url", ["Opening", "Opened", "a link", "Open"]],
  ["switch_tab", ["Switching", "Switched", "tabs", "Switch"]],
  ["reload_tab", ["Reloading", "Reloaded", "a tab", "Reload"]],
  ["find_text", ["Looking for", "Looked for", "text", "Look for", true]],
  ["select_text", ["Selecting", "Selected", "text", "Select", true]],
  ["select_rows", ["Selecting", "Selected", "rows", "Select"]],
  ["replace_text", ["Replacing", "Replaced", "text", "Replace", true]],
  ["set_value", ["Updating", "Updated", "a field", "Update"]],
  ["focus_element", ["Focusing", "Focused", "a control", "Focus"]],
  ["set_disclosing", ["Toggling", "Toggled", "a section", "Toggle"]],
  ["window_tile", ["Positioning", "Positioned", "a window", "Position"]],
  ["window_minimize", ["Changing", "Changed", "window visibility", "Change"]],
  ["window_fullscreen", ["Changing", "Changed", "full screen mode", "Change"]],
  ["window_zoom", ["Changing", "Changed", "window zoom", "Change"]],
  ["mouse_down", ["Holding", "Held", "the mouse button", "Hold"]],
  ["mouse_up", ["Releasing", "Released", "the mouse button", "Release"]],
]);

const DE_VERBS = new Map<string, DeVerb>([
  ["observe", ["beobachtet", "beobachten", "Mac-Bildschirm"]],
  ["wait", ["gewartet", "warten", "eine Änderung", "prepAuf"]],
  ["click", ["angeklickt", "anklicken", "Steuerelement"]],
  ["press", ["gedrückt", "drücken", "Steuerelement"]],
  ["action", ["ausgeführt", "ausführen", "Aktion"]],
  ["type", ["eingegeben", "eingeben", "Text", "text"]],
  ["paste", ["eingefügt", "einfügen", "Text", "text"]],
  ["read", ["gelesen", "lesen", "Steuerelement"]],
  ["page_read", ["gelesen", "lesen", "Browser-Tab"]],
  ["page_open", ["geöffnet", "öffnen", "Tab", "tab"]],
  ["page_navigate", ["navigiert", "navigieren", "im Browser-Tab", "navigate"]],
  ["page_close", ["geschlossen", "schließen", "Tab", "tab"]],
  ["page_wait", ["gewartet", "warten", "eine Seitenänderung", "prepAuf"]],
  ["page_show", ["angezeigt", "anzeigen", "Browser-Tab"]],
  ["page_return", ["zurückgewechselt", "zurückwechseln", "Browser-Tab", "return"]],
  ["page_select", ["ausgewählt", "auswählen", "Option", "text"]],
  ["page_upload", ["hochgeladen", "hochladen", "Datei", "text"]],
  ["page_eval", ["ausgeführt", "ausführen", "Seitenskript"]],
  ["page_enter_code", ["eingegeben", "eingeben", "Anmeldecode", "text"]],
  ["set_checked", ["aktualisiert", "aktualisieren", "Kontrollkästchen"]],
  ["scroll", ["gescrollt", "scrollen", "", "bare"]],
  ["hover", ["bewegt", "bewegen", "Steuerelement", "hover"]],
  ["drag", ["gezogen", "ziehen", "Element"]],
  ["select_menu", ["ausgewählt", "auswählen", "Menüpunkt"]],
  ["launch_app", ["gestartet", "starten", "App"]],
  ["open_file", ["geöffnet", "öffnen", "Datei"]],
  ["window_close", ["geschlossen", "schließen", "Fenster"]],
  ["window_move", ["verschoben", "verschieben", "Fenster"]],
  ["window_resize", ["angepasst", "anpassen", "Fenstergröße"]],
  ["window_focus", ["fokussiert", "fokussieren", "Fenster"]],
  ["run_shortcut", ["ausgeführt", "ausführen", "Kurzbefehl"]],
  ["clipboard_write", ["aktualisiert", "aktualisieren", "Zwischenablage"]],
  ["sleep", ["pausiert", "pausieren", "", "bare"]],
  ["app_activate", ["aktiviert", "aktivieren", "App"]],
  ["app_hide", ["ausgeblendet", "ausblenden", "App"]],
  ["app_unhide", ["eingeblendet", "einblenden", "App"]],
  ["app_quit", ["beendet", "beenden", "App"]],
  ["run_script", ["ausgeführt", "ausführen", "Skript"]],
  ["open_url", ["geöffnet", "öffnen", "Link"]],
  ["switch_tab", ["gewechselt", "wechseln", "Tab"]],
  ["reload_tab", ["neu geladen", "neu laden", "Tab"]],
  ["find_text", ["gesucht", "suchen", "Text", "prepNach"]],
  ["select_text", ["ausgewählt", "auswählen", "Text", "text"]],
  ["select_rows", ["ausgewählt", "auswählen", "Zeilen", "plural"]],
  ["replace_text", ["ersetzt", "ersetzen", "Text", "text"]],
  ["set_value", ["aktualisiert", "aktualisieren", "Feld"]],
  ["focus_element", ["fokussiert", "fokussieren", "Steuerelement"]],
  ["set_disclosing", ["umgeschaltet", "umschalten", "Abschnitt"]],
  ["window_tile", ["angeordnet", "anordnen", "Fenster"]],
  ["window_minimize", ["geändert", "ändern", "Fenstersichtbarkeit"]],
  ["window_fullscreen", ["geändert", "ändern", "Vollbildmodus"]],
  ["window_zoom", ["geändert", "ändern", "Fensterzoom"]],
  ["mouse_down", ["gedrückt gehalten", "gedrückt halten", "Maustaste"]],
  ["mouse_up", ["losgelassen", "loslassen", "Maustaste"]],
]);

const EN_SURFACES = new Map<string, string>([
  ["menubar", "Menu bar"],
  ["extras", "Menu bar items"],
  ["menus", "Menus"],
  ["dock", "Dock"],
  ["notifications", "Notifications"],
  ["clipboard", "Clipboard"],
]);

const DE_SURFACE_FORMS = new Map<string, readonly [nom: string, locative: string, plural?: true]>([
  ["menubar", ["Menüleiste", "in der Menüleiste"]],
  ["extras", ["Menüleistenobjekte", "in den Menüleistenobjekten", true]],
  ["menus", ["Menüs", "in den Menüs", true]],
  ["dock", ["Dock", "im Dock"]],
  ["notifications", ["Mitteilungen", "in den Mitteilungen", true]],
  ["clipboard", ["Zwischenablage", "in der Zwischenablage"]],
]);

const DE_SURFACES = new Map<string, string>(
  [...DE_SURFACE_FORMS].map(([key, [nom]]) => [key, nom]),
);

const DE_PLURAL_SURFACES = new Set<string>(
  [...DE_SURFACE_FORMS].filter(([, form]) => form[2] === true).map(([, [nom]]) => nom),
);

const EN_CONDITIONS = new Map<string, string>([
  ["window_present", "a window to appear"],
  ["window_absent", "a window to close"],
  ["window_title", "the window title"],
  ["title_contains", "the window title"],
  ["document_contains", "the document"],
  ["window_url", "the page address"],
  ["element_present", "a control to appear"],
  ["element_absent", "a control to disappear"],
  ["element_value", "a control’s value"],
  ["element_enabled", "a control to become available"],
  ["ocr_present", "text to appear"],
  ["ocr_absent", "text to disappear"],
  ["clipboard_changed", "the clipboard to change"],
  ["ui_changed", "the screen to change"],
  ["anyOf", "a matching condition"],
]);

const DE_CONDITIONS = new Map<string, string>([
  ["window_present", "das Erscheinen eines Fensters"],
  ["window_absent", "das Schließen eines Fensters"],
  ["window_title", "den Fenstertitel"],
  ["title_contains", "den Fenstertitel"],
  ["document_contains", "das Dokument"],
  ["window_url", "die Seitenadresse"],
  ["element_present", "das Erscheinen eines Steuerelements"],
  ["element_absent", "das Verschwinden eines Steuerelements"],
  ["element_value", "den Wert eines Steuerelements"],
  ["element_enabled", "die Verfügbarkeit eines Steuerelements"],
  ["ocr_present", "das Erscheinen von Text"],
  ["ocr_absent", "das Verschwinden von Text"],
  ["clipboard_changed", "eine Änderung der Zwischenablage"],
  ["ui_changed", "eine Änderung auf dem Bildschirm"],
  ["anyOf", "eine passende Bedingung"],
]);

// Roam counts calls, not the steps in a batch or the things observed.
const EN_SUMMARIES = new Map<string, string>([
  ["macuse_list", "Checked Mac targets"],
  ["macuse_observe", "Observed Mac"],
  ["macuse_act", "Used Mac"],
  ["macuse_wait", "Waited for a change"],
]);

const DE_SUMMARIES = new Map<string, readonly [noun: string, verb: string, capitalize?: boolean]>([
  ["macuse_list", ["Mac-Ziele", "geprüft"]],
  ["macuse_observe", ["Mac", "beobachtet"]],
  ["macuse_act", ["Mac", "gesteuert"]],
  ["macuse_wait", ["auf eine Änderung", "gewartet", true]],
]);

function capitalizeFirst(value: string): string {
  return value === "" ? "" : value.charAt(0).toUpperCase() + value.slice(1);
}

function enMacActionNoun(count: number): string {
  if (count === 1) {
    return "a Mac action";
  }
  if (count > 1) {
    return `${formatNumber(count)} Mac actions`;
  }
  return "Mac actions";
}

function enObjectPhrase(pair: EnVerb, object: string): string {
  if (object === "") {
    return pair[2];
  }
  return pair[4] === true ? `${pair[2]} ${object}` : object;
}

function enHeadline(object: string, kind: string, running: boolean, count: number): string {
  const special = EN_SPECIAL_HEADLINES.get(kind);
  if (special !== undefined) {
    return running ? special[0] : special[1];
  }
  const pair = EN_VERBS.get(kind);
  if (pair !== undefined) {
    return `${running ? pair[0] : pair[1]} ${enObjectPhrase(pair, object)}`.trimEnd();
  }
  const what = enMacActionNoun(count);
  return `${running ? "Running" : "Ran"} ${what}`;
}

function enPlainHeadline(object: string, kind: string, count: number): string {
  const pair = EN_VERBS.get(kind);
  if (pair !== undefined) {
    return `${pair[3]} ${enObjectPhrase(pair, object)}`.trimEnd();
  }
  const what = enMacActionNoun(count);
  return `Run ${what}`;
}

type Tense = "running" | "past" | "plain";

function formatDeSimple(
  subject: string,
  past: string,
  infinitive: string,
  tense: Tense,
  plural: boolean,
): string {
  if (tense === "running") {
    return `${subject} ${plural ? "werden" : "wird"} ${past}`;
  }
  return tense === "past" ? `${subject} ${past}` : `${subject} ${infinitive}`;
}

function formatDePreposition(
  prep: string,
  subject: string,
  past: string,
  infinitive: string,
  tense: Tense,
): string {
  if (tense === "running") {
    return `${prep} ${subject} wird ${past}`;
  }
  return tense === "past" ? `${prep} ${subject} ${past}` : `${prep} ${subject} ${infinitive}`;
}

function formatDeBare(object: string, past: string, infinitive: string, tense: Tense): string {
  if (object !== "") {
    return formatDeSimple(object, past, infinitive, tense, false);
  }
  if (tense === "running") {
    return `Wird ${past}`;
  }
  return tense === "past" ? capitalizeFirst(past) : capitalizeFirst(infinitive);
}

function formatDePositioned(
  lead: string,
  middle: string,
  past: string,
  infinitive: string,
  tense: Tense,
): string {
  if (tense === "running") {
    return `${lead} wird ${middle} ${past}`;
  }
  return tense === "past" ? `${lead} ${middle} ${past}` : `${lead} ${middle} ${infinitive}`;
}

function formatDeVerb(verb: DeVerb, object: string, tense: Tense): string {
  const [past, infinitive, fallback, mode] = verb;
  const subject = object === "" ? fallback : object;
  const pluralSurface = object !== "" && DE_PLURAL_SURFACES.has(object);
  if (mode === undefined) {
    return formatDeSimple(subject, past, infinitive, tense, pluralSurface);
  }
  switch (mode) {
    case "prepAuf":
      return formatDePreposition("Auf", subject, past, infinitive, tense);
    case "prepNach":
      return object === ""
        ? formatDePreposition("Nach", fallback, past, infinitive, tense)
        : formatDePositioned(`Nach ${fallback}`, object, past, infinitive, tense);
    case "hover":
      return formatDePositioned("Mauszeiger", `über ${subject}`, past, infinitive, tense);
    case "text":
      return object === ""
        ? formatDeSimple(fallback, past, infinitive, tense, false)
        : formatDePositioned(fallback, object, past, infinitive, tense);
    case "tab": {
      const label = object === "" ? fallback : `${fallback} ${object}`;
      return formatDeSimple(label, past, infinitive, tense, false);
    }
    case "navigate": {
      if (tense === "running") {
        return object === "" ? `Im Browser-Tab wird ${past}` : `Es wird ${object} ${past}`;
      }
      const phrase = capitalizeFirst(subject);
      return tense === "past" ? `${phrase} ${past}` : `${phrase} ${infinitive}`;
    }
    case "return": {
      const prefix = object === "" ? "Zum Browser-Tab" : `Zu ${object}`;
      if (tense === "running") {
        return `${prefix} wird ${past}`;
      }
      return tense === "past" ? `${prefix} ${past}` : `${prefix} ${infinitive}`;
    }
    case "bare":
      return formatDeBare(object, past, infinitive, tense);
    case "plural":
      return formatDeSimple(subject, past, infinitive, tense, object === "" || pluralSurface);
  }
}

function deFallbackHeadline(count: number, tense: Tense): string {
  if (count === 1) {
    return formatDeSimple("Mac-Aktion", "ausgeführt", "ausführen", tense, false);
  }
  const subject = count > 1 ? `${formatNumber(count)} Mac-Aktionen` : "Mac-Aktionen";
  return formatDeSimple(subject, "ausgeführt", "ausführen", tense, true);
}

function deHeadline(object: string, kind: string, running: boolean, count: number): string {
  const special = DE_SPECIAL_HEADLINES.get(kind);
  if (special !== undefined) {
    return running ? special[0] : special[1];
  }
  const verb = DE_VERBS.get(kind);
  const tense: Tense = running ? "running" : "past";
  return verb === undefined ? deFallbackHeadline(count, tense) : formatDeVerb(verb, object, tense);
}

function dePlainHeadline(object: string, kind: string, count: number): string {
  const verb = DE_VERBS.get(kind);
  return verb === undefined
    ? deFallbackHeadline(count, "plain")
    : formatDeVerb(verb, object, "plain");
}

function enCondition(kind: string, text: string): string {
  if (text !== "" && (kind === "element_present" || kind === "ocr_present")) {
    return `“${text}” to appear`;
  }
  if (text !== "" && (kind === "element_absent" || kind === "ocr_absent")) {
    return `“${text}” to disappear`;
  }
  return EN_CONDITIONS.get(kind) ?? "a change";
}

function deCondition(kind: string, text: string): string {
  if (text !== "" && (kind === "element_present" || kind === "ocr_present")) {
    return `das Erscheinen von „${text}“`;
  }
  if (text !== "" && (kind === "element_absent" || kind === "ocr_absent")) {
    return `das Verschwinden von „${text}“`;
  }
  return DE_CONDITIONS.get(kind) ?? "eine Änderung";
}

interface LocaleTargetWords {
  readonly surfaces: ReadonlyMap<string, string>;
  readonly display: string;
  readonly browserTab: string;
  readonly window: string;
}

const EN_TARGET_WORDS: LocaleTargetWords = {
  surfaces: EN_SURFACES,
  display: "Display",
  browserTab: "Browser tab",
  window: "Window",
};

const DE_TARGET_WORDS: LocaleTargetWords = {
  surfaces: DE_SURFACES,
  display: "Bildschirm",
  browserTab: "Browser-Tab",
  window: "Fenster",
};

function formatTarget(words: LocaleTargetWords, kind: string, arg: string): string {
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

const enTarget = (kind: string, arg: string): string => formatTarget(EN_TARGET_WORDS, kind, arg);
const deTarget = (kind: string, arg: string): string => formatTarget(DE_TARGET_WORDS, kind, arg);

function enInTarget(kind: string, arg: string): string {
  return `in ${enTarget(kind, arg)}`;
}

function enOnTarget(kind: string, arg: string): string {
  return `on ${enTarget(kind, arg)}`;
}

function deInTarget(kind: string, arg: string): string {
  switch (kind) {
    case "browserTab":
      return "im Browser-Tab";
    case "windowId":
      return `in das Fenster ${arg}`;
    case "display":
      return "auf dem Bildschirm";
    case "displayId":
      return `auf dem Bildschirm ${arg}`;
    case "pid":
      return `im Prozess (PID ${arg})`;
    case "surface":
      return DE_SURFACE_FORMS.get(arg)?.[1] ?? `in ${deTarget(kind, arg)}`;
    default:
      return `in ${arg}`;
  }
}

function deOnTarget(kind: string, arg: string): string {
  switch (kind) {
    case "browserTab":
      return "im Browser-Tab";
    case "windowId":
      return `im Fenster ${arg}`;
    case "display":
      return "auf dem Bildschirm";
    case "displayId":
      return `auf dem Bildschirm ${arg}`;
    case "pid":
      return `im Prozess (PID ${arg})`;
    case "surface":
      return DE_SURFACE_FORMS.get(arg)?.[1] ?? `auf ${deTarget(kind, arg)}`;
    default:
      return `auf ${arg}`;
  }
}

export type CountTuple = readonly [
  apps: number | null,
  windows: number | null,
  tabs: number | null,
  displays: number | null,
  elements: number | null,
  steps: number | null,
];

function formatCounts(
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

function enCounts(...[apps, windows, tabs, displays, elements, steps]: CountTuple): string {
  return formatCounts([
    [apps, "app", "apps"],
    [windows, "window", "windows"],
    [tabs, "tab", "tabs"],
    [displays, "display", "displays"],
    [elements, "element", "elements"],
    [steps, "step", "steps"],
  ]);
}

function deCounts(...[apps, windows, tabs, displays, elements, steps]: CountTuple): string {
  return formatCounts([
    [apps, "App", "Apps"],
    [windows, "Fenster", "Fenster"],
    [tabs, "Tab", "Tabs"],
    [displays, "Bildschirm", "Bildschirme"],
    [elements, "Element", "Elemente"],
    [steps, "Schritt", "Schritte"],
  ]);
}

function enListScope(
  apps: boolean,
  windows: boolean,
  displays: boolean,
  tabs: boolean,
  query: string,
): string {
  const scopes = [
    apps && "apps",
    windows && "windows",
    displays && "displays",
    tabs && "browser tabs",
  ]
    .filter(Boolean)
    .join(", ");
  const scope = scopes === "" ? "Permissions" : capitalizeFirst(scopes);
  return query === "" ? scope : `${scope} · “${query}”`;
}

function deListScope(
  apps: boolean,
  windows: boolean,
  displays: boolean,
  tabs: boolean,
  query: string,
): string {
  const scopes = [
    apps && "Apps",
    windows && "Fenster",
    displays && "Bildschirme",
    tabs && "Browser-Tabs",
  ]
    .filter(Boolean)
    .join(", ");
  const scope = scopes === "" ? "Berechtigungen" : scopes;
  return query === "" ? scope : `${scope} · „${query}“`;
}

function joinParts(...parts: string[]): string {
  return parts.filter(Boolean).join(" · ");
}

const EN_STATIC_FACTS = {
  factRecording: "Recording",
  factNotRecording: "Not recording",
  factWindowClosed: "Window closed",
  factConditionMet: "Condition met",
  factClearedSnapshots: "Cleared saved references",
  factActionDetailsTruncated: "Action details truncated",
  requestMacTargets: "Mac targets",
  requestMacuseSession: "Macuse session",
  requestRestartHelper: "Restart helper",
  requestResetSession: "Reset session",
  requestMacScreen: "Mac screen",
  requestMacActions: "Mac actions",
} as const;

const DE_STATIC_FACTS = {
  factRecording: "Aufzeichnung läuft",
  factNotRecording: "Keine Aufzeichnung",
  factWindowClosed: "Fenster geschlossen",
  factConditionMet: "Bedingung erfüllt",
  factClearedSnapshots: "Gespeicherte Referenzen geleert",
  factActionDetailsTruncated: "Aktionsdetails gekürzt",
  requestMacTargets: "Mac-Ziele",
  requestMacuseSession: "Macuse-Sitzung",
  requestRestartHelper: "Hilfsprogramm neu starten",
  requestResetSession: "Sitzung zurücksetzen",
  requestMacScreen: "Mac-Bildschirm",
  requestMacActions: "Mac-Aktionen",
} as const;

export type StaticFactKey = keyof typeof EN_STATIC_FACTS;

function enRunSummary(tool: string, count: number, place: "first" | "later"): string {
  const action = EN_SUMMARIES.get(tool) ?? enHeadline("", tool, false, 1);
  const line = count > 1 ? `${action} ${formatNumber(count)} times` : action;
  return place === "first" ? line : line.charAt(0).toLowerCase() + line.slice(1);
}

function deRunSummary(tool: string, count: number, place: "first" | "later"): string {
  const summary = DE_SUMMARIES.get(tool);
  if (summary === undefined) {
    const fallback = deHeadline("", tool, false, 1);
    return count > 1 ? `${fallback} (${formatNumber(count)}-mal)` : fallback;
  }
  const [noun, verb, lowerWhenLater] = summary;
  const start = lowerWhenLater === true && place === "first" ? capitalizeFirst(noun) : noun;
  return count > 1 ? `${start} ${formatNumber(count)}-mal ${verb}` : `${start} ${verb}`;
}

interface LocaleCardPack {
  readonly headline: (object: string, kind: string, running: boolean, count: number) => string;
  readonly plainHeadline: (object: string, kind: string, count: number) => string;
  readonly runSummary: (tool: string, count: number, place: "first" | "later") => string;
  readonly target: (kind: string, arg: string) => string;
  readonly inTarget: (kind: string, arg: string) => string;
  readonly onTarget: (kind: string, arg: string) => string;
  readonly condition: (kind: string, text: string) => string;
  readonly counts: (...values: CountTuple) => string;
  readonly listScope: (
    apps: boolean,
    windows: boolean,
    displays: boolean,
    tabs: boolean,
    query: string,
  ) => string;
  readonly facts: Readonly<Record<StaticFactKey, string>>;
  readonly forPrep: string;
  readonly toPrep: string;
  readonly completedOf: (completed: number, total: number) => string;
}

function buildCardMessages(pack: LocaleCardPack) {
  const {
    headline,
    plainHeadline,
    runSummary,
    target,
    inTarget,
    onTarget,
    condition,
    counts,
    listScope,
    facts,
    forPrep,
    toPrep,
    completedOf,
  } = pack;
  const pickHeadline = (object: string, kind: string, running: boolean, plain: boolean): string =>
    plain ? plainHeadline(object, kind, 1) : headline(object, kind, running, 1);

  return {
    headline,
    plainHeadline,
    headlineWait: (text: string, condKind: string, running: boolean, plain: boolean) =>
      pickHeadline(condition(condKind, text), "wait", running, plain),
    headlineTarget: (
      targetKind: string,
      targetArg: string,
      kind: string,
      running: boolean,
      plain: boolean,
    ) => pickHeadline(target(targetKind, targetArg), kind, running, plain),
    headlineHost: (host: string, kind: string, running: boolean, plain: boolean) =>
      pickHeadline(`${kind === "page_open" ? forPrep : toPrep} ${host}`, kind, running, plain),
    headlineInField: (
      targetArg: string,
      targetKind: string,
      kind: string,
      running: boolean,
      plain: boolean,
    ) => pickHeadline(inTarget(targetKind, targetArg), kind, running, plain),
    headlineAction: (
      advertised: string,
      targetKind: string,
      targetArg: string,
      running: boolean,
      plain: boolean,
    ) => pickHeadline(`${advertised} ${onTarget(targetKind, targetArg)}`, "action", running, plain),
    runSummary,
    target,
    condition,
    actionOn: (advertised: string, targetKind: string, targetArg: string) =>
      `${advertised} ${onTarget(targetKind, targetArg)}`,
    actionIn: inTarget,
    actionFor: (host: string) => `${forPrep} ${host}`,
    actionTo: (host: string) => `${toPrep} ${host}`,
    contextFact: (
      targetKind: string,
      targetArg: string,
      factKey: StaticFactKey | null,
      metadata: string,
    ) => joinParts(target(targetKind, targetArg), factKey === null ? "" : facts[factKey], metadata),
    contextCompleted: (
      targetKind: string,
      targetArg: string,
      completed: number,
      total: number,
      closed: boolean,
      truncated: boolean,
      metadata: string,
    ) =>
      joinParts(
        target(targetKind, targetArg),
        completedOf(completed, total),
        closed ? facts.factWindowClosed : "",
        truncated ? facts.factActionDetailsTruncated : "",
        metadata,
      ),
    contextRecording: (
      targetKind: string,
      targetArg: string,
      active: boolean,
      metadata: string,
      ...reported: CountTuple
    ) =>
      joinParts(
        target(targetKind, targetArg),
        active ? facts.factRecording : facts.factNotRecording,
        counts(...reported),
        metadata,
      ),
    contextCounts: (
      targetKind: string,
      targetArg: string,
      closed: boolean,
      truncated: boolean,
      metadata: string,
      ...reported: CountTuple
    ) =>
      joinParts(
        target(targetKind, targetArg),
        counts(...reported),
        closed ? facts.factWindowClosed : "",
        truncated ? facts.factActionDetailsTruncated : "",
        metadata,
      ),
    contextListScope: (
      targetKind: string,
      targetArg: string,
      apps: boolean,
      windows: boolean,
      displays: boolean,
      tabs: boolean,
      query: string,
    ) => joinParts(target(targetKind, targetArg), listScope(apps, windows, displays, tabs, query)),
    contextWait: (
      targetKind: string,
      targetArg: string,
      condKind: string,
      condText: string,
      running: boolean,
      metadata: string,
    ) =>
      joinParts(
        target(targetKind, targetArg),
        headline(condition(condKind, condText), "wait", running, 1),
        metadata,
      ),
    contextHeadline: (
      targetKind: string,
      targetArg: string,
      tool: string,
      running: boolean,
      metadata: string,
    ) => joinParts(target(targetKind, targetArg), headline("", tool, running, 1), metadata),
  };
}

export const messages = macusePlugin.messages({
  en: {
    ...buildCardMessages({
      headline: enHeadline,
      plainHeadline: enPlainHeadline,
      runSummary: enRunSummary,
      target: enTarget,
      inTarget: enInTarget,
      onTarget: enOnTarget,
      condition: enCondition,
      counts: enCounts,
      listScope: enListScope,
      facts: EN_STATIC_FACTS,
      forPrep: "for",
      toPrep: "to",
      completedOf: (completed: number, total: number) =>
        `${formatNumber(completed)} of ${formatNumber(total)} completed`,
    }),
    screenshot: "Saved screenshot",
    noScreenshot: "No screenshot saved",
    disconnected: "Recording ended.",
    disconnectedFromHost:
      "Previous workflow recording ended when the host process restarted or disconnected.",
    disconnectedAcrossHosts: (previousHost: string, currentHost: string) =>
      `Previous workflow recording on macOS host ${previousHost} does not carry across to host ${currentHost}.`,
    focusMoved: "Focus moved on the Mac.",
    windowFocus: "Window focus changed.",
    browserFocus: "Browser focus changed.",
    tabChanged: "The selected tab changed.",
    wrongMac: "Wrong Mac",
    focus: "Focus needed",
    staleSnapshot: "Screen view outdated",
    targetNotFound: "Target not found",
    ambiguousTarget: "Multiple targets matched",
    targetChanged: "Target changed",
    verificationFailed: "Verification failed",
    alreadyRecording: "Already recording",
    invalidArgument: "Invalid request",
    sessionDetached: "Session disconnected",
    timeout: "Timed out",
    notSent: "Not sent",
    unknown: "Outcome unknown",
    unavailable: "Unavailable",
    failed: "Action failed",
    interrupted: "Interrupted",
    recoverWrongMac: "Switch to the Mac where you started, or find the target again on this Mac.",
    recoverFocus: "This action needs the app in the foreground.",
    recoverStaleSnapshot: "Read the target again to refresh its references.",
    recoverTargetNotFound: "Find the target again before continuing.",
    recoverAmbiguousTarget: "Use a more specific control name, text, or reference.",
    recoverTargetChanged: "The target changed. Check it again before retrying.",
    recoverVerificationFailed: "Check the current state before continuing.",
    recoverAlreadyRecording: "Stop the current workflow recording before starting another.",
    recoverInvalidArgument: "Adjust the request details and try again.",
    recoverSessionDetached: "Check the Mac again before acting.",
    recoverWaitTimeout: "The wait ended before the condition was met.",
    recoverTimeout: "The request timed out before finishing. Check the target before trying again.",
    recoverNotSent: "Macuse didn’t send the action.",
    recoverUnknown: "The action may have run. Check the target before trying again.",
    recoverUnavailable: "Macuse couldn’t reach the app or use the requested feature.",
    recoverFailed: "Macuse couldn’t finish. Check what ran before trying again.",
    recoverInterrupted: "The request was interrupted. Check the target before continuing.",
    step: (position: number, text: string) => `${position}. ${text}`,
    notRun: (action: string) => `Not run: ${action}`,
    stepFailed: (action: string) => `Failed: ${action}`,
    incomplete: (action: string) => `Not confirmed: ${action}`,
    queued: (action: string) => `${action} · Queued`,
    kindTitle: "Macuse",
    hiddenLine: "Agents here and below can’t use Macuse.",
    tickRead: "See Macuse settings",
    tickEdit: "Change Macuse settings and switch tools on or off",
    settingsNote:
      "Macuse tools are available only when the session runs on an Apple Silicon Mac. Settings in a closer workspace take precedence.",
    groupDirectTools: "Mac control",
    groupRecordingTools: "Workflow recording",
    groupRuntime: "Connection & permissions",
    toolList: "List targets",
    toolListNote: "List running apps, windows, displays, and browser tabs.",
    toolObserve: "Read screen & UI",
    toolObserveNote: "Read app controls, on-screen text, the clipboard, and screenshots.",
    toolAct: "Run actions",
    toolActNote: "Click, type, control menus and windows, and automate signed-in browser tabs.",
    toolWait: "Wait for changes",
    toolWaitNote: "Wait for windows, controls, on-screen text, or clipboard changes.",
    toolReset: "Reset session",
    toolResetNote: "Clear saved screen references or restart Macuse on this Mac.",
    toolRecordStart: "Start workflow recording",
    toolRecordStartNote: "Record a timed desktop workflow for review or replay.",
    toolRecordStartRequiresStop:
      "Turn on Stop workflow recording first so recordings can always be stopped.",
    toolRecordStatus: "Check workflow recording",
    toolRecordStatusNote:
      "Check whether a workflow recording is active and how many steps were captured.",
    toolRecordStop: "Stop workflow recording",
    toolRecordStopNote: "Stop the active workflow recording and return its summary.",
    idleTimeoutMs: "Idle disconnect timeout",
    idleTimeoutMsNote:
      "Milliseconds of inactivity before Macuse disconnects. Leave blank to use this Mac’s configured timeout (5 minutes by default), or enter 0 to disable idle disconnects.",
    idleTimeoutPlaceholder: "Mac default",
    idleTimeoutDefaultValue: "Mac default",
    idleTimeoutDisabledValue: "Off (no idle disconnect)",
    idleTimeoutValue: (ms: number) => `${formatNumber(ms)} ms`,
    idleTimeoutInvalid:
      "Enter a whole number of milliseconds between 0 and 2,147,483,647, or leave blank for the default.",
    permissionPrompts: "macOS permission prompts",
    permissionPromptsNote:
      "Choose whether Macuse asks for Accessibility and Screen Recording permissions on first use, or follow this Mac’s default setting.",
    permissionPromptsDefault: "Use Mac default",
    permissionPromptsOn: "On",
    permissionPromptsOff: "Off",
    save: "Save",
  },
  de: {
    ...buildCardMessages({
      headline: deHeadline,
      plainHeadline: dePlainHeadline,
      runSummary: deRunSummary,
      target: deTarget,
      inTarget: deInTarget,
      onTarget: deOnTarget,
      condition: deCondition,
      counts: deCounts,
      listScope: deListScope,
      facts: DE_STATIC_FACTS,
      forPrep: "für",
      toPrep: "zu",
      completedOf: (completed: number, total: number) =>
        `${formatNumber(completed)} von ${formatNumber(total)} abgeschlossen`,
    }),
    screenshot: "Bildschirmfoto gespeichert",
    noScreenshot: "Kein Bildschirmfoto gespeichert",
    disconnected: "Aufzeichnung beendet.",
    disconnectedFromHost:
      "Die vorherige Ablaufaufzeichnung endete durch einen Neustart oder eine unterbrochene Verbindung zum Mac.",
    disconnectedAcrossHosts: (previousHost: string, currentHost: string) =>
      `Die vorherige Ablaufaufzeichnung auf dem Mac ${previousHost} kann auf dem Mac ${currentHost} nicht fortgesetzt werden.`,
    focusMoved: "Der Fokus auf dem Mac hat sich verschoben.",
    windowFocus: "Der Fensterfokus hat sich geändert.",
    browserFocus: "Der Browser-Fokus hat sich geändert.",
    tabChanged: "Der aktive Tab hat sich geändert.",
    wrongMac: "Falscher Mac",
    focus: "Fokus erforderlich",
    staleSnapshot: "Bildschirmansicht veraltet",
    targetNotFound: "Ziel nicht gefunden",
    ambiguousTarget: "Mehrere Ziele gefunden",
    targetChanged: "Ziel geändert",
    verificationFailed: "Überprüfung fehlgeschlagen",
    alreadyRecording: "Aufzeichnung läuft bereits",
    invalidArgument: "Ungültige Anfrage",
    sessionDetached: "Sitzung getrennt",
    timeout: "Zeit abgelaufen",
    notSent: "Nicht gesendet",
    unknown: "Ergebnis unbekannt",
    unavailable: "Nicht verfügbar",
    failed: "Aktion fehlgeschlagen",
    interrupted: "Unterbrochen",
    recoverWrongMac:
      "Wechsle zu dem Mac, auf dem du begonnen hast, oder suche das Ziel erneut auf diesem Mac.",
    recoverFocus: "Für diese Aktion muss die App im Vordergrund sein.",
    recoverStaleSnapshot: "Lies das Ziel erneut aus, um die Referenzen zu aktualisieren.",
    recoverTargetNotFound: "Suche das Ziel erneut, bevor du fortfährst.",
    recoverAmbiguousTarget:
      "Verwende einen eindeutigeren Namen, Text oder eine genauere Referenz für das Steuerelement.",
    recoverTargetChanged: "Das Ziel hat sich geändert. Prüfe es, bevor du es erneut versuchst.",
    recoverVerificationFailed: "Prüfe den aktuellen Zustand, bevor du fortfährst.",
    recoverAlreadyRecording: "Stoppe die laufende Ablaufaufzeichnung, bevor du eine neue startest.",
    recoverInvalidArgument: "Passe die Angaben der Anfrage an und versuche es erneut.",
    recoverSessionDetached: "Prüfe den Mac erneut, bevor du weiterarbeitest.",
    recoverWaitTimeout: "Das Warten endete, bevor die Bedingung erfüllt war.",
    recoverTimeout:
      "Die Anfrage hat das Zeitlimit überschritten. Prüfe das Ziel, bevor du es erneut versuchst.",
    recoverNotSent: "Macuse hat die Aktion nicht gesendet.",
    recoverUnknown:
      "Die Aktion wurde möglicherweise ausgeführt. Prüfe das Ziel, bevor du es erneut versuchst.",
    recoverUnavailable:
      "Macuse konnte die App nicht erreichen oder die gewünschte Funktion nicht nutzen.",
    recoverFailed:
      "Macuse konnte den Vorgang nicht abschließen. Prüfe, was ausgeführt wurde, bevor du es erneut versuchst.",
    recoverInterrupted: "Die Anfrage wurde unterbrochen. Prüfe das Ziel, bevor du fortfährst.",
    step: (position: number, text: string) => `${position}. ${text}`,
    notRun: (action: string) => `Nicht ausgeführt: ${action}`,
    stepFailed: (action: string) => `Fehlgeschlagen: ${action}`,
    incomplete: (action: string) => `Nicht bestätigt: ${action}`,
    queued: (action: string) => `${action} · Eingereiht`,
    kindTitle: "Macuse",
    hiddenLine: "Agenten hier und darunter können Macuse nicht verwenden.",
    tickRead: "Macuse-Einstellungen ansehen",
    tickEdit: "Macuse-Einstellungen ändern und Werkzeuge ein- oder ausschalten",
    settingsNote:
      "Macuse-Werkzeuge sind nur verfügbar, wenn die Sitzung auf einem Mac mit Apple Silicon läuft. Einstellungen in einem näheren Arbeitsbereich haben Vorrang.",
    groupDirectTools: "Mac-Steuerung",
    groupRecordingTools: "Ablaufaufzeichnung",
    groupRuntime: "Verbindung & Berechtigungen",
    toolList: "Ziele auflisten",
    toolListNote: "Laufende Apps, Fenster, Bildschirme und Browser-Tabs auflisten.",
    toolObserve: "Bildschirm & Oberfläche lesen",
    toolObserveNote:
      "App-Steuerelemente, Bildschirmtext, Zwischenablage und Bildschirmfotos auslesen.",
    toolAct: "Aktionen ausführen",
    toolActNote:
      "Klicken, tippen, Menüs und Fenster steuern sowie angemeldete Browser-Tabs automatisieren.",
    toolWait: "Auf Änderungen warten",
    toolWaitNote:
      "Auf Änderungen an Fenstern, Steuerelementen, Bildschirmtext oder der Zwischenablage warten.",
    toolReset: "Sitzung zurücksetzen",
    toolResetNote:
      "Gespeicherte Bildschirmreferenzen leeren oder Macuse auf diesem Mac neu starten.",
    toolRecordStart: "Ablaufaufzeichnung starten",
    toolRecordStartNote:
      "Einen Desktop-Ablauf mit Zeitstempeln zur Prüfung oder Wiedergabe aufzeichnen.",
    toolRecordStartRequiresStop:
      "Aktiviere zuerst „Ablaufaufzeichnung stoppen“, damit laufende Aufzeichnungen jederzeit beendet werden können.",
    toolRecordStatus: "Aufzeichnungsstatus prüfen",
    toolRecordStatusNote:
      "Prüfen, ob eine Ablaufaufzeichnung läuft und wie viele Schritte erfasst wurden.",
    toolRecordStop: "Ablaufaufzeichnung stoppen",
    toolRecordStopNote:
      "Die laufende Ablaufaufzeichnung stoppen und ihre Zusammenfassung zurückgeben.",
    idleTimeoutMs: "Zeitlimit bei Inaktivität",
    idleTimeoutMsNote:
      "Millisekunden ohne Aktivität, bevor Macuse die Verbindung trennt. Leer lassen für das konfigurierte Zeitlimit dieses Macs (standardmäßig 5 Minuten) oder 0 eingeben, um die Trennung bei Inaktivität zu deaktivieren.",
    idleTimeoutPlaceholder: "Mac-Standard",
    idleTimeoutDefaultValue: "Mac-Standard",
    idleTimeoutDisabledValue: "Aus (keine Trennung bei Inaktivität)",
    idleTimeoutValue: (ms: number) => `${formatNumber(ms)} ms`,
    idleTimeoutInvalid:
      "Gib eine ganze Zahl in Millisekunden zwischen 0 und 2.147.483.647 ein oder lass das Feld für den Standard leer.",
    permissionPrompts: "macOS-Berechtigungsabfragen",
    permissionPromptsNote:
      "Legt fest, ob Macuse bei der ersten Verwendung nach Berechtigungen für Bedienungshilfen und Bildschirmaufnahme fragt oder dem Standard dieses Macs folgt.",
    permissionPromptsDefault: "Standard des Macs",
    permissionPromptsOn: "Ein",
    permissionPromptsOff: "Aus",
    save: "Speichern",
  },
});

export type MacuseTranslator = Translator<typeof messages.namespace, MessagesOf<typeof messages>>;

export const SURFACE_SCOPES: ReadonlySet<string> = new Set(EN_SURFACES.keys());
export const MACUSE_VERB_KEYS: readonly string[] = [...EN_VERBS.keys()];
export const MACUSE_DE_VERB_KEYS: readonly string[] = [...DE_VERBS.keys()];
export const MACUSE_CONDITION_KEYS: readonly string[] = [...EN_CONDITIONS.keys()];
export const MACUSE_DE_CONDITION_KEYS: readonly string[] = [...DE_CONDITIONS.keys()];
export const MACUSE_DE_SURFACE_KEYS: readonly string[] = [...DE_SURFACES.keys()];
