const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness } = require("./harness");

test("instant return does not wait for unresponsive content scripts", async () => {
  const h = createHarness({}, { stallTabMessages: true });
  await h.message("toggleLock");
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
});

test("switching away returns to the locked tab and stops after unlock", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, true);
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 1 } })).blocked, false);

  await h.message("unlockLock");
  h.tabUpdates.length = 0;
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.equal(h.tabUpdates.length, 0);
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, false);
});

test("starts a lock without requiring task text", async () => {
  const h = createHarness();
  const response = await h.message("toggleLock", { taskText: "", intent: "lock", tabId: 1 });
  assert.equal(response.locked, true);
  assert.equal(h.storage["unswitch-state"].mode, "locked");
  assert.equal(h.storage["unswitch-state"].taskText, "");
  assert.deepEqual(h.storage["unswitch-state"].lockedTabIds, [1]);
});

test("a lock keeps an optional task when one is entered", async () => {
  const h = createHarness();
  await h.message("toggleLock", { taskText: "  Write the report  ", intent: "lock", tabId: 1 });
  assert.equal(h.storage["unswitch-state"].taskText, "Write the report");
});

test("locking shows the locked-tab indication even with an empty task", async () => {
  const h = createHarness();
  await h.message("toggleLock", { taskText: "", intent: "lock", tabId: 1 });
  await h.flush();
  assert.ok(
    h.scriptCalls.some(
      (call) => call.target?.tabId === 1 && Array.isArray(call.files) && call.files.includes("content/reminder.js")
    )
  );
});

test("locking marks the browser tab title so the tab strip shows the lock", async () => {
  const h = createHarness();
  await h.message("toggleLock", { taskText: "", intent: "lock", tabId: 1 });
  await h.flush();
  assert.ok(
    h.scriptCalls.some(
      (call) => call.target?.tabId === 1 && typeof call.func === "function" && String(call.func).includes("Locked")
    )
  );
});

test("unlocking restores the locked tab title", async () => {
  const h = createHarness();
  await h.message("toggleLock", { taskText: "", intent: "lock", tabId: 1 });
  h.scriptCalls.length = 0;
  await h.message("unlockLock");
  await h.flush();
  const restoreCalls = h.scriptCalls.filter(
    (call) =>
      call.target?.tabId === 1 &&
      typeof call.func === "function" &&
      String(call.func).includes("hadPrefix")
  );
  assert.ok(restoreCalls.length > 0);
  assert.equal(
    h.scriptCalls.some(
      (call) =>
        call.target?.tabId === 1 &&
        typeof call.func === "function" &&
        String(call.func).includes("prefix + base")
    ),
    false
  );
});

test("a title-only update re-marks the locked tab title", async () => {
  const h = createHarness();
  await h.message("toggleLock", { taskText: "", intent: "lock", tabId: 1 });
  await h.flush();
  h.scriptCalls.length = 0;
  h.events.updated.listener(1, { title: "Inbox" });
  await h.flush();
  assert.ok(
    h.scriptCalls.some(
      (call) =>
        call.target?.tabId === 1 &&
        typeof call.func === "function" &&
        String(call.func).includes("prefix + base")
    )
  );
});

test("unlock is idempotent and clears the lock", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  await h.message("unlockLock");
  await h.message("unlockLock");
  const state = h.storage["unswitch-state"];
  assert.equal(state.mode, "off");
  assert.equal(state.lockedTabId, null);
  assert.equal(state.pomodoroState, null);
  assert.equal(h.alarms.has("pomodoro-focus"), false);
  assert.equal(h.alarms.has("pomodoro-break"), false);
});

test("switching tabs after unlock cannot block or re-enable the session", async () => {
  const h = createHarness();
  await h.message("toggleLock");
  await h.message("unlockLock");
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, false);
  assert.equal((await h.message("getState")).state.mode, "off");
});

test("Pomodoro and extra locked tabs are not available", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  assert.equal((await h.message("startPomodoro", { tabId: 1 })).error, "Tab Lock only locks the current tab.");
  assert.equal((await h.message("addTabToLock", { tabId: 2 })).error, "Tab Lock only locks the current tab.");
  assert.deepEqual(h.storage["unswitch-state"].lockedTabIds, [1]);
  assert.equal(h.storage["unswitch-state"].mode, "locked");
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
  assert.equal(
    h.scriptCalls.some((call) => Array.isArray(call.files) && call.files.includes("content/overlay.js")),
    false
  );
});

