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
const sessionGate = document.getElementById("sessionGate");
const gatePassword = document.getElementById("gatePassword");
const gatePhrase = document.getElementById("gatePhrase");
const gateNote = document.getElementById("gateNote");
const proBadge = document.getElementById("proBadge");
const proLead = document.getElementById("proLead");
const proPlans = document.getElementById("proPlans");
const proMessage = document.getElementById("proMessage");
const licenseKey = document.getElementById("licenseKey");
const activateLicense = document.getElementById("activateLicense");
const openPro = document.getElementById("openPro");

const MESSAGE_TIMEOUT_MS = 4000;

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

function updateLockUI(locked, tabTitle, taskText, inSession) {
  lockToggle.classList.toggle("locked", inSession);
  lockIcon.textContent = locked ? "🔒" : "🔓";
  lockLabel.textContent = inSession ? "Unlock Tab" : "Lock Tab";
  tabInfo.textContent = tabTitle
    ? `${inSession ? "Locked tab" : "Current tab"}: ${tabTitle}`
    : "Select a tab to lock";
  lockedBanner?.classList.toggle("hidden", !inSession);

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
    updateProUI(res.pro, inSession);
    return res;
  } catch (e) {
    tabInfo.textContent = "Error loading state";
    return null;
  }
}

lockToggle.addEventListener("click", async () => {
  if (lockToggle.disabled) return;
  const task = taskInput.value.trim();
  taskInput.classList.remove("error");

  const intent = lockToggle.classList.contains("locked") ? "unlock" : "lock";

  lockToggle.disabled = true;
  ++refreshGeneration;
  try {
    let tabId;
    if (intent === "lock") {
      const tab = await currentWindowTab();
      tabId = tab?.id;
    }
    const res = await sendMessage(intent === "unlock" ? "unlockLock" : "toggleLock", {
      taskText: task,
      intent,
      tabId,
      ...gatePayload(),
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

function gatePayload() {
  return {
    password: gatePassword?.value || "",
    challenge: gatePhrase?.value || "",
  };
}

function updateProUI(pro, inSession) {
  if (!pro || !proBadge) return;
  const gate = pro.sessionGate || {};
  const showGate = inSession && (gate.timedUntil || gate.phrase || gate.password);
  sessionGate?.classList.toggle("hidden", !showGate);
  gatePassword?.classList.toggle("hidden", !gate.password);
  gatePhrase?.classList.toggle("hidden", !gate.phrase);
  if (gate.timedUntil) {
    const clock = new Date(gate.timedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (gateNote) gateNote.textContent = `Strict mode is on until ${clock}. Closing the locked tab still ends the session.`;
  } else if (showGate && gateNote && !gateNote.textContent) {
    gateNote.textContent = "Ending this session needs the field above.";
  }

  proBadge.textContent = pro.entitled ? `Pro${pro.plan ? ` · ${pro.plan}` : ""}` : "Free";
  proPlans?.classList.toggle("hidden", Boolean(pro.entitled));
  document.querySelector(".pro-activate")?.classList.toggle("hidden", Boolean(pro.entitled));
  if (!showGate && gateNote) gateNote.textContent = "";
  if (pro.entitled) {
    proLead.textContent = "Pro is active on this browser. Open settings for strict mode, schedules, stats, and the blocked screen.";
  }

  if (proPlans && proPlans.childElementCount === 0 && Array.isArray(pro.plans)) {
    for (const plan of pro.plans) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "plan-button";
      const title = document.createElement("strong");
      title.textContent = plan.label;
      const detail = document.createElement("span");
      detail.textContent = plan.summary;
      button.append(title, detail);
      button.addEventListener("click", async () => {
        button.disabled = true;
        const res = await sendMessage("startCheckout", { plan: plan.id });
        if (proMessage) {
          proMessage.textContent = res.error || "Checkout opened in a new tab. Paste the license key here when it finishes.";
        }
        button.disabled = false;
      });
      proPlans.append(button);
    }
  }
}

openPro?.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("pro/pro.html") });
});

activateLicense?.addEventListener("click", async () => {
  const res = await sendMessage("activateLicense", { token: licenseKey?.value || "" });
  if (proMessage) proMessage.textContent = res.error || (res.pro?.entitled ? "Pro is active." : "License checked.");
  if (res.pro?.entitled && licenseKey) licenseKey.value = "";
  await refreshState();
});

refreshState();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes["unswitch-state"] || changes["unswitch-license"] || changes["unswitch-pro-settings"])) {
    refreshState();
  }
  if (area === "sync" && changes["unswitch-pro-settings"]) refreshState();
});
const timerInterval = setInterval(refreshState, 1000);

window.addEventListener("unload", () => clearInterval(timerInterval));
