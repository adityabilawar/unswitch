# Tab Lock – Focus Mode

A Chrome extension that locks the current tab and returns to it if you switch away.

**Version:** 1.3.0 (see `manifest.json`)

## Features

### Tab Lock (toggle)

- Click the extension icon and choose **Lock Tab** to lock the current tab. A task is optional, and locking works when the task field is empty.
- While locked, the tab shows **This tab is locked**. An entered task appears under that indication and in the popup.
- If you switch to another tab, Tab Lock shows a black screen with a lock icon and returns you to the locked tab.
- Opening a new tab while locked closes that new tab and keeps the focused tab.
- Going to another website from the locked tab shows the black lock screen, then restores the focused page.
- The popup includes a donation amount chooser. Any amount can be entered. A donation link is still needed before a donation can be charged.
- Optional **Leave-site warning**: when enabled, links from the locked tab to a different hostname ask for confirmation (same-site and subdomain navigation is not interrupted).
- Click **Unlock Tab** to disable the lock.
- The toolbar icon switches between locked and unlocked artwork; the badge shows **ON** when a lock is active.

## Installation

1. Clone or download this repository.
2. Open Chrome and go to `chrome://extensions/`.
3. Turn on **Developer mode** (toggle in the top-right).
4. Click **Load unpacked**.
5. Select the `unswitch` project folder (or your local clone path).

## Usage

1. Go to the tab you want to focus in (document, IDE, study page, and so on).
2. Click the Tab Lock icon in the Chrome toolbar.
3. Choose **Lock Tab**. Leave the task empty, or enter one if you want it shown while the tab is locked.

## Requirements

- Chrome 88 or later (Manifest V3)
- **Permissions:** `tabs`, `scripting`, `alarms`, `storage`
- **Host permissions:** `<all_urls>` (needed to inject the blocker and locked-tab indication on ordinary web pages)

## Project structure

```
unswitch/
  manifest.json          # Extension manifest (Manifest V3)
  background.js          # Service worker: current-tab lock state and tab/window handlers
  popup/
    popup.html           # Toolbar popup UI
    popup.css
    popup.js
  content/
    blocker.js           # Black lock screen with a lock icon (content script)
    blocker.css
    leave-domain.js      # Confirm before leaving the current site from the locked tab while locked
    reminder.js          # Locked-tab indication, plus the optional task text
    reminder.css
  blocked/
    blocked.html         # Fallback blocked page
    blocked.css
  icons/                 # Locked / unlocked toolbar icons (16, 32, 48, 128 px)
  store-assets/          # Icons and screenshots for store listing (optional)
```

## Manual testing checklist

- [ ] **Tab lock toggle**: Lock with an empty task → the tab shows that it is locked → switch to another tab → return to the locked tab.
- [ ] **Unlock**: Unlock from popup → switch tabs freely.
- [ ] **Icon / badge**: Icon reflects lock state; badge shows **ON** when locked.
- [ ] **Locked tab closed**: Closing the locked tab disables the lock.
- [ ] **Leave-site warning**: On the locked tab, click an external link → confirm dialog; cancel stays on page.
- [ ] **Cross-window**: Lock in window A → focus window B with another tab → forced back to the locked tab.
- [ ] **Donation amount**: Choose a preset or enter any amount, then choose **Donate this amount**. The chosen amount is kept, and the popup says a donation link is still needed before it can be charged.

## License

MIT