test("a saved breathing preference still returns immediately", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  h.storage["unswitch-state"].wrongTabInterstitial = "breathing";
  h.tabUpdates.length = 0;
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
  assert.equal(
    h.scriptCalls.some((call) => Array.isArray(call.files) && call.files.includes("content/overlay.js")),
    false
  );
});

test("an old Pomodoro focus session becomes a current-tab lock", async () => {
  const h = createHarness({
    mode: "pomodoro",
    lockedTabId: 1,
    lockedTabIds: [1, 2],
    lockedWindowId: 10,
    pomodoroState: "focus",
    pomodoroEndTime: Date.now() + 60_000,
    lockedTabRecords: [
      { id: 1, url: "https://focus.example/", windowId: 10, primary: true },
      { id: 2, url: "https://other.example/", windowId: 10, primary: false },
    ],
  });
  h.session["unswitch-live-session"] = { ids: [1, 2], at: Date.now() };
  const response = await h.message("getState");
  assert.equal(response.state.mode, "locked");
  assert.equal(response.state.lockedTabIds.join(","), "1");
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, true);
});

test("closing the locked tab ends the session", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 1,
    lockedTabIds: [1],
    lockedWindowId: 10,
  });
  h.session["unswitch-live-session"] = { ids: [1], at: Date.now() };
  h.tabs.delete(1);
  h.events.removed.listener(1);
  await h.flush();
  assert.equal(h.storage["unswitch-state"].mode, "off");
  assert.equal(h.storage["unswitch-state"].lockedTabId, null);
});

test("Chrome tab replacement preserves the locked tab", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 1,
    lockedTabIds: [1],
    lockedWindowId: 10,
  });
  h.session["unswitch-live-session"] = { ids: [1], at: Date.now() };
  h.tabs.set(3, { id: 3, windowId: 20, title: "Prerendered", active: true });
  h.tabs.delete(1);

  h.events.replaced.listener(3, 1);
  await h.flush();
  const state = h.storage["unswitch-state"];
  assert.equal(state.lockedTabId, 3);
  assert.deepEqual(state.lockedTabIds, [3]);
  assert.equal(state.lockedWindowId, 20);
});

test("leave-site warnings are opt-in and persist", async () => {
  const h = createHarness();
  assert.equal((await h.message("getState")).state.leaveDomainWarning, false);
  assert.equal((await h.message("setLeaveDomainWarning", { value: true })).success, true);
  assert.equal(h.storage["unswitch-state"].leaveDomainWarning, true);
});

test("a stalled content-script sync cannot block popup state requests", async () => {
  const h = createHarness({}, { stallTabMessages: true });

  h.events.installed.listener();
  const response = await h.message("getState");

  assert.equal(response.state.mode, "off");
});

test("a repeated lock request does not unlock the session", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  const second = await h.message("toggleLock", { intent: "lock", tabId: 2 });
  assert.equal(second.locked, true);
  assert.equal(second.already, true);
  assert.equal(h.storage["unswitch-state"].mode, "locked");
  assert.equal(h.storage["unswitch-state"].lockedTabId, 1);
});

test("lock uses the tab from the popup window", async () => {
  const h = createHarness();
  h.tabs.set(3, {
    id: 3,
    windowId: 11,
    title: "Other window",
    url: "https://window.example/",
    active: true,
  });
  const response = await h.message("toggleLock", { intent: "lock", tabId: 3 });
  assert.equal(response.tabId, 3);
  assert.equal(h.storage["unswitch-state"].lockedTabId, 3);
  assert.equal(h.storage["unswitch-state"].lockedWindowId, 11);
});

test("an unlock requested before a tab switch is applied does not pull focus back", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  h.tabUpdates.length = 0;
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.message("unlockLock");
  await h.flush();
  assert.equal(h.tabUpdates.length, 0);
  assert.equal(h.storage["unswitch-state"].mode, "off");
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, false);
});

test("a previously allowed extra tab is sent back to the locked tab", async () => {
  const h = createHarness();
  h.tabs.set(3, {
    id: 3,
    windowId: 11,
    title: "Reference",
    url: "https://docs.example/",
    active: true,
  });
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  await h.message("addTabToLock", { tabId: 3 });
  h.tabUpdates.length = 0;
  h.events.focused.listener(11);
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
});

