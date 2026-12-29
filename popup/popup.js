/**
 * Tab Lock – Focus Mode - Popup UI logic
 */

const lockToggle = document.getElementById("lockToggle");
const lockIcon = document.getElementById("lockIcon");
const lockLabel = document.getElementById("lockLabel");
const tabInfo = document.getElementById("tabInfo");
const lockedBanner = document.getElementById("lockedBanner");
const taskInput = document.getElementById("taskInput");
const taskInputWrap = document.getElementById("taskInputWrap");
const taskDisplay = document.getElementById("taskDisplay");
const taskDisplayText = document.getElementById("taskDisplayText");
const leaveDomainWarning = document.getElementById("leaveDomainWarning");
const unlockConfirm = document.getElementById("unlockConfirm");
const unlockCancel = document.getElementById("unlockCancel");
const unlockConfirmBtn = document.getElementById("unlockConfirmBtn");
const MESSAGE_TIMEOUT_MS = 4000;
const LOCKED_TITLE_PREFIX = "🔒 Locked · ";
const LOCKED_TITLE_ONLY = "🔒 Locked";

function sendMessage(action, data = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve(response);
    };
    const timeoutId = window.setTimeout(() => {
      finish({ error: "Tab Lock did not respond. Reload the extension and try again." });
    }, MESSAGE_TIMEOUT_MS);

    try {
      chrome.runtime.sendMessage({ action, ...data }, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) {
          finish({ error: "Tab Lock could not start. Reload the extension and try again." });
          return;
        }
        finish(response || { error: "Tab Lock returned no response." });
      });
    } catch (_) {
      finish({ error: "Tab Lock could not start. Reload the extension and try again." });
    }
  });
}

/** The popup's current window is the window that opened it. The service worker's is not. */
async function currentWindowTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch (_) {
    return null;
  }
}

let _prevInSession = false;
let unlockConfirmOpen = false;

function displayTabTitle(title) {
  let value = String(title || "");
  while (value.startsWith(LOCKED_TITLE_PREFIX)) value = value.slice(LOCKED_TITLE_PREFIX.length);
  if (value === LOCKED_TITLE_ONLY) return "Untitled";
  return value;
}

function setUnlockConfirmOpen(open) {
  unlockConfirmOpen = Boolean(open);
  unlockConfirm?.classList.toggle("hidden", !unlockConfirmOpen);
  lockToggle.classList.toggle("hidden", unlockConfirmOpen);
}

function updateLockUI(locked, tabTitle, taskText, inSession) {
  lockToggle.classList.toggle("locked", inSession);
  lockIcon.textContent = locked ? "🔒" : "🔓";
  lockLabel.textContent = inSession ? "Unlock Tab" : "Lock Tab";
  const shownTitle = displayTabTitle(tabTitle);
  tabInfo.textContent = shownTitle
    ? `${inSession ? "Locked tab" : "Current tab"}: ${shownTitle}`
    : "Select a tab to lock";
  lockedBanner?.classList.toggle("hidden", !inSession);
  if (!inSession) setUnlockConfirmOpen(false);
  else if (unlockConfirmOpen) setUnlockConfirmOpen(true);

  if (inSession) {
    taskInputWrap.classList.add("hidden");
    if (taskText) {
      taskDisplay.classList.remove("hidden");
      taskDisplayText.textContent = taskText;
    } else {
      taskDisplay.classList.add("hidden");
    }
  } else {
    taskInputWrap.classList.remove("hidden");
    taskDisplay.classList.add("hidden");
    if (_prevInSession) {
      taskInput.value = "";
    }
  }
  _prevInSession = inSession;
}

let refreshGeneration = 0;
async function refreshState() {
  const generation = ++refreshGeneration;
  try {
    const res = await sendMessage("getState");
    if (res.error) {
      tabInfo.textContent = res.error;
      return null;
    }

    const isLocked = res.state.mode === "locked";
    const inSession = res.state.mode === "locked";

    let tabTitle = "";
    if (res.state.lockedTabId) {
      try {
        const tab = await chrome.tabs.get(res.state.lockedTabId);
        tabTitle = tab.title || "Untitled";
      } catch (_) {
        tabTitle = "Tab closed";
      }
    } else {
      const tab = await currentWindowTab();
      tabTitle = tab?.title || "No tab";
    }

    if (generation !== refreshGeneration) return null;
    updateLockUI(isLocked, tabTitle, res.state.taskText || "", inSession);
    if (leaveDomainWarning) {
      leaveDomainWarning.checked = Boolean(res.state.leaveDomainWarning);
    }
    return res;
  } catch (e) {
    tabInfo.textContent = "Error loading state";
    return null;
  }
}

async function unlockTab() {
  if (lockToggle.disabled) return;
  lockToggle.disabled = true;
  if (unlockConfirmBtn) unlockConfirmBtn.disabled = true;
  ++refreshGeneration;
  try {
    const res = await sendMessage("unlockLock", { intent: "unlock" });
    if (res.error) {
      tabInfo.textContent = res.error;
      return;
    }
    setUnlockConfirmOpen(false);
    await refreshState();
  } finally {
    lockToggle.disabled = false;
    if (unlockConfirmBtn) unlockConfirmBtn.disabled = false;
  }
}

lockToggle.addEventListener("click", async () => {
  if (lockToggle.disabled) return;
  const task = taskInput.value.trim();
  taskInput.classList.remove("error");

  const intent = lockToggle.classList.contains("locked") ? "unlock" : "lock";
  if (intent === "unlock") {
    setUnlockConfirmOpen(true);
    return;
  }

  lockToggle.disabled = true;
  ++refreshGeneration;
  try {
    const tab = await currentWindowTab();
    const res = await sendMessage("toggleLock", {
      taskText: task,
      intent,
      tabId: tab?.id,
    });
    if (res.error) {
      tabInfo.textContent = res.error;
      return;
    }
    await refreshState();
  } finally {
    lockToggle.disabled = false;
  }
});

unlockCancel?.addEventListener("click", () => {
  setUnlockConfirmOpen(false);
});

unlockConfirmBtn?.addEventListener("click", () => {
  unlockTab();
});

taskInput.addEventListener("input", () => {
  taskInput.classList.remove("error");
});

leaveDomainWarning?.addEventListener("change", async () => {
  const res = await sendMessage("setLeaveDomainWarning", {
    value: leaveDomainWarning.checked,
  });
  if (res?.error) tabInfo.textContent = res.error;
  await refreshState();
});

refreshState();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes["unswitch-state"]) {
    refreshState();
  }
});
const timerInterval = setInterval(refreshState, 1000);

window.addEventListener("unload", () => clearInterval(timerInterval));
