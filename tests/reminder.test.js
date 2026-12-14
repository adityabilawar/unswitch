const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function render(state) {
  let banner = null;
  const document = {
    body: {
      appendChild(node) {
        banner = node;
      },
    },
    documentElement: {},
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
  });
  return {
    async ready() {
      await new Promise((resolve) => setImmediate(resolve));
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
  const banner = await render({ mode: "off", taskText: "Write" }).ready();
  assert.equal(banner, null);
});
