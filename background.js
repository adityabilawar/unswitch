/**
 * Tab Lock – Focus Mode
 * Background service worker. Locks the current tab and returns to it after a switch.
 * Pro behavior lives behind an entitlement check. Free sessions never require it.
 */

importScripts(
  "shared/pro-config.js",
  "shared/entitlement.js",
  "shared/stats.js",
  "shared/pro-settings.js"
);

const ALARM_FOCUS = "pomodoro-focus";
const ALARM_BREAK = "pomodoro-break";
const ALARM_RECONCILE = "tab-lock-reconcile";
const ALARM_SCHEDULE = "tab-lock-schedule";
const STORAGE_KEY = "unswitch-state";
const LIVE_SESSION_KEY = "unswitch-live-session";
const RECONCILE_ATTEMPTS_KEY = "unswitch-reconcile-attempts";
const PRO_SETTINGS_KEY = "unswitch-pro-settings";
const LICENSE_KEY = "unswitch-license";
const STATS_KEY = "unswitch-stats";
const INSTALL_KEY = "unswitch-install-id";
const API_BASE_KEY = "unswitch-api-base";
const STRICT_UNTIL_KEY = "unswitch-strict-until";
const SCHEDULE_CURSOR_KEY = "unswitch-schedule-cursor";
const MAX_TAB_RECONCILE_ATTEMPTS = 5;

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
  /** Hostnames restored from a Pro focus set. Empty for every free session. */
  allowedHosts: null,
  /** Sanitized Pro blocked-screen options, or null when the install is not entitled. */
  proDisplay: null,
};

let proSettings = null;
let licenseRecord = null;
let statsRecord = null;
let installId = "";
let apiBaseOverride = "";
let strictUntil = null;
let scheduleCursor = "";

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
  const result = await chrome.storage.local.get([
    STORAGE_KEY,
    PRO_SETTINGS_KEY,
    LICENSE_KEY,
    STATS_KEY,
    INSTALL_KEY,
    API_BASE_KEY,
    STRICT_UNTIL_KEY,
    SCHEDULE_CURSOR_KEY,
  ]);
  state = { ...DEFAULT_STATE, ...result[STORAGE_KEY] };
  collapseToCurrentTabLock();
  proSettings = TabLockProSettings.sanitize(result[PRO_SETTINGS_KEY]);
  licenseRecord = result[LICENSE_KEY] || null;
  statsRecord = TabLockStats.normalize(result[STATS_KEY]);
  installId = typeof result[INSTALL_KEY] === "string" ? result[INSTALL_KEY] : "";
  apiBaseOverride = typeof result[API_BASE_KEY] === "string" ? result[API_BASE_KEY] : "";
  strictUntil = typeof result[STRICT_UNTIL_KEY] === "number" ? result[STRICT_UNTIL_KEY] : null;
  scheduleCursor = typeof result[SCHEDULE_CURSOR_KEY] === "string" ? result[SCHEDULE_CURSOR_KEY] : "";
  liveSessionKnown = await hasLiveSession();
  return state;
}

function isPro() {
  try {
    return TabLockEntitlement.hasCachedAccess(
      licenseRecord,
      Date.now(),
      TabLockProConfig.REVALIDATE_MS,
      TabLockProConfig.OFFLINE_GRACE_MS
    ).pro;
  } catch (_) {
    return false;
  }
}

function effectiveApiBase() {
  const configured = TabLockProConfig.API_BASE || "";
  return TabLockProSettings.normalizeApiBase(apiBaseOverride || configured);
}

