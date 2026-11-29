import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Puts `next-env.d.ts` back the way the repository holds it.
 *
 * Next.js rewrites that file with a reference to the type directory of
 * whichever instance built last — `.next-production`, `.next-demo`,
 * `.next-operator` — and reformats `tsconfig.json` when it adds an include.
 * Each of the three local instances owns a different output directory, so
 * running two of them leaves tracked files dirty and a reviewer cannot tell
 * from the diff whether a configuration change was intentional.
 *
 * The route types are already in `tsconfig.json`'s `include` list — every
 * instance's type directory is there — so the reference line in
 * `next-env.d.ts` is redundant, and the file is put back without it.
 */

const CANONICAL = [
  '/// <reference types="next" />',
  '/// <reference types="next/image-types/global" />',
  "",
  "// NOTE: This file should not be edited",
  "// see https://nextjs.org/docs/app/api-reference/config/typescript for more information.",
  "",
].join("\n");

/** Removes the per-instance type reference from `next-env.d.ts`. */
export function normalizeNextEnv(appRoot) {
  const path = join(appRoot, "next-env.d.ts");
  if (!existsSync(path)) return false;
  const current = readFileSync(path, "utf8");
  if (current === CANONICAL) return false;
  writeFileSync(path, CANONICAL, "utf8");
  return true;
}
