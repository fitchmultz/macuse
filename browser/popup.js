const toggle = document.querySelector("#enabled");
const sharing = document.querySelector("#sharing");
const connection = document.querySelector("#connection");
const setup = document.querySelector("#setup");
const tabs = document.querySelector("#tabs");

if (
  !(toggle instanceof HTMLInputElement) ||
  !(setup instanceof HTMLElement) ||
  !sharing ||
  !connection ||
  !tabs
) {
  throw new Error("Missing Macuse profile controls.");
}

const host = chrome.runtime.connect();
host.onMessage.addListener((/** @type {unknown} */ ready) => {
  connection.textContent = ready === true ? "Connected" : "Not connected";
  connection.classList.toggle("connected", ready === true);
  setup.hidden = ready === true;
});

/** @param {boolean} enabled */
const render = (enabled) => {
  toggle.checked = enabled;
  toggle.disabled = false;
  sharing.textContent = enabled ? "Sharing allowed" : "Sharing paused";
};
toggle.addEventListener("change", () => {
  toggle.disabled = true;
  void chrome.storage.local.set({ enabled: toggle.checked }).catch(() => {
    render(!toggle.checked);
    sharing.textContent = "Couldn’t save change";
  });
});
chrome.storage.local.onChanged.addListener((changes) => {
  if (changes.enabled) {
    render(changes.enabled.newValue !== false);
  }
});
render((await chrome.storage.local.get("enabled")).enabled !== false);

const countTabs = () => {
  void chrome.tabs
    .query({ url: ["http://*/*", "https://*/*"] })
    .then((webTabs) => {
      tabs.textContent = `${webTabs.length} open web ${webTabs.length === 1 ? "tab" : "tabs"}`;
    })
    .catch(() => {
      tabs.textContent = "Tab count unavailable";
    });
};
chrome.tabs.onCreated.addListener(countTabs);
chrome.tabs.onRemoved.addListener(countTabs);
chrome.tabs.onUpdated.addListener((_id, change) => {
  if (change.url !== undefined) {
    countTabs();
  }
});
countTabs();
