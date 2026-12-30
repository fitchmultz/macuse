import { randomUUID } from "node:crypto";
import { createRuntimeTargets } from "../host-locality.mjs";

/** @import { RuntimeTargets } from "../host-locality.mjs" */
/** @import { DurableExecutionEnv, MacuseDurableOptions, MacuseSessionKey, MacuseSessionLike } from "./types.d.mts" */

/**
 * @typedef {{
 *   session?: MacuseSessionLike | undefined;
 *   readonly conversationKey: string;
 *   readonly rawConversationId: string;
 *   readonly targetId: string | undefined;
 *   sessionId: string;
 *   inFlight: number;
 *   pending?: Promise<MacuseSessionLike> | undefined;
 *   stopping?: Promise<void> | undefined;
 *   observedTargets?: RuntimeTargets | undefined;
 *   epoch?: string | undefined;
 *   readonly liveSnapshots: Set<string>;
 * }} ConversationSlot
 */

/**
 * @typedef {{
 *   readonly rawConversationId: string;
 *   readonly targetId: string | undefined;
 *   readonly keyPromise: Promise<string>;
 *   readonly stopKeys: Set<string>;
 *   stopped: boolean;
 *   readonly reviews: Set<Promise<void>>;
 * }} ConversationOperation
 */

/**
 * @typedef {{
 *   readonly key: string;
 *   readonly rawConversationId: string;
 *   readonly stop: () => Promise<void>;
 *   retrying?: Promise<void> | undefined;
 * }} FailedStop
 */

/** @param {unknown} error @returns {string} */
export const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/** @param {unknown} error @returns {Error} */
const toError = (error) => (error instanceof Error ? error : new Error(String(error)));

/** @param {string} id @returns {Error} */
const ambiguousConversationError = (id) =>
  new Error(
    `Conversation ${id} is ambiguous across stores. Pass { read, context } to stopConversation or call stopSession(key) with a key from activeSessionKeys().`,
  );

/** @type {Set<() => Promise<void>>} */
const activeCleanupStops = new Set();
/** @type {(() => void) | undefined} */
let detachSharedCleanup;
/** @type {Promise<void> | undefined} */
let inFlightCleanup;

/** @returns {() => void} */
function installSharedProcessCleanup() {
  /** @type {readonly NodeJS.Signals[]} */
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const reportError = (/** @type {unknown} */ error) => {
    process.stderr.write(`macuse cleanup failed: ${errorMessage(error)}\n`);
  };
  const detach = () => {
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
    process.off("beforeExit", beforeExit);
    if (detachSharedCleanup === detach) {
      detachSharedCleanup = undefined;
    }
  };
  const runAllStops = () => {
    if (inFlightCleanup !== undefined) {
      return inFlightCleanup;
    }
    const task = (async () => {
      try {
        while (activeCleanupStops.size > 0) {
          const stops = [...activeCleanupStops];
          activeCleanupStops.clear();
          const settled = await Promise.allSettled(stops.map((fn) => fn()));
          for (const item of settled) {
            if (item.status === "rejected") {
              reportError(item.reason);
            }
          }
        }
      } finally {
        inFlightCleanup = undefined;
        if (activeCleanupStops.size === 0) {
          detach();
        }
      }
    })();
    inFlightCleanup = task;
    return task;
  };
  /** @param {NodeJS.Signals} signal */
  const finishSignal = async (signal) => {
    const hasOtherHandler = process.listenerCount(signal) > 1;
    await runAllStops();
    detach();
    if (!hasOtherHandler && process.listenerCount(signal) === 0) {
      process.kill(process.pid, signal);
    }
  };
  /** @param {NodeJS.Signals} signal */
  const onSignal = (signal) => {
    finishSignal(signal).catch(reportError);
  };
  const beforeExit = () => {
    runAllStops().catch(reportError);
  };
  for (const signal of signals) {
    process.prependListener(signal, onSignal);
  }
  process.on("beforeExit", beforeExit);
  return detach;
}

/** @param {() => Promise<void>} stop @returns {() => void} */
function registerProcessCleanup(stop) {
  activeCleanupStops.add(stop);
  detachSharedCleanup ??= installSharedProcessCleanup();
  return () => {
    activeCleanupStops.delete(stop);
    if (
      activeCleanupStops.size === 0 &&
      inFlightCleanup === undefined &&
      detachSharedCleanup !== undefined
    ) {
      detachSharedCleanup();
    }
  };
}

/**
 * @param {MacuseDurableOptions["createSession"]} createSession
 */
