/**
 * Tab Lock – Focus Mode
 * Background service worker. Locks the current tab and returns to it after a switch.
 */

const ALARM_FOCUS = "pomodoro-focus";
const ALARM_BREAK = "pomodoro-break";
const ALARM_RECONCILE = "tab-lock-reconcile";
const STORAGE_KEY = "unswitch-state";
const LIVE_SESSION_KEY = "unswitch-live-session";
const RECONCILE_ATTEMPTS_KEY = "unswitch-reconcile-attempts";
const MAX_TAB_RECONCILE_ATTEMPTS = 5;
/** Long enough for the black lock screen to paint before the focused tab returns. */
const LOCK_SCREEN_MS = 700;

const DEFAULT_STATE = {
  mode: "off",
  lockedTabId: null,
  /** All tab IDs allowed while locked (primary tab plus any tabs added manually). */
  lockedTabIds: null,
  /** Stable identity for each allowed tab so a browser restart can rebind new ids. */
  lockedTabRecords: null,
  lockedWindowId: null,
  taskText: "",
  /** Confirm before leaving the current site from the locked tab. Opt-in to avoid surprise dialogs. */
  leaveDomainWarning: false,
  allowedHosts: null,
  /** True while the locked tab is showing the black lock screen before its page is restored. */
  holdLockScreen: false,
  /** Page to restore when the locked tab goes to another website. */
  focusUrl: "",
};

let state = { ...DEFAULT_STATE };
/** False after a browser restart until saved tabs are rebound to live ids. */
let liveSessionKnown = false;

/**
 * Bumped when a session ends. Tab enforcement captures the value when it is
 * scheduled and bails out if an unlock arrived while it was waiting.
 */
let sessionEpoch = 0;

function invalidateEnforcement() {
  sessionEpoch += 1;
}

/** Serialize stateful events. MV3 may deliver tab, alarm, and popup events concurrently. */
let stateTaskChain = Promise.resolve();
function runStateTask(task, options = {}) {
  const scheduledEpoch = sessionEpoch;
  const run = stateTaskChain.then(async () => {
    await loadState();
    if (options.abortIfUnlocked && sessionEpoch !== scheduledEpoch) return null;
    return task(scheduledEpoch);
  });
  stateTaskChain = run.catch(() => {});
  return run;
}

function runStateEvent(task) {
  runStateTask(task).catch(() => {});
}

/**
 * Load the latest state in the serialized queue, then run browser/UI work outside it.
 * Content-script messaging can remain pending on restricted or discarded tabs; it must
 * never prevent popup commands from reaching the state queue.
 */
function runFreshStateEffect(effect) {
  runStateTask(() => undefined)
    .then(effect)
    .catch(() => {});
}

/** Serialize reminder injection / blocker sync so rapid toggles do not overlap. */
let deferredWorkChain = Promise.resolve();
function queueDeferredWork(fn) {
  deferredWorkChain = deferredWorkChain.then(fn).catch(() => {});
}

async function loadState() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  state = { ...DEFAULT_STATE, ...result[STORAGE_KEY] };
  collapseToCurrentTabLock();
  liveSessionKnown = await hasLiveSession();
  return state;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch (_) {
    return "";
  }
}

function isOtherWebsite(fromUrl, toUrl) {
  const fromHost = hostOf(fromUrl);
  const toHost = hostOf(toUrl);
  if (!fromHost || !toHost) return false;
  if (fromHost === toHost) return false;
  if (toHost.endsWith("." + fromHost) || fromHost.endsWith("." + toHost)) return false;
  return true;
}

function waitForLockScreen() {
  return new Promise((resolve) => setTimeout(resolve, LOCK_SCREEN_MS));
}