test("a disallowed tab in another window is sent back to the locked tab", async () => {
  const h = createHarness();
  h.tabs.set(3, {
    id: 3,
    windowId: 11,
    title: "Elsewhere",
    url: "https://elsewhere.example/",
    active: true,
  });
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  h.tabUpdates.length = 0;
  h.events.focused.listener(11);
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
});

test("navigating the locked tab in the same browser session keeps the lock", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1 });
  h.tabs.get(1).url = "https://focus.example/next";
  h.events.updated.listener(1, { url: "https://focus.example/next" });
  await h.flush();
  const response = await h.message("getState");
  assert.equal(response.state.mode, "locked");
  assert.equal(response.state.lockedTabId, 1);
  assert.equal(response.state.lockedTabRecords[0].url, "https://focus.example/next");
});

test("a browser restart rebinds the locked tab by URL", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 100,
    lockedTabIds: [100, 101],
    lockedWindowId: 1,
    lockedTabRecords: [
      { id: 100, url: "https://notes.example/a", windowId: 1, primary: true },
      { id: 101, url: "https://docs.example/b", windowId: 2, primary: false },
    ],
  });
  h.tabs.set(5, {
    id: 5,
    windowId: 11,
    title: "Docs",
    url: "https://docs.example/b",
    active: false,
  });
  h.tabs.set(6, {
    id: 6,
    windowId: 12,
    title: "Notes",
    url: "https://notes.example/a",
    active: true,
  });

  h.events.startup.listener();
  await h.flush();
  const state = h.storage["unswitch-state"];
  assert.equal(state.mode, "locked");
  assert.equal(state.lockedTabId, 6);
  assert.deepEqual(state.lockedTabIds, [6]);
  assert.equal(state.lockedWindowId, 12);

  await h.message("unlockLock");
  assert.equal(h.storage["unswitch-state"].mode, "off");
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, false);
});

test("a browser restart drops a lock that no longer matches an open tab", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 100,
    lockedTabIds: [100],
    lockedWindowId: 1,
    lockedTabRecords: [{ id: 100, url: "https://gone.example/", windowId: 1, primary: true }],
  });
  h.session["unswitch-reconcile-attempts"] = 4;

  h.events.startup.listener();
  await h.flush();
  assert.equal(h.storage["unswitch-state"].mode, "off");
  assert.equal(h.storage["unswitch-state"].lockedTabId, null);
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, false);
});

test("restart waits until restored tabs have targets before dropping a session", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 100,
    lockedTabIds: [100],
    lockedWindowId: 1,
    lockedTabRecords: [{ id: 100, url: "https://focus.example/deep", windowId: 1, primary: true }],
  });
  for (const tab of h.tabs.values()) tab.url = "";

  h.events.startup.listener();
  await h.flush();
  assert.equal(h.storage["unswitch-state"].mode, "locked");
  assert.equal(h.alarms.get("tab-lock-reconcile").when > Date.now(), true);
  h.tabUpdates.length = 0;
  h.events.activated.listener({ tabId: 2, windowId: 10 });
  await h.flush();
  assert.equal(h.tabUpdates.length, 0);
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, false);

  h.tabs.get(1).url = "https://focus.example/deep";
  h.events.alarm.listener({ name: "tab-lock-reconcile" });
  await h.flush();
  assert.equal(h.storage["unswitch-state"].mode, "locked");
  assert.equal(h.storage["unswitch-state"].lockedTabId, 1);
  assert.equal(h.alarms.has("tab-lock-reconcile"), false);
  assert.equal((await h.message("getTabBlockState", {}, { tab: { id: 2 } })).blocked, true);
});

test("a restoring tab is matched by pendingUrl", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 100,
    lockedTabIds: [100],
    lockedWindowId: 1,
    lockedTabRecords: [{ id: 100, url: "https://focus.example/deep", windowId: 1, primary: true }],
  });
  h.tabs.set(7, {
    id: 7,
    windowId: 10,
    title: "Restoring",
    url: "about:blank",
    pendingUrl: "https://focus.example/deep",
    active: true,
  });

  h.events.startup.listener();
  await h.flush();
  const state = h.storage["unswitch-state"];
  assert.equal(state.mode, "locked");
  assert.equal(state.lockedTabId, 7);
});

