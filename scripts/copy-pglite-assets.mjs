import { copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const srcDir = join(root, "node_modules/@electric-sql/pglite/dist");
const files = ["pglite.data", "pglite.wasm", "initdb.wasm"];
const outRoot = join(root, ".vercel/output/functions");

function findLibs(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!statSync(path).isDirectory()) continue;
    if (name === "_libs") acc.push(path);
    else findLibs(path, acc);
  }
  return acc;
}

if (!existsSync(outRoot)) {
  console.log("[pglite] no .vercel/output yet, skip");
  process.exit(0);
}

const libs = findLibs(outRoot);
if (libs.length === 0) {
  console.warn("[pglite] built function has no _libs directory");
  process.exit(1);
}

for (const dir of libs) {
  for (const file of files) {
    copyFileSync(join(srcDir, file), join(dir, file));
  }
  console.log(`[pglite] copied ${files.join(", ")} → ${dir}`);
}
