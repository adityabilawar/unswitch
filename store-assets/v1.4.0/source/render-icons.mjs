import { chromium } from "playwright-core";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, "..");
const mediaDir =
  "/cursor/stores/bc-9a5f9f66-3823-4645-b33d-e2e8967993f4/media/store-assets-redesign";
const iconsDir = path.resolve(__dirname, "../../../icons");

await mkdir(outDir, { recursive: true });
await mkdir(mediaDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: "/usr/bin/google-chrome-stable",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

async function shoot(htmlFile, size, dest) {
  const page = await browser.newPage({
    viewport: { width: size, height: size },
    deviceScaleFactor: 1,
  });
  await page.goto(pathToFileURL(path.join(__dirname, htmlFile)).href, {
    waitUntil: "networkidle",
  });
  await page.screenshot({ path: dest, type: "png", omitBackground: true });
  await page.close();
}

const jobs = [
  ["icon-locked.html", "icon-locked", [16, 32, 48, 128], iconsDir],
  ["icon-unlocked.html", "icon-unlocked", [16, 32, 48, 128], iconsDir],
  ["icon-unlocked.html", "store-icon", [128, 512], outDir],
  ["icon-locked.html", "store-icon-locked", [128, 512], outDir],
];

for (const [html, prefix, sizes, dir] of jobs) {
  for (const size of sizes) {
    const file = `${prefix}-${size}.png`;
    const dest = path.join(dir, file);
    await shoot(html, size, dest);
    await copyFile(dest, path.join(mediaDir, file));
    // also keep un-suffixed store names used previously
    if (prefix === "store-icon" && size === 512) {
      await copyFile(dest, path.join(outDir, "store-icon-512.png"));
      await copyFile(dest, path.join(mediaDir, "store-icon-512.png"));
    }
    if (prefix === "store-icon" && size === 128) {
      await copyFile(dest, path.join(outDir, "store-icon-128.png"));
      await copyFile(dest, path.join(mediaDir, "store-icon-128.png"));
    }
    if (prefix === "store-icon-locked" && size === 512) {
      await copyFile(dest, path.join(outDir, "store-icon-locked-512.png"));
      await copyFile(dest, path.join(mediaDir, "store-icon-locked-512.png"));
    }
    console.log("wrote", file);
  }
}

await browser.close();
console.log("icons done");
