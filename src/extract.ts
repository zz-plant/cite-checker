/**
 * Finds the URLs that back claims, and only those.
 *
 * A bare `href:` match is too broad: navigation items, profile links and
 * reading lists all use the same key, and none of them backs a claim.
 * Reporting one of those as a broken citation — and exiting non-zero for it —
 * would make the check mean something other than what it says. Adjacent keys
 * cannot separate them either, because `label:` + `href:` is the exact shape
 * of both a nav item and an artifact entry. So the scope is the block the URL
 * sits in:
 *
 *   - Markdown frontmatter: the named evidence blocks (`evidenceSources:` and
 *     `artifacts:` by default), each running until the next top-level key.
 *   - TypeScript / JavaScript: the brace-balanced record that carries a real
 *     claim key (`claim:` by default). Comments and string bodies are masked
 *     first, so the word "claim" in a sentence cannot admit a record, and
 *     property order and record length do not matter.
 *
 * A citation may also declare the passage it was cited for (`quote:` by
 * default). The quote belongs to the entry's own URL: a list item's
 * top-level `href:` in frontmatter, the record's own `href:` in code. A URL
 * nested deeper, such as an `archived:` capture, is checked for liveness
 * only.
 */
import { readFile } from "node:fs/promises";
import { glob } from "tinyglobby";

export interface ExtractOptions {
  /** Frontmatter blocks whose entries are citations. Default: evidenceSources, artifacts. */
  frontmatterBlocks?: string[];
  /** The key whose presence marks a TS/JS record as a claim. Default: `claim`. */
  claimKey?: string;
  /** The key that carries the URL. Default: `href`. */
  urlKey?: string;
  /** The key that carries the passage the page must contain. Default: `quote`. */
  quoteKey?: string;
}

export interface SourceRef {
  /** Repo-relative path of the file that cites the URL. */
  file: string;
  url: string;
  /** Passages the page must contain, one per entry that declares one. Absent when none does. */
  quotes?: string[];
}

const DEFAULTS: Required<ExtractOptions> = {
  frontmatterBlocks: ["evidenceSources", "artifacts"],
  claimKey: "claim",
  urlKey: "href",
  quoteKey: "quote",
};

type Span = { start: number; end: number };

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isMarkdown = (file: string) => /\.(md|mdx|markdown)$/.test(file);

/**
 * `text` with every comment and string body blanked to spaces, same length so
 * offsets still line up with the original. The data files this reads are
 * prose-heavy: an apostrophe inside a claim, a brace inside a note, a
 * commented-out record, or the literal word "claim" in a sentence would each
 * throw off a scan of the raw text.
 */
export function maskCode(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let j = from; j < to && j < out.length; j += 1) {
      if (out[j] !== "\n") out[j] = " ";
    }
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      const stop = nl === -1 ? text.length : nl;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const stop = close === -1 ? text.length : close + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const from = i;
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === c) {
          i += 1;
          break;
        }
        i += 1;
      }
      blank(from, i);
      continue;
    }
    i += 1;
  }
  return out.join("");
}

/** Every brace-balanced `{...}` in masked code, as offsets into the original. */
export function objectSpans(mask: string): Span[] {
  const spans: Span[] = [];
  const open: number[] = [];
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i] === "{") open.push(i);
    else if (mask[i] === "}") {
      const from = open.pop();
      if (from !== undefined) spans.push({ start: from, end: i + 1 });
    }
  }
  return spans;
}

/**
 * The regions of a file that may carry citations: evidence blocks of a
 * Markdown file's frontmatter, or the claim-carrying records of a TS/JS file.
 */
export function evidenceRegions(
  file: string,
  text: string,
  options: ExtractOptions = {}
): string[] {
  const opts = { ...DEFAULTS, ...options };

  if (isMarkdown(file)) {
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) return [];
    const lines = fm[1]!.split(/\r?\n/);
    const regions: string[] = [];
    let current: string[] | null = null;
    for (const line of lines) {
      const topLevel = /^([a-zA-Z][\w]*):/.exec(line);
      if (topLevel) {
        if (current) regions.push(current.join("\n"));
        current = opts.frontmatterBlocks.includes(topLevel[1]!) ? [line] : null;
      } else if (current) {
        current.push(line);
      }
    }
    if (current) regions.push(current.join("\n"));
    return regions;
  }

  const mask = maskCode(text);
  const spans = objectSpans(mask);
  const regions: string[] = [];
  const claimPattern = new RegExp(`\\b${escapeRegExp(opts.claimKey)}\\s*:`, "g");
  for (const m of mask.matchAll(claimPattern)) {
    const at = m.index!;
    // Innermost enclosing object: among the spans covering this key, the one
    // that opens last.
    let record: Span | null = null;
    for (const span of spans) {
      if (span.start <= at && at < span.end && (!record || span.start > record.start)) {
        record = span;
      }
    }
    if (record) regions.push(text.slice(record.start, record.end));
  }
  return regions;
}