export function createConversationRegistry(createSession) {
  /** @type {Map<string, ConversationSlot>} */
  const slots = new Map();
  /** @type {Set<FailedStop>} */
  const failedStops = new Set();
  /** @type {Set<ConversationOperation>} */
  const operations = new Set();
  /** @type {Map<string, Set<Promise<void>>>} */
  const activeReviews = new Map();
  /** @type {(() => void) | undefined} */
  let detachCleanup;
  let drainingAll = 0;

  /** @param {ConversationSlot} slot @returns {boolean} */
  const hasSession = (slot) => Boolean(slot.session || slot.pending || slot.stopping);
  /** @returns {boolean} */
  const hasActiveSessions = () => [...slots.values()].some(hasSession);

  const maybeDetachCleanup = () => {
    if (
      drainingAll === 0 &&
      !hasActiveSessions() &&
      failedStops.size === 0 &&
      detachCleanup !== undefined
    ) {
      detachCleanup();
      detachCleanup = undefined;
    }
  };

  /** @param {FailedStop} entry @returns {Promise<void>} */
  const retryFailedStop = (entry) => {
    if (entry.retrying !== undefined) {
      return entry.retrying;
    }
    const attempt = Promise.resolve()
      .then(() => entry.stop())
      .then(() => {
        failedStops.delete(entry);
        return;
      })
      .finally(() => {
        entry.retrying = undefined;
        maybeDetachCleanup();
      });
    entry.retrying = attempt;
    return attempt;
  };

  /** @param {readonly FailedStop[]} entries @returns {Promise<void>} */
  const retryFailedStops = async (entries) => {
    if (entries.length === 0) {
      return;
    }
    const settled = await Promise.allSettled(
      entries.map((entry) => (failedStops.has(entry) ? retryFailedStop(entry) : Promise.resolve())),
    );
    const rejected = settled.find((item) => item.status === "rejected");
    if (rejected !== undefined) {
      throw toError(rejected.reason);
    }
  };

  /** @param {string} rawConversationId @returns {ConversationOperation[]} */
  const pendingConversations = (rawConversationId) =>
    [...operations].filter(
      (operation) => operation.rawConversationId === rawConversationId && !operation.stopped,
    );

  /**
   * @template T
   * @param {string} rawConversationId
   * @param {(keys: string[]) => Promise<T>} work
   * @returns {Promise<T>}
   */
  const withPendingConversation = async (rawConversationId, work) => {
    const pending = pendingConversations(rawConversationId);
    /** @type {PromiseWithResolvers<void>} */
    const review = Promise.withResolvers();
    // Also fence requests that arrive while the scoped reader is resolving the store.
    const reviews = activeReviews.get(rawConversationId) ?? new Set();
    activeReviews.set(rawConversationId, reviews);
    reviews.add(review.promise);
    for (const operation of pending) {
      operation.reviews.add(review.promise);
    }
    try {
      const settled = await Promise.allSettled(pending.map((operation) => operation.keyPromise));
      return await work(
        settled.flatMap((item) => (item.status === "fulfilled" ? [item.value] : [])),
      );
    } finally {
      for (const operation of pending) {
        operation.reviews.delete(review.promise);
      }
      reviews.delete(review.promise);
      if (reviews.size === 0) {
        activeReviews.delete(rawConversationId);
      }
      review.resolve(undefined);
    }
  };

  /** @param {string} rawConversationId @param {Promise<string>} keyPromise @param {string | undefined} targetId */
  const acquireSlot = async (rawConversationId, keyPromise, targetId) => {
    /** @type {ConversationOperation} */
    const operation = {
      rawConversationId,
      targetId,
      keyPromise,
      stopKeys: new Set(),
      stopped: false,
      reviews: activeReviews.get(rawConversationId) ?? new Set(),
    };
    operations.add(operation);
    const invalidated = (/** @type {string} */ key) =>
      operation.stopped || operation.stopKeys.has(key);
    try {
      const key = await keyPromise;
      while (operation.reviews.size > 0) {
        await Promise.all(operation.reviews);
      }
      if (invalidated(key)) {
        return;
      }
      let slot = slots.get(key);
      let movedFrom;
      let waitedForStop = false;
      while (slot !== undefined) {
        if (slot.targetId === targetId) {
          if (slot.stopping === undefined) {
            break;
          }
          await slot.stopping;
        } else {
          if (waitedForStop) {
            return;
          }
          movedFrom = slot.targetId;
          await (slot.stopping ?? stopKey(key, rawConversationId, operation));
        }
        waitedForStop = true;
        while (operation.reviews.size > 0) {
          await Promise.all(operation.reviews);
        }
        // A second move or a worker teardown can invalidate a call waiting for the old session.
        if (invalidated(key)) {
          return;
        }
        slot = slots.get(key);
      }
      if (slot === undefined) {
        slot = {
          conversationKey: key,
          rawConversationId,
          targetId,
          sessionId: randomUUID(),
          inFlight: 0,
          liveSnapshots: new Set(),
          ...(movedFrom === undefined
            ? {}
            : { observedTargets: createRuntimeTargets("migrated", movedFrom) }),
        };
        slots.set(key, slot);
      }
      slot.inFlight += 1;
      return { slot, movedFrom };
    } finally {
      operations.delete(operation);
    }
  };

  /**
   * @param {ConversationSlot} slot
   * @param {string} checkedSessionId
   * @returns {boolean}
   */
  const isSlotCurrent = (slot, checkedSessionId) =>
    slots.get(slot.conversationKey) === slot &&
    slot.stopping === undefined &&
    slot.sessionId === checkedSessionId;

  /** @param {ConversationSlot} slot @returns {Promise<void>} */
  const stopSlot = (slot) => {
    const key = slot.conversationKey;
    if (slot.stopping !== undefined) {
      return slot.stopping;
    }
    const owned = slot.pending;
    slot.pending = undefined;
    slot.session = undefined;
    slot.sessionId = randomUUID();
    slot.observedTargets = undefined;
    slot.liveSnapshots.clear();
    if (owned === undefined) {
      slots.delete(key);
      maybeDetachCleanup();
      return Promise.resolve();
    }
    slot.stopping = (async () => {
      /** @type {MacuseSessionLike | undefined} */
      let current;
      try {
        current = await owned;
      } catch {
        current = undefined;
      }
      try {
        if (current !== undefined) {
          try {
            await current.stop();
          } catch (error) {
            failedStops.add({
              key,
              rawConversationId: slot.rawConversationId,
              stop: () => current.stop(),
            });
            detachCleanup ??= registerProcessCleanup(stopAll);
            throw error;
          }
        }
      } finally {
        slot.stopping = undefined;
        if (slots.get(key) === slot && slot.pending === undefined) {
          slots.delete(key);
        }
        maybeDetachCleanup();
      }
    })();
    return slot.stopping;
  };

  /**
   * @param {string} key
   * @param {string} [rawConversationId]
   * @param {ConversationOperation} [moving]
   * @returns {Promise<void>}
   */
  const stopKey = async (key, rawConversationId, moving) => {
    const slot = slots.get(key);
    const priorFailed = [...failedStops].filter((entry) => entry.key === key);
    const rawId = rawConversationId ?? slot?.rawConversationId ?? priorFailed[0]?.rawConversationId;
    if (rawId !== undefined) {
      for (const operation of operations) {
        if (
          operation.rawConversationId === rawId &&
          (moving === undefined || operation.targetId !== moving.targetId)
        ) {
          operation.stopKeys.add(key);
        }
      }
    }
    if (slot === undefined) {
      await retryFailedStops(priorFailed);
      return;
    }
    if (priorFailed.length === 0) {
      await stopSlot(slot);
      return;
    }
    const settled = await Promise.allSettled([stopSlot(slot), retryFailedStops(priorFailed)]);
    const rejected = settled.find((item) => item.status === "rejected");
    if (rejected !== undefined) {
      throw toError(rejected.reason);
    }
  };

  /** @param {string} key @returns {key is MacuseSessionKey} */
  const isActiveSessionKey = (key) => {
    const slot = slots.get(key);
    return slot?.session !== undefined || slot?.pending !== undefined;
  };
  /** @param {string} key @returns {boolean} */
  const isStoppableSessionKey = (key) => {
    const slot = slots.get(key);
    return slot !== undefined && (hasSession(slot) || slot.inFlight > 0);
  };
  const activeSessionKeys = () => [...slots.keys()].filter(isActiveSessionKey);

  /** @param {ConversationSlot} slot */
  const discardIdleSlot = (slot) => {
    if (slot.inFlight > 0 || hasSession(slot) || slots.get(slot.conversationKey) !== slot) {
      return;
    }
    slots.delete(slot.conversationKey);
    maybeDetachCleanup();
  };

  /** @param {unknown} conversationId @returns {Promise<void>} */
  const stopConversation = async (conversationId) => {
    const id = String(conversationId);
    if (slots.has(id) || [...failedStops].some((entry) => entry.key === id)) {
      return stopKey(id);
    }
    const matchSet = new Set(
      [...slots.keys()].filter(
        (key) => isStoppableSessionKey(key) && slots.get(key)?.rawConversationId === id,
      ),
    );
    for (const entry of failedStops) {
      if (entry.rawConversationId === id) {
        matchSet.add(entry.key);
      }
    }
    const matches = [...matchSet];
    if (matches.length > 1) {
      throw ambiguousConversationError(id);
    }
    const pending = pendingConversations(id);
    if (pending.length === 0) {
      if (matches[0] !== undefined) {
        await stopKey(matches[0]);
      }
      return;
    }
    if (pending.length === 1 && matches.length === 0) {
      const [operation] = pending;
      if (operation !== undefined) {
        operation.stopped = true;
      }
      return;
    }
    await withPendingConversation(id, async (resolved) => {
      const keys = new Set([...matches, ...resolved]);
      if (keys.size > 1) {
        throw ambiguousConversationError(id);
      }
      const [key] = keys;
      if (key !== undefined) {
        await stopKey(key, id);
      }
    });
  };

  /** @returns {Promise<void>} */
  const stopAll = async () => {
    /** @type {Error | undefined} */
    let firstError;
    const priorFailed = [...failedStops];
    drainingAll += 1;
    try {
      while (true) {
        for (const operation of operations) {
          operation.stopped = true;
        }
        if (slots.size === 0) {
          break;
        }
        const keys = [...slots.keys()];
        const settled = await Promise.allSettled(
          keys.map((key) => {
            const slot = slots.get(key);
            return slot === undefined ? Promise.resolve() : stopSlot(slot);
          }),
        );
        const rejected = settled.find((item) => item.status === "rejected");
        if (rejected !== undefined) {
          firstError ??= toError(rejected.reason);
        }
      }
      try {
        await retryFailedStops(priorFailed);
      } catch (error) {
        firstError ??= toError(error);
      }
      if (firstError !== undefined) {
        throw firstError;
      }
    } finally {
      drainingAll -= 1;
      maybeDetachCleanup();
    }
  };

  /**
   * @param {ConversationSlot} slot
   * @param {Promise<MacuseSessionLike>} pending
   * @param {string} checkedSessionId
   * @returns {boolean}
   */
  const isPendingCurrent = (slot, pending, checkedSessionId) =>
    slot.pending === pending && isSlotCurrent(slot, checkedSessionId);

  /**
   * @param {string} cwd
   * @param {DurableExecutionEnv | undefined} env
   * @param {ConversationSlot} expectedSlot
   * @param {string} checkedSessionId
   * @returns {Promise<MacuseSessionLike>}
   */
  const getOrCreateSession = async (cwd, env, expectedSlot, checkedSessionId) => {
    if (createSession === undefined) {
      throw new Error("Macuse session factory is not configured.");
    }
    if (!isSlotCurrent(expectedSlot, checkedSessionId)) {
      throw new Error("Macuse local session was detached or restarted before dispatch.");
    }
    if (expectedSlot.session !== undefined) {
      return expectedSlot.session;
    }
    if (expectedSlot.pending === undefined) {
      /** @type {Promise<MacuseSessionLike>} */
      const pending = Promise.resolve().then(() => {
        if (!isPendingCurrent(expectedSlot, pending, checkedSessionId)) {
          throw new Error("Macuse local session was detached or restarted before dispatch.");
        }
        return createSession(env === undefined ? { cwd } : { cwd, env }, () => {
          if (
            slots.get(expectedSlot.conversationKey) === expectedSlot &&
            expectedSlot.pending === pending
          ) {
            void stopSlot(expectedSlot).catch(() => undefined);
          }
        });
      });
      expectedSlot.pending = pending;
    }
    detachCleanup ??= registerProcessCleanup(stopAll);
    const owned = expectedSlot.pending;
    const current = await owned.catch((/** @type {unknown} */ error) => {
      if (expectedSlot.pending === owned) {
        expectedSlot.pending = undefined;
        maybeDetachCleanup();
      }
      throw error;
    });
    if (expectedSlot.pending !== owned || !isSlotCurrent(expectedSlot, checkedSessionId)) {
      throw new Error("Macuse session stopped or restarted before dispatch.");
    }
    expectedSlot.session = current;
    return current;
  };

  return {
    activeReviews,
    acquireSlot,
    withPendingConversation,
    isSlotCurrent,
    getOrCreateSession,
    stopKey,
    stopConversation,
    stopAll,
    activeSessionKeys,
    discardIdleSlot,
  };
}
