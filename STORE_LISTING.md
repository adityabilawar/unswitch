# Chrome Web Store listing draft

## Suggested summary

Lock the current tab, show an optional task, close new tabs, and return from another website.

## Suggested detailed description

Tab Lock keeps you on the current tab while you finish the work in front of you.

### Current-tab lock

- Lock the current tab in one click.
- Add an optional task. Locking also works when the task field is empty.
- While the tab is locked, the browser tab title is prefixed with Locked, and the page shows that it is locked. An entered task stays visible under that indication.
- Opening a new tab while locked closes that new tab automatically and keeps the locked tab in front.
- Going to another website shows a dark Tab Locked screen with a lock icon and optional focus task, then returns immediately to the locked tab.
- Switching to another tab shows the same locked return screen and returns to the locked tab.
- Optionally ask before a link leaves the current website. Same-site and subdomain links stay uninterrupted.
- Unlock asks for confirmation first. Cancel keeps the tab locked.

### Private by design

Tab Lock has no account, analytics, ads, or remote server. The lock, optional task, and leave-site preference stay in Chrome's local extension storage and are not transmitted.

### Browser limitations

Chrome does not allow extensions to place a blocker on internal pages such as `chrome://` pages or the Chrome Web Store. When one of those pages is selected while a tab is locked, Tab Lock returns directly to the locked tab.

## Permission explanations

- **Tabs:** identify the locked tab, close a new tab opened while locked, and return to the locked tab.
- **Storage:** keep the current lock, optional task, and leave-site preference locally.
- **Alarms:** restore the lock after the browser restarts when the locked tab is still open.
- **Scripting and website access:** show the locked indication, the optional leave-site prompt, and the locked return screen on ordinary webpages.

## 1.4.0 release notes

Lock the current tab, with an optional task shown while it is locked. A new tab opened while locked closes automatically. Going to another website shows a dark Tab Locked return screen and returns to the locked tab. Switching away returns to the locked tab, and unlock ends the lock.
