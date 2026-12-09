import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(scriptDir, "..");
const srcDir = path.join(pkgDir, "src");

function collectTestFiles(dir) {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

const testFiles = collectTestFiles(srcDir).sort((a, b) =>
  a.localeCompare(b),
);

if (testFiles.length === 0) {
  console.error(`[extension-test] No *.test.ts files found under ${srcDir}`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli", {
  paths: [
    pkgDir,
    path.resolve(pkgDir, "../server"),
    path.resolve(pkgDir, "../.."),
  ],
});

for (const testFile of testFiles) {
  const relPath = path.relative(pkgDir, testFile);
  console.log(`[extension-test] Running ${relPath}`);
  const result = spawnSync(process.execPath, [tsxCli, testFile], {
    cwd: pkgDir,
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

console.log(`[extension-test] Passed ${testFiles.length} test file(s).`);