/** Paint the black lock screen directly so it appears even if the page script is still starting. */
async function paintLockScreen(tabId) {
  if (!tabId) return;
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content/blocker.css"],
    });
  } catch (_) {}
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const root = document.documentElement;
        if (!root) return false;
        let blocker = document.getElementById("unswitch-blocker");
        if (!blocker) {
          blocker = document.createElement("div");
          blocker.id = "unswitch-blocker";
          blocker.setAttribute("role", "dialog");
          blocker.setAttribute("aria-modal", "true");
          blocker.innerHTML =
            '<div class="unswitch-blocker-shell">' +
            '<span class="unswitch-blocker-icon" aria-hidden="true">🔒</span>' +
            '<div class="unswitch-blocker-badge">Locked</div>' +
            '<h1 class="unswitch-blocker-title" id="unswitch-blocker-title">Tab Locked</h1>' +
            '<p class="unswitch-blocker-copy">Return to your focus tab or unlock Tab Lock to keep browsing.</p>' +
            '<div class="unswitch-blocker-task" hidden></div>' +
            "</div>";
          root.appendChild(blocker);
        }
        blocker.classList.add("unswitch-blocker-active");
        blocker.style.position = "fixed";
        blocker.style.inset = "0";
        blocker.style.zIndex = "2147483647";
        blocker.style.background = "#000";
        blocker.style.display = "grid";
        blocker.style.placeItems = "center";
        blocker.style.padding = "24px";
        blocker.style.fontFamily =
          'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        const shell = blocker.querySelector(".unswitch-blocker-shell");
        if (shell) {
          Object.assign(shell.style, {
            width: "min(440px, 100%)",
            textAlign: "center",
            padding: "36px 32px 28px",
            borderRadius: "22px",
            background: "#16181f",
            border: "1px solid rgba(255,255,255,0.08)",
            color: "#f8fafc",
          });
        }
        const title = blocker.querySelector(".unswitch-blocker-title");
        if (title) {
          Object.assign(title.style, {
            margin: "0 0 10px",
            color: "#f8fafc",
            fontSize: "32px",
            fontWeight: "700",
          });
        }
        const copy = blocker.querySelector(".unswitch-blocker-copy");
        if (copy) {
          Object.assign(copy.style, {
            margin: "0 auto",
            maxWidth: "34ch",
            color: "#a8b0bf",
            fontSize: "14px",
            lineHeight: "1.5",
          });
        }
        const badge = blocker.querySelector(".unswitch-blocker-badge");
        if (badge) {
          Object.assign(badge.style, {
            display: "block",
            width: "fit-content",
            padding: "5px 12px",
            margin: "0 auto 14px",
            borderRadius: "999px",
            border: "1px solid rgba(255,255,255,0.14)",
            background: "rgba(255,255,255,0.04)",
            color: "#f1f5f9",
            fontSize: "11px",
            fontWeight: "700",
            letterSpacing: "0.12em",
            textTransform: "uppercase",
          });
        }
        const icon = blocker.querySelector(".unswitch-blocker-icon");
        if (icon) {
          Object.assign(icon.style, {
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: "44px",
            height: "44px",
            margin: "0 auto 14px",
            borderRadius: "14px",
            background: "rgba(255,255,255,0.04)",
            border: "1px solid rgba(255,255,255,0.08)",
            fontSize: "22px",
            lineHeight: "1",
          });
        }
        const task = blocker.querySelector(".unswitch-blocker-task");
        if (task) {
          Object.assign(task.style, {
            display: task.hidden ? "none" : "block",
            width: "fit-content",
            maxWidth: "100%",
            margin: "22px auto 0",
            padding: "11px 18px",
            borderRadius: "999px",
            background: "#232836",
            border: "1px solid rgba(255,255,255,0.08)",
            color: "#e8edf7",
            fontSize: "13px",
            fontWeight: "600",
          });
        }
        root.classList.add("unswitch-blocked");
        document.body?.classList.add("unswitch-blocked");
        return true;
      },
    });
  } catch (_) {}
}

/** Older sessions may still carry extra allowed tabs or a Pomodoro. Keep only the current tab lock. */
function collapseToCurrentTabLock() {
  if (state.mode === "pomodoro") {
    state.mode = state.lockedTabId && state.pomodoroState !== "break" ? "locked" : "off";
  }
  if (state.mode !== "locked") {
    if (state.mode !== "off") state.mode = "off";
  }
  if (state.lockedTabId) {
    state.lockedTabIds = [state.lockedTabId];
    const records = Array.isArray(state.lockedTabRecords) ? state.lockedTabRecords : [];
    const primary =
      records.find((record) => record && record.id === state.lockedTabId) ||
      records.find((record) => record && record.primary) ||
      null;
    state.lockedTabRecords = primary
      ? [{
          id: state.lockedTabId,
          url: primary.url || "",
          windowId: primary.windowId ?? state.lockedWindowId ?? null,
          index: typeof primary.index === "number" ? primary.index : null,
          primary: true,
        }]
      : state.lockedTabRecords;
  }
  state.allowedHosts = null;
  state.wrongTabInterstitial = "none";
  state.pomodoroPhase = 0;
  state.pomodoroState = null;
  state.pomodoroEndTime = null;
  state.pomodoroBreakDuration = null;
  state.pomodoroCycle = null;
  state.pomodoroSound = null;
}

async function noteSessionFocus() {}

async function noteSessionPause() {}

async function noteSwitchAttempt() {}

async function armStrictIfNeeded() {}

function getLockedTabIdsArray() {
  if (state.lockedTabIds?.length) return state.lockedTabIds;
  return state.lockedTabId ? [state.lockedTabId] : [];
}

function getLockedTabIdSet() {
  return new Set(getLockedTabIdsArray());
}

function recordsFromState() {
  const ids = getLockedTabIdsArray();
  const previous = state.lockedTabRecords || [];
  return ids.map((id) => {
    let prev = null;
    for (const record of previous) {
      if (record && record.id === id) {
        prev = record;
        break;
      }
    }
    return {
      id,
      url: prev?.url || "",
      windowId: prev?.windowId ?? (id === state.lockedTabId ? state.lockedWindowId : null),
      index: typeof prev?.index === "number" ? prev.index : null,
      primary: id === state.lockedTabId,
    };
  });
}