/** Every URL a region cites. */
export function urlsIn(region: string, urlKey = DEFAULTS.urlKey): string[] {
  const pattern = new RegExp(`\\b${escapeRegExp(urlKey)}:\\s*["'](https?:\\/\\/[^"']+)["']`, "g");
  return [...region.matchAll(pattern)].map((m) => m[1]!);
}

const ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};

/**
 * The value of the string literal that opens at `at`, or null if none opens
 * there or it does not close. With `yaml`, a single-quoted string is read the
 * YAML way: `''` for an apostrophe and no backslash escapes.
 */
export function stringAt(text: string, at: number, yaml = false): string | null {
  const q = text[at];
  if (q !== '"' && q !== "'" && (yaml || q !== "`")) return null;
  let out = "";
  for (let i = at + 1; i < text.length; i += 1) {
    const c = text[i]!;
    if (yaml && q === "'") {
      if (c !== "'") out += c;
      else if (text[i + 1] === "'") {
        out += "'";
        i += 1;
      } else return out;
      continue;
    }
    if (c === q) return out;
    // A template literal with a substitution has no fixed value.
    if (q === "`" && c === "$" && text[i + 1] === "{") return null;
    if (c !== "\\") {
      out += c;
      continue;
    }
    i += 1;
    const n = text[i];
    if (n === undefined) return null;
    if (n === "\n") continue;
    const simple = ESCAPES[n];
    if (simple !== undefined) {
      out += simple;
      continue;
    }
    const hex =
      n === "u" && text[i + 1] === "{"
        ? /^\{([0-9a-f]{1,6})\}/i.exec(text.slice(i + 1))
        : n === "x" || n === "u" || n === "U"
          ? new RegExp(`^([0-9a-f]{${n === "x" ? 2 : n === "u" ? 4 : 8}})`, "i").exec(
              text.slice(i + 1)
            )
          : null;
    const code = hex ? parseInt(hex[1]!, 16) : NaN;
    if (hex && code <= 0x10ffff) {
      out += String.fromCodePoint(code);
      i += hex[0].length;
    } else out += n;
  }
  return null;
}

/**
 * A YAML scalar from the rest of its key's line and the more-indented lines
 * after it: quoted, plain, or a `|` / `>` block. Line breaks become spaces;
 * the quote check ignores spacing anyway.
 */
