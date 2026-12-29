/**
 * Tab Lock – Focus Mode - Locked-tab indication, plus the optional task reminder.
 * The locked tab title is prefixed so the browser tab strip shows the lock.
 */

(async function () {
  const TITLE_PREFIX = "🔒 Locked · ";
  const TITLE_ONLY = "🔒 Locked";

  function stripLockedTitle(title) {
    let value = String(title || "");
    while (value.startsWith(TITLE_PREFIX)) value = value.slice(TITLE_PREFIX.length);
    if (value === TITLE_ONLY) return "";
    return value;
  }

  function restoreTitle() {
    if (typeof document.title !== "string") return;
    const base = stripLockedTitle(document.title);
    if (document.title !== base) {
      try {
        document.title = base;
      } catch (_) {}
    }
  }

  if (typeof window.__unswitchReminderCleanup === "function") {
    window.__unswitchReminderCleanup();
  }
  const existingBanner = document.getElementById("unswitch-reminder");
  if (existingBanner) existingBanner.remove();

  const { "unswitch-state": state, "unswitch-reminder-position": savedPos } =
    await chrome.storage.local.get(["unswitch-state", "unswitch-reminder-position"]);
  if (state?.mode !== "locked") {
    restoreTitle();
    return;
  }
  const taskText = (state?.taskText || "").trim();

  let applyingTitle = false;
  let titleObserver = null;

  function lockedTitleFor(title) {
    const base = stripLockedTitle(title);
    return base ? TITLE_PREFIX + base : TITLE_ONLY;
  }

  function applyLockedTitle() {
    if (typeof document.title !== "string") return;
    const next = lockedTitleFor(document.title);
    if (document.title === next) return;
    applyingTitle = true;
    try {
      document.title = next;
    } catch (_) {}
    applyingTitle = false;
  }

  function watchTitle() {
    if (typeof MutationObserver !== "function") return;
    titleObserver = new MutationObserver(() => {
      if (applyingTitle) return;
      applyLockedTitle();
    });
    const root = document.head || document.documentElement;
    if (root) {
      titleObserver.observe(root, { childList: true, subtree: true, characterData: true });
    }
  }

  applyLockedTitle();
  watchTitle();

  const escaped = taskText
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const banner = document.createElement("div");
  banner.id = "unswitch-reminder";
  banner.setAttribute("role", "status");
  banner.innerHTML = `
    <div class="unswitch-reminder-label">This tab is locked</div>
    ${escaped ? `<div class="unswitch-reminder-text">${escaped}</div>` : ""}
  `;

  if (savedPos && typeof savedPos.top === "number" && typeof savedPos.left === "number") {
    banner.style.top = savedPos.top + "px";
    banner.style.left = savedPos.left + "px";
    banner.style.transform = "none";
  }

  let activePointerId = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let elStartX = 0;
  let elStartY = 0;

  function clampPosition(left, top) {
    const maxLeft = Math.max(0, window.innerWidth - banner.offsetWidth);
    const maxTop = Math.max(0, window.innerHeight - banner.offsetHeight);
    return {
      left: Math.max(0, Math.min(maxLeft, left)),
      top: Math.max(0, Math.min(maxTop, top)),
    };
  }

  function applyPosition(left, top) {
    const next = clampPosition(left, top);
    banner.style.left = next.left + "px";
    banner.style.top = next.top + "px";
    banner.style.transform = "none";
  }

  function saveCurrentPosition() {
    const rect = banner.getBoundingClientRect();
    chrome.storage.local.set({
      "unswitch-reminder-position": { top: rect.top, left: rect.left },
    });
  }

  function onPointerDown(e) {
    if (!e.isPrimary) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;

    e.preventDefault();
    const rect = banner.getBoundingClientRect();
    activePointerId = e.pointerId;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    elStartX = rect.left;
    elStartY = rect.top;
    banner.classList.add("unswitch-reminder-dragging");
    banner.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e) {
    if (e.pointerId !== activePointerId) return;

    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    applyPosition(elStartX + dx, elStartY + dy);
  }

  function endDrag(e) {
    if (e.pointerId !== activePointerId) return;

    activePointerId = null;
    banner.classList.remove("unswitch-reminder-dragging");
    saveCurrentPosition();
  }

  function onDoubleClick() {
    chrome.storage.local.remove("unswitch-reminder-position");
    banner.style.top = "";
    banner.style.left = "";
    banner.style.transform = "";
  }

  function handleResize() {
    if (!banner.style.left || !banner.style.top || banner.style.transform !== "none") return;
    const rect = banner.getBoundingClientRect();
    applyPosition(rect.left, rect.top);
    saveCurrentPosition();
  }

  function handleSessionChange(changes, area) {
    const change = changes["unswitch-state"];
    if (area === "local" && change && (
      change.newValue?.mode !== change.oldValue?.mode ||
      change.newValue?.taskText !== change.oldValue?.taskText ||
      change.newValue?.lockedTabId !== change.oldValue?.lockedTabId
    )) {
      window.__unswitchReminderCleanup?.();
    }
  }

  banner.addEventListener("pointerdown", onPointerDown);
  banner.addEventListener("pointermove", onPointerMove);
  banner.addEventListener("pointerup", endDrag);
  banner.addEventListener("pointercancel", endDrag);
  banner.addEventListener("lostpointercapture", endDrag);
  banner.addEventListener("dblclick", onDoubleClick);
  window.addEventListener("resize", handleResize);
  chrome.storage.onChanged.addListener(handleSessionChange);
  window.__unswitchReminderCleanup = () => {
    chrome.storage.onChanged.removeListener(handleSessionChange);
    window.removeEventListener("resize", handleResize);
    banner.removeEventListener("pointerdown", onPointerDown);
    banner.removeEventListener("pointermove", onPointerMove);
    banner.removeEventListener("pointerup", endDrag);
    banner.removeEventListener("pointercancel", endDrag);
    banner.removeEventListener("lostpointercapture", endDrag);
    banner.removeEventListener("dblclick", onDoubleClick);
    if (titleObserver) titleObserver.disconnect();
    restoreTitle();
    banner.remove();
    delete window.__unswitchReminderCleanup;
  };
  (document.body || document.documentElement)?.appendChild(banner);

  const latest = await chrome.storage.local.get("unswitch-state");
  if (latest["unswitch-state"]?.mode !== "locked") {
    window.__unswitchReminderCleanup?.();
  }
})();