function tabUrl(tab) {
  const url = tab?.url || "";
  // Restored tabs often report about:blank until pendingUrl is committed.
  if (!url || url === "about:blank") return tab?.pendingUrl || "";
  return url;
}

function tabLooksUnrestored(tab) {
  const url = tab?.url || "";
  return !url || url === "about:blank";
}

function recordFromTab(tab, primary) {
  return {
    id: tab.id,
    url: tabUrl(tab),
    windowId: tab.windowId ?? null,
    index: typeof tab.index === "number" ? tab.index : null,
    primary: Boolean(primary),
  };
}

function applyLockedRecords(records) {
  const primary = records.find((record) => record.primary) || records[0];
  state.lockedTabRecords = records.map((record) => ({
    id: record.id,
    url: record.url || "",
    windowId: record.windowId ?? null,
    index: typeof record.index === "number" ? record.index : null,
    primary: record.id === primary.id,
  }));
  state.lockedTabId = primary.id;
  state.lockedTabIds = state.lockedTabRecords.map((record) => record.id);
  state.lockedWindowId = primary.windowId ?? null;
}

function lockedIdentityChanged(nextRecords) {
  const current = recordsFromState();
  if (current.length !== nextRecords.length) return true;
  for (let i = 0; i < current.length; i += 1) {
    const left = current[i];
    const right = nextRecords[i];
    if (left.id !== right.id) return true;
    if ((left.url || "") !== (right.url || "")) return true;
    if ((left.windowId ?? null) !== (right.windowId ?? null)) return true;
  }
  return false;
}

async function saveState() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const disk = result[STORAGE_KEY] || {};
  const patch = Object.fromEntries(Object.entries(state).filter(([, v]) => v !== undefined));
  const merged = { ...disk, ...patch };
  state = { ...DEFAULT_STATE, ...merged };
  collapseToCurrentTabLock();
  if (state.lockedTabId) state.lockedTabIds = [state.lockedTabId];
  await chrome.storage.local.set({ [STORAGE_KEY]: { ...state } });
}

async function sessionGet(key) {
  if (!chrome.storage?.session?.get) return undefined;
  try {
    const result = await chrome.storage.session.get(key);
    return result ? result[key] : undefined;
  } catch (_) {
    return undefined;
  }
}

async function sessionSet(values) {
  if (!chrome.storage?.session?.set) return;
  try {
    await chrome.storage.session.set(values);
  } catch (_) {}
}

async function sessionRemove(key) {
  if (!chrome.storage?.session?.remove) return;
  try {
    await chrome.storage.session.remove(key);
  } catch (_) {}
}

/** Session storage dies with the browser, so a missing marker means tab ids may have been reused. */
async function hasLiveSession() {
  if (!chrome.storage?.session?.get) return true;
  return Boolean(await sessionGet(LIVE_SESSION_KEY));
}

async function markLiveSession() {
  await sessionSet({
    [LIVE_SESSION_KEY]: { ids: getLockedTabIdsArray().slice(), at: Date.now() },
  });
  await sessionRemove(RECONCILE_ATTEMPTS_KEY);
  liveSessionKnown = true;
}

async function clearLiveSession() {
  await sessionRemove(LIVE_SESSION_KEY);
  await sessionRemove(RECONCILE_ATTEMPTS_KEY);
  liveSessionKnown = false;
}

function isTabLockActive() {
  return state.mode === "locked" && state.lockedTabId;
}

function isSessionActive() {
  return state.mode === "locked";
}

function shouldBlockTab(tabId) {
  // Stale ids from the previous browser session must not block whatever tab reused them.
  if (isSessionActive() && !liveSessionKnown) return false;
  if (!isTabLockActive() || !tabId) return false;
  if (!getLockedTabIdSet().has(tabId)) return true;
  return Boolean(state.holdLockScreen);
}

function shouldWarnOnLeaveDomain(tabId) {
  return Boolean(
    state.leaveDomainWarning &&
      isTabLockActive() &&
      tabId &&
      getLockedTabIdSet().has(tabId)
  );
}

async function readAlarm(name) {
  if (typeof chrome.alarms?.get !== "function") return null;
  try {
    return await chrome.alarms.get(name);
  } catch (_) {
    return null;
  }
}

async function clearPomodoroAlarms() {
  await Promise.all([
    chrome.alarms.clear(ALARM_FOCUS),
    chrome.alarms.clear(ALARM_BREAK),
    chrome.alarms.clear(ALARM_RECONCILE),
  ]);
}

async function ensurePomodoroArmed() {
  return false;
}

