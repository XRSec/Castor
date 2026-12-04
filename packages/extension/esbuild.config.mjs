import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");

fs.mkdirSync(distDir, { recursive: true });

const commonOptions = {
  bundle: true,
  platform: "browser",
  target: "chrome120",
  sourcemap: true,
  logLevel: "info",
};

await Promise.all([
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(__dirname, "src/background/index.ts")],
    outfile: path.join(distDir, "background.js"),
    format: "esm",
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(__dirname, "src/content/isolated.ts")],
    outfile: path.join(distDir, "content-isolated.js"),
    format: "iife",
  }),
  esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(__dirname, "src/content/mainWorld.ts")],
    outfile: path.join(distDir, "content-main.js"),
    format: "iife",
  }),
]);

fs.copyFileSync(
  path.join(__dirname, "manifest.json"),
  path.join(distDir, "manifest.json"),
);
