import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

/**
 * The console's design system, checked against the stylesheet itself.
 *
 * Two rules are enforced here:
 *
 *   1. Every colour outside the two token blocks is a token reference. A
 *      hard-coded surface is how the light theme ended up rendering the
 *      sign-in form in near-black on near-black — the light palette simply
 *      had no way to reach it.
 *   2. The light palette's text colours meet WCAG AA against the surfaces
 *      they are used on. Dark is the default, so the light palette is the
 *      one that quietly goes wrong.
 */

const cssPath = fileURLToPath(new URL("../../app/globals.css", import.meta.url));
const css = readFileSync(cssPath, "utf8");

/** The token block of one palette, as a map of custom property → value. */
function palette(selector: string): Map<string, string> {
  const match = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `the ${selector} token block exists`);
  const tokens = new Map<string, string>();
  for (const declaration of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens.set(declaration[1], declaration[2].trim());
  }
  return tokens;
}

const dark = palette(":root");
const light = palette('[data-theme="light"]');

/** The stylesheet with both token blocks removed. */
const rules = css
  .replace(/(?:^|\n):root\s*\{[^}]*\}/, "")
  .replace(/(?:^|\n)\[data-theme="light"\]\s*\{[^}]*\}/, "");

/* --------------------------------------------------------------- colour ---- */

test("no colour outside the token blocks is hard-coded", () => {
  const literals = [...new Set([...rules.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((match) => match[0].toLowerCase()))];
  assert.deepEqual(
    literals,
    [],
    "every colour outside :root and [data-theme=\"light\"] must be a token reference: " + literals.join(", "),
  );
});

test("every colour the stylesheet uses is a token that exists", () => {
  const referenced = new Set([...rules.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]));
  // A custom property that is never defined resolves to nothing at computed
  // value time: the declaration that used it is dropped, silently. The
  // Next.js font variables are injected by `localFont` on the document, and
  // a property such as `--metric-color` is set by the rule that uses it.
  const providedElsewhere = new Set([
    "--font-sans",
    "--font-mono",
    ...[...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]),
  ]);
  const missing = [...referenced].filter((token) => !providedElsewhere.has(token)).sort();
  assert.deepEqual(missing, [], "every referenced token must be defined somewhere");
  // The light palette overrides a subset; anything it names must exist in the
  // base palette, or it is overriding a token that was never there.
  const overriddenButAbsent = [...light.keys()].filter((token) => !dark.has(token)).sort();
  assert.deepEqual(overriddenButAbsent, [], "the light palette may only override tokens :root defines");
});

/* ------------------------------------------------------------- contrast ---- */

function channel(value: number): number {
  const ratio = value / 255;
  return ratio <= 0.04045 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  const full = value.length === 3 ? value.split("").map((part) => part + part).join("") : value;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const [light, dark_] = a > b ? [a, b] : [b, a];
  return (light + 0.05) / (dark_ + 0.05);
}

test("the light palette meets WCAG AA for body text on every surface", () => {
  const text = light.get("--text")!;
  const surfaces = ["--bg", "--card", "--elevated", "--panel", "--panel-2", "--deep", "--input", "--row"];
  const failures: string[] = [];
  for (const surface of surfaces) {
    const ratio = contrast(text, light.get(surface)!);
    // 4.5:1 is the AA threshold for normal-size body text.
    if (ratio < 4.5) failures.push(`${text} on ${light.get(surface)!} = ${ratio.toFixed(2)}:1`);
  }
  assert.deepEqual(failures, [], "light-theme body text must reach 4.5:1 on every surface");
});

test("the light palette keeps its secondary text readable", () => {
  const muted = light.get("--muted")!;
  const ratio = contrast(muted, light.get("--card")!);
  // 4.5:1 for the 12–14px labels that use --muted.
  assert.ok(ratio >= 4.5, `--muted on --card = ${ratio.toFixed(2)}:1, which is below 4.5:1`);
});

test("the dark palette meets WCAG AA for body text on every surface", () => {
  const text = dark.get("--text")!;
  const surfaces = ["--bg", "--card", "--elevated", "--panel", "--panel-2", "--deep", "--input", "--row"];
  const failures: string[] = [];
  for (const surface of surfaces) {
    const ratio = contrast(text, dark.get(surface)!);
    if (ratio < 4.5) failures.push(`${text} on ${dark.get(surface)!} = ${ratio.toFixed(2)}:1`);
  }
  assert.deepEqual(failures, [], "dark-theme body text must reach 4.5:1 on every surface");
});

test("the focus ring is visible against the page background in both palettes", () => {
  for (const [name, tokens] of [["dark", dark], ["light", light]] as const) {
    const ratio = contrast(tokens.get("--focus-ring")!, tokens.get("--bg")!);
    assert.ok(ratio >= 3, `${name} focus ring on the page background = ${ratio.toFixed(2)}:1`);
  }
});

/* ----------------------------------------------------------- type scale ---- */

test("the documented type scale is defined as tokens", () => {
  const expected: Record<string, [string, string, string]> = {
    "--h1-size": ["32px", "40px", "700"],
    "--h2-size": ["24px", "32px", "600"],
    "--h3-size": ["20px", "28px", "600"],
    "--h4-size": ["16px", "24px", "600"],
    "--body-size": ["14px", "22px", "400"],
    "--small-size": ["12px", "18px", "400"],
    "--code-size": ["13px", "20px", "400"],
  };
  for (const [token, [size, line, weight]] of Object.entries(expected)) {
    assert.equal(dark.get(token), size, `${token} is the documented size`);
    assert.equal(dark.get(`${token.slice(0, -5)}-line`), line, `${token}'s line height is the documented one`);
    assert.equal(dark.get(`${token.slice(0, -5)}-weight`), weight, `${token}'s weight is the documented one`);
  }
});

test("the heading rules use the scale tokens rather than their own sizes", () => {
  for (const level of ["h1", "h2", "h3", "h4"]) {
    const rule = new RegExp(`\\n${level}\\s*\\{([^}]*)\\}`).exec(rules);
    assert.ok(rule, `the ${level} rule exists`);
    assert.match(rule[1], /var\(--h\d-size\)/, `${level} must take its size from the scale token`);
    assert.match(rule[1], /var\(--h\d-weight\)/, `${level} must take its weight from the scale token`);
  }
});
