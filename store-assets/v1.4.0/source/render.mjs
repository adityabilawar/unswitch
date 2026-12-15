import { chromium } from "playwright-core";
import { mkdir, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, "..");
const mediaDir =
  "/cursor/stores/bc-9a5f9f66-3823-4645-b33d-e2e8967993f4/media/store-assets-redesign";
const iconsDir = path.resolve(__dirname, "../../../icons");
const studio = pathToFileURL(path.join(__dirname, "studio.html")).href;

const shots = [
  { asset: "screen1", file: "screenshot-1-popup-unlocked-1280x800.png", w: 1280, h: 800 },
  { asset: "screen2", file: "screenshot-2-locked-indication-1280x800.png", w: 1280, h: 800 },
  { asset: "screen3", file: "screenshot-3-optional-task-1280x800.png", w: 1280, h: 800 },
  { asset: "screen4", file: "screenshot-4-locked-return-1280x800.png", w: 1280, h: 800 },
  { asset: "screen5", file: "screenshot-5-product-1280x800.png", w: 1280, h: 800 },
  { asset: "small", file: "small-promo-tile-440x280.png", w: 440, h: 280 },
  { asset: "marquee", file: "marquee-promo-tile-1400x560.png", w: 1400, h: 560 },
  { asset: "icon-locked", file: "store-icon-locked-512.png", w: 512, h: 512 },
  { asset: "icon-unlocked", file: "store-icon-512.png", w: 512, h: 512 },
];

const toolbar = [
  { asset: "icon-locked", prefix: "icon-locked", sizes: [16, 32, 48, 128] },
  { asset: "icon-unlocked", prefix: "icon-unlocked", sizes: [16, 32, 48, 128] },
];

await mkdir(outDir, { recursive: true });
await mkdir(mediaDir, { recursive: true });
await mkdir(iconsDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome-stable",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

async function capture(asset, width, height, dest) {
  const page = await browser.newPage({
    viewport: { width, height },
    deviceScaleFactor: 1,
  });
  await page.goto(`${studio}?asset=${asset}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(120);
  await page.screenshot({ path: dest, type: "png" });
  await page.close();
}

for (const shot of shots) {
  const dest = path.join(outDir, shot.file);
  await capture(shot.asset, shot.w, shot.h, dest);
  await copyFile(dest, path.join(mediaDir, shot.file));
  console.log("wrote", shot.file);
}

// Store icon 128 from unlocked 512 via browser capture at 128
await capture("icon-unlocked", 128, 128, path.join(outDir, "store-icon-128.png"));
await copyFile(path.join(outDir, "store-icon-128.png"), path.join(mediaDir, "store-icon-128.png"));
console.log("wrote store-icon-128.png");

await capture("icon-locked", 128, 128, path.join(outDir, "store-icon-locked-128.png"));
await copyFile(
  path.join(outDir, "store-icon-locked-128.png"),
  path.join(mediaDir, "store-icon-locked-128.png")
);
console.log("wrote store-icon-locked-128.png");

for (const set of toolbar) {
  for (const size of set.sizes) {
    const file = `${set.prefix}-${size}.png`;
    const dest = path.join(iconsDir, file);
    await capture(set.asset, size, size, dest);
    await copyFile(dest, path.join(mediaDir, file));
    console.log("wrote", file);
  }
}

await browser.close();
console.log("done");
