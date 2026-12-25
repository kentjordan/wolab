// Copies the browser (UMD) builds of the chart libraries into public/viz/libs
// so the sandboxed visualization frame can load them offline from the app's
// own origin. Their package export maps do not expose these files to imports.
import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "public", "viz", "libs");
mkdirSync(out, { recursive: true });

const files = {
  "plotly.min.js": "node_modules/plotly.js-dist-min/plotly.min.js",
  "vega.min.js": "node_modules/vega/build/vega.min.js",
  "vega-lite.min.js": "node_modules/vega-lite/build/vega-lite.min.js",
  "vega-embed.min.js": "node_modules/vega-embed/build/vega-embed.min.js",
};

for (const [name, src] of Object.entries(files)) {
  const from = join(root, src);
  if (!existsSync(from)) {
    console.error(`copy-viz-libs: missing ${src} (run npm install)`);
    process.exit(1);
  }
  copyFileSync(from, join(out, name));
}
console.log(`copy-viz-libs: ${Object.keys(files).length} libraries -> public/viz/libs`);
