const toggle = document.querySelector("#enabled");
const sharing = document.querySelector("#sharing");
const retry = document.querySelector("#retry");
const connection = document.querySelector("#connection");
const setup = document.querySelector("#setup");
const tabs = document.querySelector("#tabs");

if (
  !(toggle instanceof HTMLInputElement) ||
  !(retry instanceof HTMLButtonElement) ||
  !(setup instanceof HTMLElement) ||
  !sharing ||
  !connection ||
  !tabs
) {
  throw new Error("Missing Macuse profile controls.");
}

const host = chrome.runtime.connect();
/** @typedef {"connecting" | "connected" | "unavailable"} ConnectionStatus */
/** @param {unknown} message @returns {ConnectionStatus} */
const connectionStatus = (message) => {
  if (typeof message === "object" && message !== null && "status" in message) {
    const { status } = message;
    if (status === "connecting" || status === "connected" || status === "unavailable") {
      return status;
    }
  }
  return "unavailable";
};
/** @param {ConnectionStatus} status */
const setConnection = (status) => {
  let text = "Not connected";
  if (status === "connected") {
    text = "Connected";
  } else if (status === "connecting") {
    text = "Connecting…";
  }
  connection.textContent = text;
  connection.classList.toggle("connected", status === "connected");
  setup.hidden = status !== "unavailable";
};
host.onMessage.addListener((/** @type {unknown} */ message) => {
  setConnection(connectionStatus(message));
});
host.onDisconnect.addListener(() => {
  setConnection("unavailable");
});
setConnection("connecting");

let enabledVersion = 0;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let retryTimer;

const clearRetry = () => {
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
};

/** @param {boolean} enabled */
const render = (enabled) => {
  enabledVersion += 1;
  clearRetry();
  retry.hidden = true;
  retry.disabled = false;
  toggle.checked = enabled;
  toggle.disabled = false;
  sharing.textContent = enabled ? "Sharing allowed" : "Sharing paused";
};

/** @param {boolean} allowRetry */
const loadEnabled = (allowRetry) => {
  clearRetry();
  const version = ++enabledVersion;
  toggle.disabled = true;
  retry.disabled = true;
  let reading;
  try {
    reading = Promise.resolve(chrome.storage.local.get("enabled"));
  } catch {
    reading = Promise.reject(new Error("Sharing status unavailable."));
  }
  void reading
    .then((stored) => {
      if (version === enabledVersion) {
        render(stored.enabled !== false);
      }
    })
    .catch(() => {
      if (version !== enabledVersion) {
        return;
      }
      sharing.textContent = "Sharing status unavailable";
      if (allowRetry) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          loadEnabled(false);
        }, 250);
        return;
      }
      retry.hidden = false;
      retry.disabled = false;
    });
};

retry.addEventListener("click", () => {
  loadEnabled(false);
});
toggle.addEventListener("change", () => {
  const version = ++enabledVersion;
  const enabled = toggle.checked;
  toggle.disabled = true;
  let writing;
  try {
    writing = chrome.storage.local.set({ enabled });
  } catch (error) {
    writing = Promise.reject(error);
  }
  void writing
    .then(() => {
      if (version === enabledVersion) {
        render(enabled);
      }
    })
    .catch(() => {
      if (version === enabledVersion) {
        render(!enabled);
        sharing.textContent = "Couldn’t save change";
      }
    });
});
chrome.storage.local.onChanged.addListener((changes) => {
  if (changes.enabled) {
    render(changes.enabled.newValue !== false);
  }
});
loadEnabled(true);

let tabCountRequest = 0;
const countTabs = () => {
  const requestId = ++tabCountRequest;
  let querying;
  try {
    querying = chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  } catch (error) {
    querying = Promise.reject(error);
  }
  void querying
    .then((webTabs) => {
      if (requestId === tabCountRequest) {
        tabs.textContent = `${webTabs.length} open web ${webTabs.length === 1 ? "tab" : "tabs"}`;
      }
    })
    .catch(() => {
      if (requestId === tabCountRequest) {
        tabs.textContent = "Tab count unavailable";
      }
    });
};
chrome.tabs.onCreated.addListener(countTabs);
chrome.tabs.onRemoved.addListener(countTabs);
chrome.tabs.onReplaced.addListener(countTabs);
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.url !== undefined) {
    countTabs();
  }
});
countTabs();