function proSnapshot() {
  const access = TabLockEntitlement.hasCachedAccess(
    licenseRecord,
    Date.now(),
    TabLockProConfig.REVALIDATE_MS,
    TabLockProConfig.OFFLINE_GRACE_MS
  );
  const now = Date.now();
  const timed =
    access.pro &&
    proSettings?.strict?.mode === "timed" &&
    typeof strictUntil === "number" &&
    strictUntil > now;
  return {
    entitled: Boolean(access.pro),
    plan: access.pro ? access.plan : null,
    status: access.status || null,
    currentPeriodEnd: access.currentPeriodEnd ?? null,
    stale: Boolean(access.stale),
    settings: TabLockProSettings.publicSettings(proSettings),
    stats: access.pro ? TabLockStats.present(statsRecord, now) : null,
    plans: TabLockProConfig.listPlans(),
    apiBase: effectiveApiBase(),
    installId: installId || "",
    sessionGate: {
      timedUntil: timed ? strictUntil : null,
      phrase: Boolean(access.pro && proSettings?.strict?.mode === "phrase" && isSessionActive()),
      password: Boolean(access.pro && proSettings?.protection?.enabled),
    },
  };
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

async function persistStats() {
  await chrome.storage.local.set({ [STATS_KEY]: statsRecord });
}

async function noteSessionFocus(newSession) {
  if (!isPro()) return;
  statsRecord = TabLockStats.noteFocusStart(statsRecord, Date.now(), newSession);
  await persistStats();
}

async function noteSessionPause() {
  if (!isPro()) return;
  statsRecord = TabLockStats.noteFocusPause(statsRecord, Date.now());
  await persistStats();
}

async function noteSwitchAttempt() {
  if (!isPro()) return;
  statsRecord = TabLockStats.noteSwitch(statsRecord, Date.now());
  await persistStats();
}

async function armStrictIfNeeded() {
  if (!isPro() || proSettings?.strict?.mode !== "timed") return;
  if (typeof strictUntil === "number" && strictUntil > Date.now()) return;
  strictUntil = Date.now() + proSettings.strict.durationMinutes * 60 * 1000;
  await chrome.storage.local.set({ [STRICT_UNTIL_KEY]: strictUntil });
}

async function endSessionDenial(message) {
  if (!isPro()) return null;
  let passwordOk = true;
  if (proSettings?.protection?.enabled) {
    passwordOk = await TabLockProSettings.verifyPassword(message?.password || "", proSettings.protection);
  }
  return TabLockProSettings.sessionEndDenial({
    settings: proSettings,
    strictUntil,
    entitled: true,
    now: Date.now(),
    challenge: message?.challenge || "",
    passwordOk,
  });
}

async function proMutationDenial(message) {
  if (!isPro()) return { error: "Pro feature", code: "pro" };
  const now = Date.now();
  if (proSettings?.strict?.mode === "timed" && typeof strictUntil === "number" && strictUntil > now) {
    return TabLockProSettings.sessionEndDenial({
      settings: proSettings,
      strictUntil,
      entitled: true,
      now,
      challenge: "",
      passwordOk: true,
    });
  }
  if (isSessionActive() && proSettings?.strict?.mode === "phrase") {
    const denial = TabLockProSettings.sessionEndDenial({
      settings: proSettings,
      strictUntil: null,
      entitled: true,
      now,
      challenge: message?.challenge || "",
      passwordOk: true,
    });
    if (denial) return denial;
  }
  if (proSettings?.protection?.enabled) {
    const ok = await TabLockProSettings.verifyPassword(message?.password || "", proSettings.protection);
    if (!ok) return { error: "Enter your protection password to change Pro settings.", code: "protection" };
  }
  return null;
}

async function persistProDisplayIfNeeded() {
  const display = isPro() ? TabLockProSettings.publicDisplay(proSettings) : null;
  const previous = state.proDisplay || null;
  if (JSON.stringify(previous) === JSON.stringify(display)) return;
  state.proDisplay = display;
  await saveState();
}

async function ensureInstallId() {
  if (installId) return installId;
  installId = crypto.randomUUID();
  await chrome.storage.local.set({ [INSTALL_KEY]: installId });
  return installId;
}

function applyUninstallUrl() {
  if (typeof chrome.runtime?.setUninstallURL !== "function") return;
  const base = effectiveApiBase();
  if (isPro() && proSettings?.protection?.enabled && base && installId) {
    chrome.runtime.setUninstallURL(`${base}/api/uninstall?installId=${encodeURIComponent(installId)}`);
    return;
  }
  chrome.runtime.setUninstallURL("");
}

async function hydrateProSettingsFromSync() {
  if (!chrome.storage?.sync?.get || proSettings?.syncEnabled === false) return;
  try {
    const remote = await chrome.storage.sync.get(PRO_SETTINGS_KEY);
    if (!remote?.[PRO_SETTINGS_KEY]) return;
    proSettings = TabLockProSettings.sanitize(remote[PRO_SETTINGS_KEY]);
    await chrome.storage.local.set({ [PRO_SETTINGS_KEY]: proSettings });
  } catch (_) {}
}

async function saveProSettings() {
  proSettings = TabLockProSettings.sanitize(proSettings);
  await chrome.storage.local.set({ [PRO_SETTINGS_KEY]: proSettings });
  let synced = false;
  let syncError = "";
  if (proSettings.syncEnabled !== false && chrome.storage?.sync?.set) {
    try {
      await chrome.storage.sync.set({ [PRO_SETTINGS_KEY]: proSettings });
      synced = true;
    } catch (error) {
      syncError = error?.message || "Chrome sync failed.";
    }
  }
  await persistProDisplayIfNeeded();
  await runSchedule();
  applyUninstallUrl();
  return { saved: true, synced, syncError };
}

async function setScheduleCursor(key) {
  scheduleCursor = key;
  await chrome.storage.local.set({ [SCHEDULE_CURSOR_KEY]: key });
}

async function runSchedule(now = Date.now()) {
  if (!isPro() || !proSettings?.schedule?.enabled) {
    if (chrome.alarms?.clear) await chrome.alarms.clear(ALARM_SCHEDULE);
    return;
  }
  const existing = await readAlarm(ALARM_SCHEDULE);
  if (!existing) await chrome.alarms.create(ALARM_SCHEDULE, { periodInMinutes: 1 });
  const decision = TabLockProSettings.scheduleDecision(proSettings.schedule, now, scheduleCursor);
  if (!decision) return;
  if (decision.action === "lock") {
    if (isSessionActive()) {
      await setScheduleCursor(decision.key);
      return;
    }
    let tab = null;
    try {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tab = active || null;
    } catch (_) {}
    if (!tab?.id) return;
    await setScheduleCursor(decision.key);
    await enableLock(tab, "");
    return;
  }
  if (decision.action === "unlock" && isSessionActive()) {
    if (proSettings.protection?.enabled) return;
    const denial = TabLockProSettings.sessionEndDenial({
      settings: proSettings,
      strictUntil,
      entitled: true,
      now,
      challenge: "",
      passwordOk: true,
    });
    if (denial?.code === "strict") return;
    await setScheduleCursor(decision.key);
    await disableLock();
  }
}

async function maybeAdmitAllowedHost() {
  return false;
}

async function maybeRedirectBlockedTab(tabId, epoch) {
  const target = state.proDisplay?.redirectUrl;
  if (!isPro() || !target || epoch !== sessionEpoch || !shouldBlockTab(tabId)) return;
  let current = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    current = tabUrl(tab);
  } catch (_) {
    return;
  }
  if (epoch !== sessionEpoch || !shouldBlockTab(tabId) || current === target) return;
  try {
    await chrome.tabs.update(tabId, { url: target });
  } catch (_) {}
}

