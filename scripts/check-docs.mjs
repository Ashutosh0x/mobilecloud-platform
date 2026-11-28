#!/usr/bin/env node
/**
 * Checks relative links in docs/ and README.md.
 * Skips http(s), mailto, and pure anchors. Does not use the network.
 *
 *   node scripts/check-docs.mjs
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const files = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith(".md")) files.push(path);
  }
}

const roots = [
  "docs/getting-started",
  "docs/architecture",
  "docs/development",
  "docs/web",
  "docs/android",
  "docs/rust",
  "docs/cli",
  "docs/operations",
  "docs/security",
  "docs/integrations",
  "docs/reference",
];
for (const rel of roots) walk(join(root, rel));
files.push(join(root, "docs", "README.md"), join(root, "README.md"));

const link = /\[[^\]]*\]\(([^)\s]+)\)/g;
let failed = 0;
for (const file of files) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(link)) {
    const raw = match[1];
    if (/^(https?:|mailto:|#|file:)/.test(raw)) continue;
    if (/[[\]*]/.test(raw)) continue;
    const [pathPart, anchor] = raw.split("#");
    if (!pathPart) continue;
    const target = resolve(dirname(file), decodeURIComponent(pathPart));
    if (!existsSync(target)) {
      console.error(`${file.slice(root.length + 1)} -> missing ${raw}`);
      failed += 1;
      continue;
    }
    if (anchor && target.endsWith(".md")) {
      const body = readFileSync(target, "utf8");
      const headings = new Set();
      for (const line of body.split(/\r?\n/)) {
        const heading = /^(#{1,6})\s+(.+)$/.exec(line);
        if (!heading) continue;
        const slug = heading[2]
          .trim()
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .replace(/\s+/g, "-");
        headings.add(slug);
      }
      if (!headings.has(anchor.toLowerCase())) {
        console.error(`${file.slice(root.length + 1)} -> missing anchor #${anchor} in ${pathPart}`);
        failed += 1;
      }
    }
  }
}

if (failed) {
  console.error(`${failed} documentation link${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log(`ok ${files.length} markdown files`);
