import { describe, expect, test } from "bun:test";
import { evidenceRegions, sourcesIn, urlsIn } from "../src/extract.ts";

const hrefsIn = (file: string, text: string) =>
  evidenceRegions(file, text).flatMap((region) => urlsIn(region));

describe("evidence region extraction", () => {
  // The type permits either property order, so a record written href-first
  // must not put its citation outside the region.
  test("finds the citation when the URL precedes the claim", () => {
    const text = `
export const ledger = [
  {
    href: "https://example.org/before",
    claim: "Stated with href written first.",
    source: "Example",
  },
  {
    claim: "Stated with claim written first.",
    href: "https://example.org/after",
    source: "Example",
  },
];`;
    expect(hrefsIn("src/data/content/x.ts", text).sort()).toEqual([
      "https://example.org/after",
      "https://example.org/before",
    ]);
  });

  test("finds the citation however long the record is", () => {
    const text = `
export const ledger = [
  {
    claim: "${"padding ".repeat(140)}",
    href: "https://example.org/far",
  },
];`;
    expect(text.indexOf("href:") - text.indexOf("claim:")).toBeGreaterThan(800);
    expect(hrefsIn("src/data/content/x.ts", text)).toEqual(["https://example.org/far"]);
  });

  // A nav item and an artifacts entry share the label:+href: shape, so only
  // a real claim: key admits a record.
  test("ignores URLs in records that back no claim", () => {
    const text = `
export const nav = [
  { label: "Home", href: "https://example.org/nav" },
];
export const ledger = [
  { claim: "Real.", href: "https://example.org/cited" },
];`;
    expect(hrefsIn("src/data/navigation.ts", text)).toEqual(["https://example.org/cited"]);
  });

  test("ignores the claim key inside a comment or a string", () => {
    const text = `
// This record does not claim: anything.
const note = "nor does claim: inside a string";
export const nav = [{ label: "Home", href: "https://example.org/nav" }];`;
    expect(hrefsIn("src/data/navigation.ts", text)).toEqual([]);
  });

  test("scopes markdown frontmatter to evidence blocks", () => {
    const text = `---
title: "A case study"
artifacts:
  - label: "Spec page"
    href: "https://example.org/artifact"
evidenceSources:
  - claim: "Something checkable."
    href: "https://example.org/evidence"
related:
  - label: "Unrelated"
    href: "https://example.org/nav"
---

Body text with href: "https://example.org/body" that is not frontmatter.`;
    expect(hrefsIn("src/content/work/x.md", text).sort()).toEqual([
      "https://example.org/artifact",
      "https://example.org/evidence",
    ]);
  });

  test("the claim key, URL key and frontmatter blocks are configurable", () => {
    const ts = `export const x = [{ assertion: "A", url: 'https://example.org/one' }];`;
    expect(
      evidenceRegions("x.ts", ts, { claimKey: "assertion" }).flatMap((r) => urlsIn(r, "url"))
    ).toEqual(["https://example.org/one"]);

    const md = `---
citations:
  - href: "https://example.org/two"
---`;
    expect(hrefsIn("x.md", md)).toEqual([]);
    expect(
      evidenceRegions("x.md", md, { frontmatterBlocks: ["citations"] }).flatMap((r) => urlsIn(r))
    ).toEqual(["https://example.org/two"]);
  });

  test("deduplicates a URL cited twice in one file", () => {
    const text = `
export const ledger = [
  { claim: "One.", href: "https://example.org/same" },
  { claim: "Two.", href: "https://example.org/same" },
];`;
    expect(sourcesIn("x.ts", text)).toEqual([{ file: "x.ts", url: "https://example.org/same" }]);
  });
});

describe("quotes", () => {
  test("a frontmatter entry's quote belongs to its own href, in any YAML scalar form", () => {
    const text = `---
evidenceSources:
  - claim: "Double-quoted."
    href: "https://example.org/double"
    quote: "It said \\"two days\\" and meant it."   # a comment
  - claim: "Single-quoted."
    quote: 'The band''s first video.'
    href: "https://example.org/single"
  - href: "https://example.org/plain"
    quote: A plain scalar # with a comment
      that wraps.
  - claim: "Folded."
    href: "https://example.org/folded"
    quote: >-
      A folded block
      over two lines.
    archived:
      href: "https://web.archive.org/web/20250101000000/https://example.org/folded"
      captured: "2025-01-01"
  - claim: "No quote."
    href: "https://example.org/none"
---`;
    expect(sourcesIn("x.md", text)).toEqual([
      {
        file: "x.md",
        url: "https://example.org/double",
        quotes: ['It said "two days" and meant it.'],
      },
      { file: "x.md", url: "https://example.org/single", quotes: ["The band's first video."] },
      { file: "x.md", url: "https://example.org/plain", quotes: ["A plain scalar that wraps."] },
      {
        file: "x.md",
        url: "https://example.org/folded",
        quotes: ["A folded block over two lines."],
      },
      {
        file: "x.md",
        url: "https://web.archive.org/web/20250101000000/https://example.org/folded",
      },
      { file: "x.md", url: "https://example.org/none" },
    ]);
    expect("quotes" in sourcesIn("x.md", text)[5]!).toBe(false);
  });

  test("a record's quote belongs to its own href, not a nested one", () => {
    const text = `
export const ledger = [
  {
    claim: "Stated.",
    quote: 'It\\u2019s the band\\'s first video.',
    href: "https://example.org/story",
    archived: { href: "https://web.archive.org/web/2025/https://example.org/story" },
  },
  {
    claim: "Nested quote only.",
    href: "https://example.org/outer",
    detail: { quote: "Not this record's.", href: "https://example.org/inner" },
  },
  { claim: "Template.", href: "https://example.org/tpl", quote: \`A fixed template.\` },
  { claim: "Substituted.", href: "https://example.org/sub", quote: \`A \${x} template.\` },
];`;
    const refs = sourcesIn("x.ts", text);
    const quotesOf = (url: string) => refs.find((r) => r.url === url)?.quotes;
    expect(quotesOf("https://example.org/story")).toEqual(["It’s the band's first video."]);
    expect(quotesOf("https://web.archive.org/web/2025/https://example.org/story")).toBeUndefined();
    expect(quotesOf("https://example.org/outer")).toBeUndefined();
    expect(quotesOf("https://example.org/tpl")).toEqual(["A fixed template."]);
    expect(quotesOf("https://example.org/sub")).toBeUndefined();
  });

  test("a URL cited twice in one file carries both quotes", () => {
    const text = `
export const ledger = [
  { claim: "One.", href: "https://example.org/same", quote: "The first passage cited." },
  { claim: "Two.", href: "https://example.org/same", quote: "The second passage cited." },
  { claim: "Three.", href: "https://example.org/same", quote: "The first passage cited." },
];`;
    expect(sourcesIn("x.ts", text)).toEqual([
      {
        file: "x.ts",
        url: "https://example.org/same",
        quotes: ["The first passage cited.", "The second passage cited."],
      },
    ]);
  });

  test("the quote key is configurable", () => {
    const text = `export const x = [{ claim: "A", href: "https://example.org/one", evidence: "Said so." }];`;
    expect(sourcesIn("x.ts", text)[0]!.quotes).toBeUndefined();
    expect(sourcesIn("x.ts", text, { quoteKey: "evidence" })[0]!.quotes).toEqual(["Said so."]);
  });
});