async function refreshLicense(explicit) {
  const base = effectiveApiBase();
  if (!base) {
    return explicit
      ? { ...proSnapshot(), error: "Add your license server URL in Pro settings.", code: "setup" }
      : proSnapshot();
  }
  try {
    const install = await ensureInstallId();
    const url = new URL("/api/license", base);
    url.searchParams.set("installId", install);
    if (licenseRecord?.token) url.searchParams.set("token", licenseRecord.token);
    const response = await fetch(url.toString());
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "License check failed.");
    licenseRecord = {
      token: body.token || "",
      plan: body.plan || null,
      status: body.status || "inactive",
      currentPeriodEnd: body.currentPeriodEnd ?? null,
      checkedAt: Date.now(),
      installId: install,
    };
    await chrome.storage.local.set({ [LICENSE_KEY]: licenseRecord });
    await persistProDisplayIfNeeded();
    await runSchedule();
    applyUninstallUrl();
    return proSnapshot();
  } catch (error) {
    const access = TabLockEntitlement.hasCachedAccess(
      licenseRecord,
      Date.now(),
      TabLockProConfig.REVALIDATE_MS,
      TabLockProConfig.OFFLINE_GRACE_MS
    );
    if (access.pro) return { ...proSnapshot(), stale: true };
    return { ...proSnapshot(), entitled: false, error: error.message || "License check failed." };
  }
}

async function refreshLicenseIfStale() {
  const access = TabLockEntitlement.hasCachedAccess(
    licenseRecord,
    Date.now(),
    TabLockProConfig.REVALIDATE_MS,
    TabLockProConfig.OFFLINE_GRACE_MS
  );
  if (!effectiveApiBase()) return;
  if (licenseRecord?.checkedAt && !access.stale && access.pro) return;
  if (!licenseRecord && !installId) return;
  await refreshLicense(false);
}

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
  return Boolean(isTabLockActive() && tabId && !getLockedTabIdSet().has(tabId));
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
  focusLockedTab(plan.lockedTabId, plan.lockedWindowId, epoch);
  return plan;
}

function continueRedirect(plan) {
  if (!plan || plan.epoch !== sessionEpoch) return;
  maybeRedirectBlockedTab(plan.tabId, plan.epoch);
  queueDeferredWork(() => syncBlockStateForTab(plan.tabId));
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
}