function resolveLockedRecords(openTabs) {
  const records = recordsFromState();
  const tabs = [];
  for (const tab of openTabs || []) {
    if (tab && tab.id != null) tabs.push(tab);
  }
  const used = new Set();
  const resolved = [];
  const findTab = (predicate) => {
    for (const tab of tabs) {
      if (predicate(tab)) return tab;
    }
    return null;
  };

  let unmatched = 0;
  for (const record of records) {
    let match = findTab(
      (tab) => !used.has(tab.id) && tab.id === record.id && (!record.url || tabUrl(tab) === record.url)
    );
    if (!match && record.url) {
      match = findTab(
        (tab) =>
          !used.has(tab.id) &&
          record.index != null &&
          tab.index === record.index &&
          tabUrl(tab) === record.url
      );
      if (!match) {
        match = findTab((tab) => !used.has(tab.id) && tabUrl(tab) === record.url);
      }
    }
    if (!match) {
      unmatched += 1;
      continue;
    }
    used.add(match.id);
    resolved.push({
      id: match.id,
      url: tabUrl(match) || record.url || "",
      windowId: match.windowId ?? null,
      index: typeof match.index === "number" ? match.index : record.index,
      primary: record.primary,
    });
  }

  if (!resolved.some((record) => record.primary)) return null;
  // A background window may still be restoring. Dropping its allowed tab now would be permanent.
  if (unmatched > 0 && tabs.some(tabLooksUnrestored)) return null;
  return resolved;
}

async function scheduleReconcileRetry(openTabs) {
  const pending = await readAlarm(ALARM_RECONCILE);
  if (pending) return;
  const unrestored = (openTabs || []).some(tabLooksUnrestored);
  const currentAttempt = await sessionGet(RECONCILE_ATTEMPTS_KEY);
  const attempt = (typeof currentAttempt === "number" ? currentAttempt : 0) + 1;
  await sessionSet({ [RECONCILE_ATTEMPTS_KEY]: attempt });
  // Blank restored tabs are not evidence the focus tab is gone. Wait longer before ending it.
  const limit = unrestored ? 30 : MAX_TAB_RECONCILE_ATTEMPTS;
  if (attempt >= limit) {
    await disableLock();
    return;
  }
  await chrome.alarms.create(ALARM_RECONCILE, { when: Date.now() + (unrestored ? 2000 : 1000) });
}

async function reconcileTabsAfterRestart() {
  if (!isSessionActive() || (await hasLiveSession())) return false;
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (_) {
    tabs = [];
  }
  const resolved = resolveLockedRecords(tabs);
  if (!resolved) {
    await scheduleReconcileRetry(tabs);
    return false;
  }
  if (lockedIdentityChanged(resolved)) {
    applyLockedRecords(resolved);
    await saveState();
  }
  await markLiveSession();
  await chrome.alarms.clear(ALARM_RECONCILE);
  return true;
}

async function refreshOpenLockedTabs() {
  if (!isSessionActive() || !(await hasLiveSession())) return false;
  const next = [];
  for (const record of recordsFromState()) {
    try {
      const tab = await chrome.tabs.get(record.id);
      next.push({
        id: tab.id,
        url: tabUrl(tab) || record.url || "",
        windowId: tab.windowId ?? record.windowId ?? null,
        primary: record.primary,
      });
    } catch (_) {
      // Closed while the worker was suspended, so the removal event never landed.
    }
  }
  if (!next.some((record) => record.id === state.lockedTabId)) {
    await disableLock();
    return true;
  }
  if (!lockedIdentityChanged(next)) return false;
  applyLockedRecords(next);
  await saveState();
  return true;
}

async function healTabs() {
  if (!isSessionActive()) return;
  if (await hasLiveSession()) {
    await refreshOpenLockedTabs();
    return;
  }
  await reconcileTabsAfterRestart();
}

async function sendTabMessage(tabId, message) {
  try {
    let timeoutId;
    await Promise.race([
      chrome.tabs.sendMessage(tabId, message),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("Tab message timed out")), 1500);
      }),
    ]);
    clearTimeout(timeoutId);
    return true;
  } catch (_) {
    return false;
  }
}

async function syncBlockStateForTab(tabId) {
  if (!tabId) return;
  const blockMessage = {
    action: "unswitch-set-block-state",
    blocked: shouldBlockTab(tabId),
  };
  const warningMessage = {
    action: "unswitch-set-leave-domain-warning-state",
    enabled: shouldWarnOnLeaveDomain(tabId),
  };

  // Static content scripts handle normal pages. Only inject as a fallback for tabs that
  // were already open when the extension was installed or updated.
  if (!(await sendTabMessage(tabId, blockMessage))) {
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ["content/blocker.css"],
      });
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/blocker.js", "content/leave-domain.js"],
      });
      await sendTabMessage(tabId, blockMessage);
    } catch (_) {
      // Restricted targets (chrome://, the Web Store, extension pages, etc.).
    }
  }
  await sendTabMessage(tabId, warningMessage);
}

async function syncBlockStateForAllTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map((tab) => syncBlockStateForTab(tab.id)));
  } catch (_) {
    // Ignore sync errors
  }
}

