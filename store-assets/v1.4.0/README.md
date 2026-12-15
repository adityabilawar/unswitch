# Tab Lock 1.4.0 store assets

Dark-mode icons and Chrome Web Store images for the simple current-tab lock product.

## Files

| File | Size | Use |
| --- | --- | --- |
| `store-icon-128.png` | 128×128 | Store listing icon |
| `store-icon-512.png` | 512×512 | Store listing icon |
| `store-icon-locked-128.png` / `store-icon-locked-512.png` | 128 / 512 | Locked-state mark |
| `screenshot-1-popup-unlocked-1280x800.png` | 1280×800 | Popup unlocked |
| `screenshot-2-locked-indication-1280x800.png` | 1280×800 | Locked indication + popup |
| `screenshot-3-optional-task-1280x800.png` | 1280×800 | Optional task field |
| `screenshot-4-locked-return-1280x800.png` | 1280×800 | Tab Locked return screen |
| `screenshot-5-product-1280x800.png` | 1280×800 | Product overview |
| `small-promo-tile-440x280.png` | 440×280 | Small promo tile |
| `marquee-promo-tile-1400x560.png` | 1400×560 | Marquee promo tile |

Toolbar icons live in `/icons` (`icon-locked-*`, `icon-unlocked-*` at 16/32/48/128).

Regenerate from `source/studio.html` with `source/render.mjs` and `source/render-icons.mjs` (requires Playwright + Chrome). Do not upload these to the Chrome Web Store from this folder without an explicit publish request.