async function injectReminderForTab(tabId) {
  if (!tabId) return;
  if (!isTabLockActive() || !getLockedTabIdSet().has(tabId)) return;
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
  await saveState();
  await clearLiveSession();
  updateIcon();
  await clearPomodoroAlarms();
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
  await saveState();
  await markLiveSession();
  await clearPomodoroAlarms();
  await armStrictIfNeeded();
  await noteSessionFocus(true);
  await persistProDisplayIfNeeded();
  updateIcon();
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
  const records = recordsFromState();
  let changed = false;
  state.lockedTabRecords = records.map((record) => {
    if (record.id !== tabId || record.url === url) return record;
    changed = true;
    return { ...record, url };
  });
  return changed;
}

async function handleTabUpdated(tabId, changeInfo) {
  if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
  await syncBlockStateForTab(tabId);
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
  if (!isTabLockActive()) return;

  // Only the current tab stays unlocked. A newly opened tab is blocked and returned from.
  await syncBlockStateForTab(tab.id);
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
  if (isPro() && state.allowedHosts?.length) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (await maybeAdmitAllowedHost(tabId, tabUrl(tab))) await saveState();
    } catch (_) {}
  }
  if (scheduledEpoch !== sessionEpoch) return null;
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
  if (alarm?.name === ALARM_SCHEDULE) {
    await runSchedule();
    return;
  }
  if (alarm?.name === ALARM_RECONCILE) {
    await reconcileTabsAfterRestart();
    await ensurePomodoroArmed();
    updateIcon();
    queueDeferredWork(syncBlockStateForAllTabs);
    return;
  }
}

async function maintainPro() {
  await hydrateProSettingsFromSync();
  await refreshLicenseIfStale();
  await runSchedule();
  await persistProDisplayIfNeeded();
  applyUninstallUrl();
}