test("an extension update keeps the open tab when its URL changed", async () => {
  const h = createHarness({
    mode: "locked",
    lockedTabId: 1,
    lockedTabIds: [1],
    lockedWindowId: 10,
    lockedTabRecords: [{ id: 1, url: "https://focus.example/old", windowId: 10, primary: true }],
  });
  h.tabs.get(1).url = "https://focus.example/now";
  h.tabs.set(4, {
    id: 4,
    windowId: 10,
    title: "Old copy",
    url: "https://focus.example/old",
    active: false,
  });

  h.events.installed.listener({ reason: "update" });
  await h.flush();
  const state = h.storage["unswitch-state"];
  assert.equal(state.mode, "locked");
  assert.equal(state.lockedTabId, 1);
  assert.equal(state.lockedTabRecords[0].url, "https://focus.example/now");
});

test("removed features are gone from the popup", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(__dirname, "../popup/popup.html"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "../popup/popup.js"), "utf8");
  assert.equal(html.includes("Pomodoro"), false);
  assert.equal(html.includes("Breathing"), false);
  assert.equal(html.includes("Manage Locked Tabs"), false);
  assert.equal(html.includes("Pro"), false);
  assert.equal(html.includes("license"), false);
  assert.equal(js.includes("startPomodoro"), false);
  assert.equal(js.includes("lifeline"), false);
  assert.equal(js.includes("startCheckout"), false);
  assert.match(html, /Task \(optional\)/);
  assert.match(html, /This tab is locked/);
  assert.match(html, /Are you sure you want to unlock this tab\?/);
  assert.match(js, /setUnlockConfirmOpen\(true\)/);
  assert.match(js, /unlockLock/);
  assert.equal(html.includes("Donate"), false);
  assert.equal(html.includes("Other amount"), false);
  assert.equal(html.includes("Any amount"), false);
  assert.equal(js.includes("chooseDonationAmount"), false);
  assert.equal(js.includes("getDonationChoice"), false);
});

test("a new tab closes while locked and stays closed after it is removed", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1, taskText: "" });
  h.tabs.set(4, {
    id: 4,
    windowId: 10,
    title: "New Tab",
    url: "chrome://newtab/",
    active: true,
  });
  h.events.created.listener({ id: 4, windowId: 10, url: "chrome://newtab/" });
  await h.flush();
  assert.equal(h.tabRemovals.includes(4), true);
  assert.equal(h.tabs.has(4), false);
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.active));
});

test("a new tab stays open when no tab is locked", async () => {
  const h = createHarness();
  h.tabs.set(4, { id: 4, windowId: 10, title: "New Tab", url: "chrome://newtab/", active: true });
  h.events.created.listener({ id: 4, windowId: 10 });
  await h.flush();
  assert.equal(h.tabRemovals.length, 0);
  assert.equal(h.tabs.has(4), true);
});

test("going to another website restores the focused page", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1, taskText: "" });
  h.tabs.get(1).url = "https://elsewhere.example/";
  h.events.updated.listener(1, { url: "https://elsewhere.example/", status: "loading" });
  await h.flush();
  assert.ok(h.tabUpdates.some(({ tabId, changes }) => tabId === 1 && changes.url === "https://focus.example/"));
  assert.equal(h.storage["unswitch-state"].mode, "locked");
  assert.equal(h.storage["unswitch-state"].lockedTabRecords[0].url, "https://focus.example/");
});

test("same-site navigation stays on the focused tab", async () => {
  const h = createHarness();
  await h.message("toggleLock", { intent: "lock", tabId: 1, taskText: "" });
  h.tabUpdates.length = 0;
  h.tabs.get(1).url = "https://focus.example/next";
  h.events.updated.listener(1, { url: "https://focus.example/next", status: "complete" });
  await h.flush();
  assert.equal(h.tabUpdates.some(({ changes }) => changes.url), false);
  assert.equal(h.storage["unswitch-state"].lockedTabRecords[0].url, "https://focus.example/next");
});

test("donation actions are not available", async () => {
  const h = createHarness();
  assert.equal((await h.message("chooseDonationAmount", { amount: 7.5 })).error, "Unknown action");
  assert.equal((await h.message("getDonationChoice")).error, "Unknown action");
  assert.equal((await h.message("startCheckout", { plan: "monthly" })).error, "Unknown action");
  assert.equal(h.storage["unswitch-donation-amount"], undefined);
});

test("the lock screen shows Tab Locked with a lock icon", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const js = fs.readFileSync(path.join(__dirname, "../content/blocker.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../content/blocker.css"), "utf8");
  assert.match(js, /🔒/);
  assert.match(js, /Tab Locked/);
  assert.match(js, /unswitch-blocker-badge/);
  assert.match(js, /unswitch-blocker-task/);
  assert.match(css, /background: #000/);
});