function updateIcon() {
  const isLocked = isTabLockActive();
  const iconPrefix = isLocked ? "icon-locked" : "icon-unlocked";
  chrome.action.setIcon({
    path: {
      16: `icons/${iconPrefix}-16.png`,
      32: `icons/${iconPrefix}-32.png`,
      48: `icons/${iconPrefix}-48.png`,
      128: `icons/${iconPrefix}-128.png`,
    },
  });
  chrome.action.setBadgeText({ text: isLocked ? "ON" : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#e53935" });
}

function focusLockedTab(lockedTabId, lockedWindowId, epoch) {
  if (!lockedTabId) return;
  if (epoch != null && epoch !== sessionEpoch) return;
  chrome.tabs.update(lockedTabId, { active: true }).catch(() => {});
  if (lockedWindowId != null) {
    chrome.windows.update(lockedWindowId, { focused: true }).catch(() => {});
  }
}

async function beginRedirect(tabId, epoch) {
  if (epoch !== sessionEpoch || !shouldBlockTab(tabId)) return null;
  const plan = {
    epoch,
    tabId,
    lockedTabId: state.lockedTabId,
    lockedWindowId: state.lockedWindowId,
  };
  await noteSwitchAttempt();
  if (epoch !== sessionEpoch) return null;
  // Paint the black lock screen on the other tab, then return. Do not wait for the page script.
  await paintLockScreen(tabId);
  queueDeferredWork(() => syncBlockStateForTab(tabId));
  await waitForLockScreen();
  if (epoch !== sessionEpoch) return null;
  focusLockedTab(plan.lockedTabId, plan.lockedWindowId, epoch);
  return plan;
}

function continueRedirect(plan) {
  if (!plan || plan.epoch !== sessionEpoch) return;
  queueDeferredWork(() => syncBlockStateForTab(plan.tabId));
}

const LOCKED_TITLE_PREFIX = "🔒 Locked · ";
const LOCKED_TITLE_ONLY = "🔒 Locked";

function stripLockedTitle(title) {
  let value = String(title || "");
  while (value.startsWith(LOCKED_TITLE_PREFIX)) value = value.slice(LOCKED_TITLE_PREFIX.length);
  if (value === LOCKED_TITLE_ONLY) return "";
  return value;
}

function applyLockedTitleOnPage() {
  const prefix = "🔒 Locked · ";
  const only = "🔒 Locked";
  let base = String(document.title || "");
  while (base.startsWith(prefix)) base = base.slice(prefix.length);
  if (base === only) base = "";
  const next = base ? prefix + base : only;
  if (document.title !== next) document.title = next;
}

function restoreLockedTitleOnPage() {
  const prefix = "🔒 Locked · ";
  const only = "🔒 Locked";
  let base = String(document.title || "");
  const hadPrefix = base.startsWith(prefix) || base === only;
  while (base.startsWith(prefix)) base = base.slice(prefix.length);
  if (base === only) base = "";
  if (hadPrefix) document.title = base;
}

function lockedTitleStillNeeded(tabId, epoch) {
  return epoch === sessionEpoch && isTabLockActive() && state.lockedTabId === tabId;
}

async function markLockedTabTitle(tabId) {
  if (!tabId) return;
  const epoch = sessionEpoch;
  if (!lockedTitleStillNeeded(tabId, epoch)) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: applyLockedTitleOnPage,
    });
  } catch (_) {}
  if (!lockedTitleStillNeeded(tabId, epoch)) {
    await restoreLockedTabTitle(tabId);
  }
}

async function restoreLockedTabTitle(tabId) {
  if (!tabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: restoreLockedTitleOnPage,
    });
  } catch (_) {}
}

async function removeReminderFromTab(tabId) {
  if (!tabId) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        if (typeof window.__unswitchReminderCleanup === "function") {
          window.__unswitchReminderCleanup();
        }
        const el = document.getElementById("unswitch-reminder");
        if (el) el.remove();
      },
    });
  } catch (_) {}
  await restoreLockedTabTitle(tabId);
}

async function injectReminderForTab(tabId) {
  if (!tabId) return;
  const epoch = sessionEpoch;
  if (!lockedTitleStillNeeded(tabId, epoch)) return;
  await markLockedTabTitle(tabId);
  if (!lockedTitleStillNeeded(tabId, epoch)) {
    await restoreLockedTabTitle(tabId);
    return;
  }
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ["content/reminder.css"],
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/reminder.js"],
    });
  } catch (_) {}
  if (!lockedTitleStillNeeded(tabId, epoch)) {
    await removeReminderFromTab(tabId);
  }
}

async function injectReminderForLockedTabs() {
  if (!state.lockedTabId) return;
  await injectReminderForTab(state.lockedTabId);
}

async function disableLock() {
  invalidateEnforcement();
  await noteSessionPause();
  const tabIdsToClean = getLockedTabIdsArray();
  state.mode = "off";
  state.lockedTabId = null;
  state.lockedTabIds = null;
  state.lockedTabRecords = null;
  state.lockedWindowId = null;
  state.taskText = "";
  state.allowedHosts = null;
  state.holdLockScreen = false;
  state.focusUrl = "";
  restoringFocus = false;
  await saveState();
  await clearLiveSession();
  updateIcon();
  await clearPomodoroAlarms();
  for (const id of tabIdsToClean) {
    await restoreLockedTabTitle(id);
  }
  queueDeferredWork(async () => {
    for (const id of tabIdsToClean) {
      await removeReminderFromTab(id);
    }
    await syncBlockStateForAllTabs();
  });
}