function yamlScalar(first: string, more: string[]): string | null {
  const head = first.trim();
  const lines = [head, ...more.map((line) => line.trim())];
  let value: string | null;
  if (/^[|>][-+0-9]*\s*(#.*)?$/.test(head)) value = lines.slice(1).join(" ");
  else if (head.startsWith('"') || head.startsWith("'")) value = stringAt(lines.join(" "), 0, true);
  else {
    value = lines.map((line) => line.replace(/(^|\s)#.*$/, "")).join(" ");
    if (/^(~|null)$/i.test(value.trim())) value = null;
  }
  value = value?.replace(/\s+/g, " ").trim() ?? null;
  return value || null;
}

const indentOf = (line: string) => /^\s*/.exec(line)![0].length;

/**
 * [url, quote] for each list item of a frontmatter block that declares both
 * as its own keys. Keys of nested maps (an `archived:` capture's `href:`) sit
 * deeper than the item's own keys and are left out.
 */
function markdownQuotes(region: string, opts: Required<ExtractOptions>): [string, string][] {
  const urlPattern = new RegExp(`^${escapeRegExp(opts.urlKey)}:\\s*["'](https?:\\/\\/[^"']+)["']`);
  const quotePrefix = `${opts.quoteKey}:`;
  const lines = region.split("\n").slice(1);
  const itemIndent = lines
    .map((line) => /^(\s*)-\s/.exec(line)?.[1]!.length)
    .find((n) => n !== undefined);
  if (itemIndent === undefined) return [];

  const items: string[][] = [];
  for (const line of lines) {
    const dash = /^(\s*)-\s/.exec(line);
    if (dash && dash[1]!.length === itemIndent) items.push([line]);
    else items.at(-1)?.push(line);
  }

  const pairs: [string, string][] = [];
  for (const [first, ...rest] of items) {
    const keyIndent = /^\s*-\s+/.exec(first!)![0].length;
    // The dash blanked, so the first key lines up with the others.
    const item = [" ".repeat(keyIndent) + first!.slice(keyIndent), ...rest];
    const urls: string[] = [];
    let quote: string | null = null;
    for (const [i, line] of item.entries()) {
      if (indentOf(line) !== keyIndent) continue;
      const own = line.slice(keyIndent);
      const url = urlPattern.exec(own)?.[1];
      if (url) urls.push(url);
      if (quote !== null || !own.startsWith(quotePrefix)) continue;
      const more: string[] = [];
      for (const next of item.slice(i + 1)) {
        if (next.trim() && indentOf(next) <= keyIndent) break;
        more.push(next);
      }
      quote = yamlScalar(own.slice(quotePrefix.length), more);
    }
    if (quote !== null) for (const url of urls) pairs.push([url, quote]);
  }
  return pairs;
}

/**
 * [url, quote] for a TS/JS record that declares both as its own properties.
 * Properties of nested objects (an `archived` capture's `href`) are left out.
 */
function recordQuotes(record: string, opts: Required<ExtractOptions>): [string, string][] {
  const mask = maskCode(record);
  // depth[i]: braces open before offset i. The record's own keys are at 1.
  const depth: number[] = [];
  let open = 0;
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i] === "}") open -= 1;
    depth.push(open);
    if (mask[i] === "{") open += 1;
  }
  const own = (at: number, key: string) => depth[at] === 1 && mask.startsWith(key, at);

  const urlPattern = new RegExp(
    `\\b${escapeRegExp(opts.urlKey)}:\\s*["'](https?:\\/\\/[^"']+)["']`,
    "g"
  );
  const urls = [...record.matchAll(urlPattern)]
    .filter((m) => own(m.index!, opts.urlKey))
    .map((m) => m[1]!);

  let quote: string | null = null;
  for (const m of mask.matchAll(new RegExp(`\\b${escapeRegExp(opts.quoteKey)}\\s*:`, "g"))) {
    if (!own(m.index!, opts.quoteKey)) continue;
    let at = m.index! + m[0].length;
    while (/\s/.test(record[at] ?? "")) at += 1;
    quote = stringAt(record, at) || null;
    if (quote) break;
  }
  return quote === null ? [] : urls.map((url) => [url, quote!]);
}

/**
 * Cited sources in one file, deduplicated per file. A URL cited by several
 * entries carries every quote they declare.
 */
export function sourcesIn(file: string, text: string, options: ExtractOptions = {}): SourceRef[] {
  const opts: Required<ExtractOptions> = {
    frontmatterBlocks: options.frontmatterBlocks ?? DEFAULTS.frontmatterBlocks,
    claimKey: options.claimKey ?? DEFAULTS.claimKey,
    urlKey: options.urlKey ?? DEFAULTS.urlKey,
    quoteKey: options.quoteKey ?? DEFAULTS.quoteKey,
  };
  const refs = new Map<string, SourceRef>();
  for (const region of evidenceRegions(file, text, options)) {
    for (const url of urlsIn(region, opts.urlKey)) {
      if (!refs.has(url)) refs.set(url, { file, url });
    }
    const quoted = isMarkdown(file) ? markdownQuotes(region, opts) : recordQuotes(region, opts);
    for (const [url, quote] of quoted) {
      const ref = refs.get(url);
      if (ref && !ref.quotes?.includes(quote)) ref.quotes = [...(ref.quotes ?? []), quote];
    }
  }
  return [...refs.values()];
}

/** Cited sources across every file the globs match, in file order. */
export async function collectSources(
  patterns: string[],
  options: ExtractOptions & { cwd?: string } = {}
): Promise<SourceRef[]> {
  const cwd = options.cwd ?? process.cwd();
  const files = (await glob(patterns, { cwd, onlyFiles: true })).sort();
  const refs: SourceRef[] = [];
  for (const file of files) {
    const text = await readFile(`${cwd}/${file}`, "utf8");
    refs.push(...sourcesIn(file, text, options));
  }
  return refs;
}