function wakeSession() {
  runStateTask(async () => {
    await ensurePomodoroArmed();
    await healTabs();
    await maintainPro();
    updateIcon();
  })
    .then(() => {
      queueDeferredWork(syncBlockStateForAllTabs);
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
      if (await maybeAdmitAllowedHost(tabId, changeInfo.url)) changed = true;
      if (changed) await saveState();
    });
  }
  if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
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
        return { state, pro: proSnapshot() };

      case "getProState":
        await hydrateProSettingsFromSync();
        return { pro: proSnapshot() };

      case "unlockLock": {
        const denial = await endSessionDenial(message);
        if (denial) return denial;
        await disableLock();
        return { locked: false };
      }

      case "getTabBlockState": {
        await healTabs();
        const tabId = sender?.tab?.id;
        return { blocked: shouldBlockTab(tabId) };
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
            const denial = await endSessionDenial(message);
            if (denial) return denial;
            await disableLock();
          }
          return { locked: false };
        }

        const tab = await resolveTargetTab(message);
        if (!tab?.id) return { error: "No active tab" };
        await enableLock(tab, message.taskText);
        return { locked: true, tabId: tab.id, tabTitle: tab.title || "" };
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
              title: tab.title || "Untitled",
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
          ? { id: tab.id, title: tab.title || "Untitled" }
          : { error: "No active tab" };
      }

      case "setProSettings": {
        const denial = await proMutationDenial(message);
        if (denial) return denial;
        const problem = TabLockProSettings.explainSettings(message.patch);
        if (problem) return { error: problem };
        proSettings = TabLockProSettings.mergeSettings(proSettings, message.patch);
        const saved = await saveProSettings();
        return { success: true, ...saved, pro: proSnapshot() };
      }

      case "setProtection": {
        if (!isPro()) return { error: "Pro feature", code: "pro" };
        const current = proSettings.protection;
        if (current?.hash) {
          const ok = await TabLockProSettings.verifyPassword(message.currentPassword || "", current);
          if (!ok) return { error: "That password does not match.", code: "protection" };
        }
        if (message.enabled === false) {
          proSettings = { ...proSettings, protection: { enabled: false, salt: "", hash: "", iterations: 0 } };
        } else if (message.password) {
          const password = String(message.password);
          if (password.length < 4 || password.length > 128) {
            return { error: "Use a password between 4 and 128 characters." };
          }
          proSettings = { ...proSettings, protection: await TabLockProSettings.createProtection(password) };
        } else if (message.enabled && current?.hash) {
          proSettings = { ...proSettings, protection: { ...current, enabled: true } };
        } else {
          return { error: "Choose a password to turn protection on." };
        }
        const saved = await saveProSettings();
        return { success: true, ...saved, pro: proSnapshot() };
      }

      case "saveFocusSet": {
        const denial = await proMutationDenial(message);
        if (denial) return denial;
        const name = String(message.name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
        if (!name) return { error: "Name the focus set." };
        const hosts = [];
        for (const host of state.allowedHosts || []) {
          const clean = TabLockProSettings.cleanHost(host);
          if (clean && !hosts.includes(clean)) hosts.push(clean);
        }
        for (const id of getLockedTabIdsArray()) {
          try {
            const tab = await chrome.tabs.get(id);
            const host = TabLockProSettings.hostFromUrl(tabUrl(tab));
            if (host && !hosts.includes(host)) hosts.push(host);
          } catch (_) {}
        }
        if (!hosts.length) return { error: "Lock a normal web page before saving a focus set." };
        const focusSet = { id: crypto.randomUUID(), name, hosts, createdAt: Date.now() };
        proSettings = {
          ...proSettings,
          focusSets: [...proSettings.focusSets, focusSet].slice(-30),
        };
        const saved = await saveProSettings();
        return { success: true, set: focusSet, ...saved, pro: proSnapshot() };
      }

      case "deleteFocusSet": {
        const denial = await proMutationDenial(message);
        if (denial) return denial;
        proSettings = {
          ...proSettings,
          focusSets: proSettings.focusSets.filter((set) => set.id !== message.id),
        };
        const saved = await saveProSettings();
        return { success: true, ...saved, pro: proSnapshot() };
      }

      case "restoreFocusSet": {
        const denial = await proMutationDenial(message);
        if (denial) return denial;
        const focusSet = proSettings.focusSets.find((set) => set.id === message.id);
        if (!focusSet) return { error: "Focus set not found." };
        if (!isSessionActive()) {
          const tab = await resolveTargetTab(message);
          if (!tab?.id) return { error: "No active tab" };
          await enableLock(tab, message.taskText || focusSet.name);
        }
        state.allowedHosts = null;
        await saveState();
        await markLiveSession();
        queueDeferredWork(async () => {
          await syncBlockStateForAllTabs();
          await injectReminderForLockedTabs();
        });
        return { success: true, hosts: focusSet.hosts.slice(), pro: proSnapshot() };
      }

      case "startCheckout": {
        const base = effectiveApiBase();
        if (!base) return { error: "Add your license server URL in Pro settings.", code: "setup" };
        const install = await ensureInstallId();
        try {
          const response = await fetch(new URL("/api/checkout", base), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ plan: message.plan, installId: install }),
          });
          const body = await response.json();
          if (!response.ok || !body.url) return { error: body.error || "Checkout failed." };
          await chrome.tabs.create({ url: body.url });
          return { success: true, url: body.url };
        } catch (error) {
          return { error: error.message || "Checkout failed." };
        }
      }

      case "activateLicense": {
        const base = effectiveApiBase();
        if (!base) return { error: "Add your license server URL in Pro settings.", code: "setup" };
        const token = String(message.token || "").trim();
        if (!token) return { error: "Paste the license key from the checkout page." };
        licenseRecord = { ...(licenseRecord || {}), token };
        const snapshot = await refreshLicense(true);
        if (!snapshot.entitled) {
          return { error: snapshot.error || "That license is not active.", pro: snapshot };
        }
        return { success: true, pro: snapshot };
      }

      case "refreshLicense":
        return { pro: await refreshLicense(true) };

      case "setApiBase": {
        const normalized = TabLockProSettings.normalizeApiBase(message.value);
        if (message.value && !normalized) {
          return { error: "Use an https license server, or http://127.0.0.1 for local testing." };
        }
        apiBaseOverride = normalized;
        await chrome.storage.local.set({ [API_BASE_KEY]: normalized });
        applyUninstallUrl();
        return { success: true, pro: proSnapshot() };
      }

      case "exportStats": {
        if (!isPro()) return { error: "Pro feature", code: "pro" };
        const presented = TabLockStats.present(statsRecord, Date.now());
        return { json: JSON.stringify(presented, null, 2), csv: TabLockStats.toCsv(presented) };
      }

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

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync" || !changes[PRO_SETTINGS_KEY]) return;
    runStateTask(async () => {
      if (proSettings?.syncEnabled === false) return;
      proSettings = TabLockProSettings.sanitize(changes[PRO_SETTINGS_KEY].newValue || {});
      await chrome.storage.local.set({ [PRO_SETTINGS_KEY]: proSettings });
      await persistProDisplayIfNeeded();
      await runSchedule();
    });
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  const extensionUpdate = details?.reason === "update";
  runStateTask(async () => {
    if (extensionUpdate) await adoptExistingTabIds();
    await ensurePomodoroArmed();
    await healTabs();
    await maintainPro();
    updateIcon();
  })
    .then(() => {
      queueDeferredWork(syncBlockStateForAllTabs);
    })
    .catch(() => {});
});