async function enableLock(tab, taskText) {
  state.mode = "locked";
  state.lockedTabId = tab.id;
  state.lockedTabIds = [tab.id];
  state.lockedWindowId = tab.windowId ?? null;
  state.lockedTabRecords = [recordFromTab(tab, true)];
  state.taskText = String(taskText || "").trim();
  state.allowedHosts = null;
  state.holdLockScreen = false;
  state.focusUrl = tabUrl(tab);
  await saveState();
  await markLiveSession();
  await clearPomodoroAlarms();
  await armStrictIfNeeded();
  await noteSessionFocus(true);
  updateIcon();
  await markLockedTabTitle(tab.id);
  queueDeferredWork(async () => {
    await injectReminderForLockedTabs();
    await syncBlockStateForAllTabs();
  });
}

async function resolveTargetTab(message) {
  if (message?.tabId != null) {
    try {
      return await chrome.tabs.get(message.tabId);
    } catch (_) {
      return null;
    }
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch (_) {
    return null;
  }
}

function rememberTabUrl(tabId, url) {
  if (!url || !isSessionActive() || !getLockedTabIdSet().has(tabId)) return false;
  const focusUrl = state.focusUrl || recordsFromState().find((record) => record.id === tabId)?.url || "";
  if (focusUrl && isOtherWebsite(focusUrl, url)) return false;
  let changed = false;
  if (state.focusUrl !== url) {
    state.focusUrl = url;
    changed = true;
  }
  const records = recordsFromState();
  state.lockedTabRecords = records.map((record) => {
    if (record.id !== tabId || record.url === url) return record;
    changed = true;
    return { ...record, url };
  });
  return changed;
}

let restoringFocus = false;

async function restoreFocusedPage(tabId, epoch) {
  if (restoringFocus) return;
  if (epoch != null && epoch !== sessionEpoch) return;
  if (!isTabLockActive() || tabId !== state.lockedTabId) return;
  let current = "";
  try {
    current = tabUrl(await chrome.tabs.get(tabId));
  } catch (_) {
    return;
  }
  const record = recordsFromState().find((item) => item.id === tabId);
  const focusUrl = state.focusUrl || record?.url || "";
  if (!focusUrl || !current || !isOtherWebsite(focusUrl, current)) return;

  restoringFocus = true;
  state.holdLockScreen = true;
  await saveState();
  await paintLockScreen(tabId);
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content/blocker.js"] });
  } catch (_) {}
  await syncBlockStateForTab(tabId);
  await paintLockScreen(tabId);
  await waitForLockScreen();
  if (epoch != null && epoch !== sessionEpoch) {
    restoringFocus = false;
    return;
  }
  if (!isTabLockActive() || state.lockedTabId !== tabId) {
    restoringFocus = false;
    return;
  }
  try {
    await chrome.tabs.update(tabId, { url: focusUrl, active: true });
  } catch (_) {}
  state.holdLockScreen = false;
  state.focusUrl = focusUrl;
  await saveState();
  restoringFocus = false;
  focusLockedTab(state.lockedTabId, state.lockedWindowId, epoch);
  queueDeferredWork(async () => {
    await syncBlockStateForTab(tabId);
    await injectReminderForTab(tabId);
  });
}

async function handleTabUpdated(tabId, changeInfo) {
  const titleOnly = Boolean(changeInfo.title) && changeInfo.status !== "loading" && changeInfo.status !== "complete";
  if (titleOnly) {
    if (isTabLockActive() && tabId === state.lockedTabId) {
      await markLockedTabTitle(tabId);
    }
    return;
  }
  if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
  if (isTabLockActive() && tabId === state.lockedTabId && !state.holdLockScreen && !restoringFocus) {
    await restoreFocusedPage(tabId, sessionEpoch);
  }
  await syncBlockStateForTab(tabId);
  if (isTabLockActive() && tabId === state.lockedTabId) {
    await markLockedTabTitle(tabId);
  }
  if (changeInfo.status === "complete") {
    await injectReminderForTab(tabId);
  }
}

async function handleTabRemoved(tabId) {
  if (!isSessionActive()) return;
  const ids = getLockedTabIdsArray();
  if (!ids.includes(tabId)) return;
  if (tabId === state.lockedTabId) {
    await disableLock();
    return;
  }
  applyLockedRecords(recordsFromState().filter((record) => record.id !== tabId));
  await saveState();
  await syncBlockStateForAllTabs();
}

async function handleTabCreated(tab) {
  if (!isTabLockActive() || !liveSessionKnown) return;
  if (!tab?.id || getLockedTabIdSet().has(tab.id)) return;

  // Give tab replacement a moment to adopt the new id before treating it as a new tab.
  await new Promise((resolve) => setTimeout(resolve, 40));
  if (!isTabLockActive() || getLockedTabIdSet().has(tab.id)) return;
  try {
    await chrome.tabs.get(tab.id);
  } catch (_) {
    return;
  }
  if (getLockedTabIdSet().has(tab.id)) return;
  try {
    await chrome.tabs.remove(tab.id);
  } catch (_) {}
  focusLockedTab(state.lockedTabId, state.lockedWindowId, sessionEpoch);
}

