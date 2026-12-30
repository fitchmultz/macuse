import { isObject, isUnknownArray } from "./guards.mjs";

/** @typedef {{left: number, top: number, right: number, bottom: number}} Rect */
/** @typedef {{left: number, top: number, width: number, height: number}} Bounds */

/** @param {unknown} value @returns {value is number} */
const finite = (value) => typeof value === "number" && Number.isFinite(value);

/** @param {unknown} value @returns {{x: number, y: number, width: number, height: number} | undefined} */
function rawBox(value) {
  if (!isObject(value)) {
    return;
  }
  const { x, y, width, height } = value;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) {
    return;
  }
  return { x, y, width, height };
}

/** @param {Rect} box @returns {Rect | undefined} */
function safeRect(box) {
  const values = [box.left, box.top, box.right, box.bottom];
  if (!values.every(Number.isSafeInteger) || box.right <= box.left || box.bottom <= box.top) {
    return;
  }
  return box;
}

// Native and browser bounds share a global top-left origin in logical points.
/** @param {unknown} value @param {boolean} inward @returns {Rect | undefined} */
function rect(value, inward) {
  const box = rawBox(value);
  if (box === undefined) {
    return;
  }
  const start = inward ? Math.ceil : Math.floor;
  const end = inward ? Math.floor : Math.ceil;
  return safeRect({
    left: start(box.x),
    top: start(box.y),
    right: end(box.x + box.width),
    bottom: end(box.y + box.height),
  });
}

/** @param {Rect} a @param {Rect} b */
function intersection(a, b) {
  return {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
}

// Keep free pieces disjoint so overlapping windows never count twice.
/** @param {Rect} area @param {Rect} window */
function subtract(area, window) {
  const { left, top, right, bottom } = intersection(area, window);
  if (right <= left || bottom <= top) {
    return [area];
  }
  return [
    { ...area, bottom: top },
    { ...area, top: bottom },
    { left: area.left, right: left, top, bottom },
    { left: right, right: area.right, top, bottom },
  ].filter((piece) => piece.right > piece.left && piece.bottom > piece.top);
}

/** @param {Rect} screen @param {Rect[]} free @param {number} width @param {number} height */
function placement(screen, free, width, height) {
  // Between edges, exposure varies linearly along each axis. An optimum has
  // each axis flush with a free edge or the edge of the usable display.
  const xs = new Set([screen.left, screen.right - width]);
  const ys = new Set([screen.top, screen.bottom - height]);
  for (const piece of free) {
    xs.add(Math.min(piece.left, screen.right - width));
    xs.add(Math.max(piece.right - width, screen.left));
    ys.add(Math.min(piece.top, screen.bottom - height));
    ys.add(Math.max(piece.bottom - height, screen.top));
  }
  let best = { bounds: { left: screen.left, top: screen.top, width, height }, exposed: 0 };
  for (const left of xs) {
    for (const top of ys) {
      const box = { left, top, right: left + width, bottom: top + height };
      let exposed = 0;
      for (const piece of free) {
        const r = intersection(box, piece);
        exposed += Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
      }
      if (exposed > best.exposed) {
        best = { bounds: { left, top, width, height }, exposed };
      }
      if (exposed === width * height) {
        return { ...best, full: true };
      }
    }
  }
  return { ...best, full: false };
}

/** @param {Rect} screen @param {Rect[]} windows */
function onDisplay(screen, windows) {
  let free = [screen];
  for (const frame of windows) {
    free = free.flatMap((piece) => subtract(piece, frame));
  }
  const width = Math.min(480, screen.right - screen.left);
  const height = Math.min(680, screen.bottom - screen.top);
  const normal = placement(screen, free, width, height);
  if (normal.full) {
    return normal;
  }
  // Prefer a smaller, unobscured form to an overlapping window.
  const compactWidth = Math.min(width, 400);
  const compactHeight = Math.min(height, 560);
  if (compactWidth === width && compactHeight === height) {
    return normal;
  }
  const compact = placement(screen, free, compactWidth, compactHeight);
  return compact.full ? compact : normal;
}

/** @param {unknown} listed @returns {Bounds | undefined} */
function chooseBounds(listed) {
  if (
    !isObject(listed) ||
    !isUnknownArray(listed["displays"]) ||
    !isUnknownArray(listed["windows"])
  ) {
    return;
  }
  const windows = listed["windows"]
    .filter(isObject)
    // Nonstandard layers can span a whole display without obscuring it.
    // Keep normal windows and visible AX windows without a known CG layer.
    .filter((w) => w["visibility"] === "on_screen" && (w["layer"] ?? 0) === 0)
    .map((w) => rect(w["frame"], false))
    .filter((frame) => frame !== undefined);
  const choices = [];
  for (const display of listed["displays"].filter(isObject)) {
    const screen = rect(display["visibleFrame"], true) ?? rect(display["frame"], true);
    if (!screen || screen.right <= screen.left || screen.bottom <= screen.top) {
      continue;
    }
    choices.push(onDisplay(screen, windows));
  }
  choices.sort((a, b) =>
    a.full === b.full ? b.exposed - a.exposed : Number(b.full) - Number(a.full),
  );
  return choices[0]?.bounds;
}

/**
 * @param {Pick<import("./macuse-session.mjs").SessionNativeClient, "call">} client
 * @param {AbortSignal} signal
 */
export async function presentationBounds(client, signal) {
  signal.throwIfAborted();
  const listed = await client
    .call(
      "list",
      {
        includeApps: false,
        includeDisplays: true,
        includeWindows: true,
        includeMinimized: false,
        promptAccessibility: false,
      },
      { signal },
    )
    .catch(() => undefined);
  signal.throwIfAborted();
  return chooseBounds(listed);
}
