import { formatNumber } from "@earendil-works/pi-roam/v1";
import {
  capitalizeFirst,
  formatCounts,
  formatTarget,
  type LocaleTargetWords,
} from "./messages-format.ts";
import type { CountTuple } from "./messages.ts";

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

const DE_SPECIAL_HEADLINES = new Map<string, readonly [running: string, past: string]>([
  ["macuse_list", ["Mac-Ziele werden aufgelistet", "Mac-Ziele aufgelistet"]],
  ["tabs", ["Browser-Tabs werden aufgelistet", "Browser-Tabs aufgelistet"]],
  ["macuse_reset", ["Macuse wird zurückgesetzt", "Macuse zurückgesetzt"]],
  ["restart", ["Macuse-Hilfsprogramm wird neu gestartet", "Macuse-Hilfsprogramm neu gestartet"]],
  ["macuse_record_start", ["Ablaufaufzeichnung wird gestartet", "Ablaufaufzeichnung gestartet"]],
  ["macuse_record_status", ["Ablaufaufzeichnung wird geprüft", "Ablaufaufzeichnung geprüft"]],
  ["macuse_record_stop", ["Ablaufaufzeichnung wird gestoppt", "Ablaufaufzeichnung gestoppt"]],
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

const DE_SUMMARIES = new Map<string, readonly [noun: string, verb: string, capitalize?: boolean]>([
  ["macuse_list", ["Mac-Ziele", "geprüft"]],
  ["macuse_observe", ["Mac", "beobachtet"]],
  ["macuse_act", ["Mac", "gesteuert"]],
  ["macuse_wait", ["auf eine Änderung", "gewartet", true]],
]);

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

function deCondition(kind: string, text: string): string {
  if (text !== "" && (kind === "element_present" || kind === "ocr_present")) {
    return `das Erscheinen von „${text}“`;
  }
  if (text !== "" && (kind === "element_absent" || kind === "ocr_absent")) {
    return `das Verschwinden von „${text}“`;
  }
  return DE_CONDITIONS.get(kind) ?? "eine Änderung";
}

const DE_TARGET_WORDS: LocaleTargetWords = {
  surfaces: DE_SURFACES,
  display: "Bildschirm",
  browserTab: "Browser-Tab",
  window: "Fenster",
};

const deTarget = (kind: string, arg: string): string => formatTarget(DE_TARGET_WORDS, kind, arg);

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

export const deCardPack = {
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
  completedOf: (completed: number, total: number): string =>
    `${formatNumber(completed)} von ${formatNumber(total)} abgeschlossen`,
};

export const deMessages = {
  screenshot: "Bildschirmfoto gespeichert",
  noScreenshot: "Kein Bildschirmfoto gespeichert",
  disconnected: "Aufzeichnung beendet.",
  disconnectedFromHost:
    "Die vorherige Ablaufaufzeichnung endete durch einen Neustart oder eine unterbrochene Verbindung zum Mac.",
  disconnectedAcrossHosts: (previousHost: string, currentHost: string): string =>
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
  step: (position: number, text: string): string => `${position}. ${text}`,
  notRun: (action: string): string => `Nicht ausgeführt: ${action}`,
  stepFailed: (action: string): string => `Fehlgeschlagen: ${action}`,
  incomplete: (action: string): string => `Nicht bestätigt: ${action}`,
  queued: (action: string): string => `${action} · Eingereiht`,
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
  toolResetNote: "Gespeicherte Bildschirmreferenzen leeren oder Macuse auf diesem Mac neu starten.",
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
  idleTimeoutValue: (ms: number): string => `${formatNumber(ms)} ms`,
  idleTimeoutInvalid:
    "Gib eine ganze Zahl in Millisekunden zwischen 0 und 2.147.483.647 ein oder lass das Feld für den Standard leer.",
  permissionPrompts: "macOS-Berechtigungsabfragen",
  permissionPromptsNote:
    "Legt fest, ob Macuse bei der ersten Verwendung nach Berechtigungen für Bedienungshilfen und Bildschirmaufnahme fragt oder dem Standard dieses Macs folgt.",
  permissionPromptsDefault: "Standard des Macs",
  permissionPromptsOn: "Ein",
  permissionPromptsOff: "Aus",
  save: "Speichern",
};

export const deVerbKeys: readonly string[] = [...DE_VERBS.keys()];
export const deConditionKeys: readonly string[] = [...DE_CONDITIONS.keys()];
export const deSurfaceKeys: readonly string[] = [...DE_SURFACES.keys()];