async function handleTabReplaced(addedTabId, removedTabId) {
  if (!isSessionActive()) return;
  const ids = getLockedTabIdsArray();
  if (!ids.includes(removedTabId)) return;

  let addedTab = null;
  try {
    addedTab = await chrome.tabs.get(addedTabId);
  } catch (_) {}

  const wasPrimary = state.lockedTabId === removedTabId;
  const rebuilt = [];
  for (const record of recordsFromState()) {
    if (record.id !== removedTabId) {
      rebuilt.push(record);
      continue;
    }
    if (addedTab) {
      rebuilt.push(recordFromTab(addedTab, wasPrimary));
    } else {
      rebuilt.push({ ...record, id: addedTabId, primary: wasPrimary });
    }
  }
  applyLockedRecords(rebuilt);
  await saveState();
  queueDeferredWork(async () => {
    await syncBlockStateForAllTabs();
    await injectReminderForTab(addedTabId);
  });
}

async function handleTabAttached(tabId, attachInfo) {
  if (!isSessionActive() || !getLockedTabIdSet().has(tabId)) return;
  if (tabId === state.lockedTabId) state.lockedWindowId = attachInfo.newWindowId;
  let changed = false;
  const records = recordsFromState().map((record) => {
    if (record.id !== tabId || record.windowId === attachInfo.newWindowId) return record;
    changed = true;
    return { ...record, windowId: attachInfo.newWindowId };
  });
  if (tabId === state.lockedTabId) changed = true;
  if (!changed) return;
  state.lockedTabRecords = records;
  await saveState();
}

async function enforceActiveTab(tabId, scheduledEpoch) {
  await healTabs();
  await ensurePomodoroArmed();
  if (scheduledEpoch !== sessionEpoch) return null;
  if (scheduledEpoch !== sessionEpoch) return null;
  if (tabId === state.lockedTabId) {
    await restoreFocusedPage(tabId, scheduledEpoch);
    return null;
  }
  return beginRedirect(tabId, scheduledEpoch);
}

async function enforceWindow(windowId, scheduledEpoch) {
  await healTabs();
  await ensurePomodoroArmed();
  if (scheduledEpoch !== sessionEpoch || !isTabLockActive()) return null;
  if (windowId === chrome.windows.WINDOW_ID_NONE) return null;
  const [activeTab] = await chrome.tabs.query({
    active: true,
    windowId,
  });
  if (scheduledEpoch !== sessionEpoch || !activeTab) return null;
  return beginRedirect(activeTab.id, scheduledEpoch);
}

async function handleAlarm(alarm) {
  if (alarm?.name === ALARM_RECONCILE) {
    await reconcileTabsAfterRestart();
    await ensurePomodoroArmed();
    updateIcon();
    queueDeferredWork(syncBlockStateForAllTabs);
    return;
  }
}

function wakeSession() {
  runStateTask(async () => {
    await ensurePomodoroArmed();
    await healTabs();
    updateIcon();
  })
    .then(() => {
      queueDeferredWork(async () => {
        if (isTabLockActive()) await injectReminderForLockedTabs();
        await syncBlockStateForAllTabs();
      });
    })
    .catch(() => {});
}

function requestEndsSession(message) {
  return (
    message?.action === "unlockLock" ||
    (message?.action === "toggleLock" && message?.intent === "unlock")
  );
}

