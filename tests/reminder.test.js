const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function render(state, options = {}) {
  let banner = null;
  const document = {
    title: options.title ?? "Focus page",
    body: {
      appendChild(node) {
        banner = node;
      },
    },
    documentElement: {},
    head: {},
    getElementById() {
      return banner;
    },
    createElement() {
      return {
        id: "",
        style: {},
        classList: { add() {}, remove() {} },
        innerHTML: "",
        setAttribute() {},
        addEventListener() {},
        removeEventListener() {},
        remove() {
          banner = null;
        },
        getBoundingClientRect() {
          return { top: 0, left: 0 };
        },
      };
    },
  };
  const chrome = {
    storage: {
      local: {
        async get() {
          return { "unswitch-state": state };
        },
        set() {},
        remove() {},
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
  const window = {
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 1200,
    innerHeight: 800,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../content/reminder.js"), "utf8"), {
    chrome,
    document,
    window,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  return {
    document,
    window,
    async ready() {
      for (let i = 0; i < 8; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return banner;
    },
  };
}

test("a locked tab shows that it is locked when the task is empty", async () => {
  const banner = await render({ mode: "locked", taskText: "" }).ready();
  assert.equal(banner.id, "unswitch-reminder");
  assert.match(banner.innerHTML, /This tab is locked/);
  assert.equal(banner.innerHTML.includes("unswitch-reminder-text"), false);
});

test("a locked tab shows the optional task under the locked indication", async () => {
  const banner = await render({ mode: "locked", taskText: "Write <notes>" }).ready();
  assert.match(banner.innerHTML, /This tab is locked/);
  assert.match(banner.innerHTML, /Write &lt;notes&gt;/);
});

test("an unlocked page does not show the locked indication", async () => {
  const page = render({ mode: "off", taskText: "Write" });
  const banner = await page.ready();
  assert.equal(banner, null);
  assert.equal(page.document.title, "Focus page");
});

test("an unlocked page strips a leftover locked title prefix", async () => {
  const page = render({ mode: "off", taskText: "" }, { title: "🔒 Locked · Example Domain" });
  await page.ready();
  assert.equal(page.document.title, "Example Domain");
});

test("a locked tab prefixes the browser tab title", async () => {
  const page = render({ mode: "locked", taskText: "" }, { title: "Example Domain" });
  await page.ready();
  assert.equal(page.document.title, "🔒 Locked · Example Domain");
});

test("a locked tab does not double an existing title prefix", async () => {
  const page = render(
    { mode: "locked", taskText: "" },
    { title: "🔒 Locked · 🔒 Locked · Example Domain" }
  );
  await page.ready();
  assert.equal(page.document.title, "🔒 Locked · Example Domain");
});

test("unlocking restores the original browser tab title", async () => {
  const page = render({ mode: "locked", taskText: "" }, { title: "Example Domain" });
  await page.ready();
  page.window.__unswitchReminderCleanup();
  assert.equal(page.document.title, "Example Domain");
});