chrome.tabs.onActivated.addListener((info) => {
  runStateTask((scheduledEpoch) => enforceActiveTab(info.tabId, scheduledEpoch), {
    abortIfUnlocked: true,
  })
    .then(continueRedirect)
    .catch(() => {});
});
chrome.tabs.onCreated.addListener((tab) => {
  runFreshStateEffect(() => handleTabCreated(tab));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  runStateEvent(() => handleTabRemoved(tabId));
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    runStateTask(async () => {
      let changed = rememberTabUrl(tabId, changeInfo.url);
      if (changed) await saveState();
    });
  }
  if (
    changeInfo.status !== "loading" &&
    changeInfo.status !== "complete" &&
    !changeInfo.title
  ) {
    return;
  }
  runFreshStateEffect(() => handleTabUpdated(tabId, changeInfo));
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  runStateEvent(() => handleTabReplaced(addedTabId, removedTabId));
});
chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
  runStateEvent(() => handleTabAttached(tabId, attachInfo));
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  runStateTask((scheduledEpoch) => enforceWindow(windowId, scheduledEpoch), {
    abortIfUnlocked: true,
  })
    .then(continueRedirect)
    .catch(() => {});
});
chrome.alarms.onAlarm.addListener((alarm) => {
  runStateEvent(() => handleAlarm(alarm));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Unlock has to invalidate enforcement before the first await, or a tab switch
  // that was already queued can pull the user back after the session ends.
  if (requestEndsSession(message)) invalidateEnforcement();

  runStateTask(async (scheduledEpoch) => {
    switch (message.action) {
      case "getState":
        await healTabs();
        updateIcon();
        return { state };

      case "unlockLock": {
        await disableLock();
        return { locked: false };
      }

      case "getTabBlockState": {
        await healTabs();
        const tabId = sender?.tab?.id;
        if (shouldBlockTab(tabId)) return { blocked: true };
        if (isTabLockActive() && liveSessionKnown && tabId === state.lockedTabId) {
          const current = sender?.tab?.url || sender?.url || "";
          const focusUrl = state.focusUrl || "";
          if (state.holdLockScreen || restoringFocus) return { blocked: true };
          if (focusUrl && current && isOtherWebsite(focusUrl, current)) return { blocked: true };
        }
        return { blocked: false };
      }

      case "getLeaveDomainWarningState": {
        const tabId = sender?.tab?.id;
        return { enabled: shouldWarnOnLeaveDomain(tabId) };
      }

      case "setLeaveDomainWarning": {
        state.leaveDomainWarning = Boolean(message.value);
        await saveState();
        queueDeferredWork(syncBlockStateForAllTabs);
        return { success: true };
      }

      case "toggleLock": {
        const active = isSessionActive();
        if (message.intent === "lock") {
          if (active) {
            return {
              locked: true,
              tabId: state.lockedTabId,
              mode: state.mode,
              already: true,
            };
          }
        } else if (active || message.intent === "unlock") {
          if (active) {
            await disableLock();
          }
          return { locked: false };
        }

        const tab = await resolveTargetTab(message);
        if (!tab?.id) return { error: "No active tab" };
        await enableLock(tab, message.taskText);
        return { locked: true, tabId: tab.id, tabTitle: stripLockedTitle(tab.title) || "" };
      }

      case "addTabToLock":
      case "removeTabFromLock":
      case "startPomodoro":
        return { error: "Tab Lock only locks the current tab." };

      case "getLockedTabs": {
        await healTabs();
        if (!isSessionActive()) return { tabs: [] };
        const ids = getLockedTabIdsArray();
        const tabInfos = [];
        for (const id of ids) {
          try {
            const tab = await chrome.tabs.get(id);
            tabInfos.push({
              id: tab.id,
              title: stripLockedTitle(tab.title) || "Untitled",
              favIconUrl: tab.favIconUrl || "",
              isPrimary: tab.id === state.lockedTabId,
            });
          } catch (_) {
            // Tab no longer exists
          }
        }
        return { tabs: tabInfos };
      }

      case "getAllTabs": {
        const tabs = await chrome.tabs.query({});
        const lockedSet = getLockedTabIdSet();
        const available = tabs
          .filter((t) => !lockedSet.has(t.id))
          .map((t) => ({
            id: t.id,
            title: t.title || "Untitled",
            favIconUrl: t.favIconUrl || "",
            windowId: t.windowId,
          }));
        return { tabs: available };
      }

      case "getCurrentTab": {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        return tab
          ? { id: tab.id, title: stripLockedTitle(tab.title) || "Untitled" }
          : { error: "No active tab" };
      }

      case "setProSettings":
      case "setProtection":
      case "saveFocusSet":
      case "deleteFocusSet":
      case "restoreFocusSet":
      case "startCheckout":
      case "activateLicense":
      case "refreshLicense":
      case "setApiBase":
      case "exportStats":
      case "getProState":
        return { error: "Unknown action" };

      default:
        return { error: "Unknown action" };
    }
  })
    .then(sendResponse)
    .catch((e) => sendResponse({ error: e.message }));
  return true;
});

/** Extension reload keeps tab ids. A browser restart does not, so only updates take this path. */
async function adoptExistingTabIds() {
  if (!isSessionActive() || (await hasLiveSession())) return false;
  const next = [];
  for (const record of recordsFromState()) {
    try {
      const tab = await chrome.tabs.get(record.id);
      next.push({
        id: tab.id,
        url: tabUrl(tab) || record.url || "",
        windowId: tab.windowId ?? record.windowId ?? null,
        index: typeof tab.index === "number" ? tab.index : record.index,
        primary: record.primary,
      });
    } catch (_) {}
  }
  if (!next.some((record) => record.id === state.lockedTabId)) return false;
  if (lockedIdentityChanged(next)) {
    applyLockedRecords(next);
    await saveState();
  }
  await markLiveSession();
  return true;
}

chrome.runtime.onStartup.addListener(() => {
  wakeSession();
});


chrome.runtime.onInstalled.addListener((details) => {
  const extensionUpdate = details?.reason === "update";
  runStateTask(async () => {
    if (extensionUpdate) await adoptExistingTabIds();
    await ensurePomodoroArmed();
    await healTabs();
    updateIcon();
  })
    .then(() => {
      queueDeferredWork(async () => {
        if (isTabLockActive()) await injectReminderForLockedTabs();
        await syncBlockStateForAllTabs();
      });
    })
    .catch(() => {});
});
