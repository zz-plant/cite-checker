/**
 * Whether a cited page still says the sentence it was cited for.
 *
 * A source can answer 200 for years after the passage behind a claim was
 * edited out, so liveness alone misses the drift that matters most. A
 * citation that declares a `quote:` is checked for that passage: the page is
 * read as text, and the quote must appear in it. Not finding it on a page
 * that was read is a FAIL with its own reason. A page that could not be read
 * as text (a PDF, a body cut off at the size limit, a page whose text arrives
 * by script) is UNKNOWN, never PASS.
 *
 * Matching ignores the differences that copying a quote introduces: curly
 * and straight quote marks, dash variants, an ellipsis character against
 * three dots, runs of whitespace, and letter case.
 *
 * A found quote shows the page still carries the passage. Whether the passage
 * supports the claim is a reading task — see skills/evidence-custody/SKILL.md.
 */
import type { Verdict } from "./check.ts";

/** Pages longer than this are read up to it; the rest is ignored. */
export const MAX_PAGE_BYTES = 5_000_000;
/** Below this many characters of text, a missing quote proves little: script-rendered pages read this way. */
export const MIN_PAGE_CHARS = 150;
/** Folded quotes shorter than this must match the page exactly; a short folded match proves little. */
export const MIN_FOLDED_QUOTE = 15;

/** Elements that never hold readable text. */
const SKIP = "script,style,noscript,template,svg,iframe,object";
/** Elements that sit on their own line, so their words don't run into their neighbours'. */
const BLOCK =
  "p,div,li,dt,dd,h1,h2,h3,h4,h5,h6,br,tr,td,th,blockquote,figcaption,section,article,main,pre," +
  "hr,nav,header,footer,aside,form,dialog";

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  zwj: "",
  zwnj: "",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  laquo: "«",
  raquo: "»",
  lsaquo: "‹",
  rsaquo: "›",
  prime: "′",
  Prime: "″",
  ndash: "–",
  mdash: "—",
  minus: "−",
  hellip: "…",
  middot: "·",
  bull: "•",
  dagger: "†",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  times: "×",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  sup2: "²",
  sup3: "³",
  pound: "£",
  euro: "€",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  iexcl: "¡",
  iquest: "¿",
  szlig: "ß",
  aelig: "æ",
  AElig: "Æ",
  oslash: "ø",
  Oslash: "Ø",
  aring: "å",
  Aring: "Å",
  eth: "ð",
  thorn: "þ",
};
/** Windows-1252 code points that pages write as &#146; and friends. */
const CP1252: Record<number, string> = {
  130: "‚",
  132: "„",
  133: "…",
  145: "‘",
  146: "’",
  147: "“",
  148: "”",
  150: "–",
  151: "—",
};
/** Accented letters: &eacute; &Uuml; &ntilde; and the rest of Latin-1. */
const MARKS: Record<string, string> = {
  acute: "́",
  grave: "̀",
  circ: "̂",
  tilde: "̃",
  uml: "̈",
  cedil: "̧",
  caron: "̌",
};

/**
 * Decodes HTML character references. HTMLRewriter hands text over exactly as
 * written in the source, so "Barron&#8217;s" would otherwise reach the quote
 * check verbatim.
 */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, name: string) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X"
          ? parseInt(name.slice(2), 16)
          : parseInt(name.slice(1), 10);
      const cp1252 = CP1252[code];
      if (cp1252) return cp1252;
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : match;
    }
    const named = NAMED[name];
    if (named !== undefined) return named;
    const accented = /^([a-z])(acute|grave|circ|tilde|uml|cedil|caron)$/i.exec(name);
    if (accented) return (accented[1]! + MARKS[accented[2]!]!).normalize("NFC");
    return match;
  });
}

/**
 * The readable text of an HTML page, with scripts, styles and embedded
 * objects removed and whitespace collapsed. Menus, headers and footers are
 * kept: a quote can sit in a page's header as easily as in its article.
 */
export async function pageText(html: Response): Promise<string> {
  // Pass 1 drops non-content elements and marks block boundaries. Removing an
  // element in the same pass that collects text does not work: HTMLRewriter
  // still hands the removed element's text to the body's text handler.
  const cleaned = new HTMLRewriter()
    .on(SKIP, {
      element(e) {
        e.remove();
      },
    })
    .on(BLOCK, {
      element(e) {
        e.before(" ");
        e.after(" ");
      },
    })
    .transform(html);
  let all = "";
  let body = "";
  await new HTMLRewriter()
    // Pages without a <body> tag have no body element to select.
    .onDocument({
      text(t) {
        all += t.text;
      },
    })
    .on("body", {
      text(t) {
        body += t.text;
      },
    })
    .transform(cleaned)
    .arrayBuffer();
  return decodeEntities(body || all)
    .replace(/\s+/g, " ")
    .trim();
}

/** Ends a stream after `limit` bytes and cancels the rest of the download, instead of failing on long pages. */
function firstBytes(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onLimit: () => void
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let seen = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      const room = limit - seen;
      seen += value.length;
      controller.enqueue(value.length > room ? value.slice(0, room) : value);
      if (seen >= limit) {
        onLimit();
        controller.close();
        await reader.cancel();
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** The charset a page declares in its Content-Type header or, failing that, a meta tag near the top. */
function charsetOf(type: string, bytes: Uint8Array): string {
  const declared = /charset=["']?([\w-]+)/i.exec(type)?.[1];
  if (declared) return declared;
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  return /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? "utf-8";
}

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export interface PageText {
  text: string;
  /** The body was longer than the size limit and was read only up to it. */
  truncated: boolean;
}

/**
 * The text of an answered response, or why it could not be read as text.
 * HTML and plain text are read, up to `maxBytes`; anything else (a PDF, an
 * image, a response with no Content-Type) is not.
 */
export async function readText(
  res: Response,
  maxBytes = MAX_PAGE_BYTES
): Promise<PageText | { problem: string }> {
  const type = res.headers.get("content-type") ?? "";
  const html = /text\/html|application\/xhtml\+xml/i.test(type);
  if (!html && !/text\/plain/i.test(type)) {
    await res.body?.cancel();
    return {
      problem: `page is ${type.split(";")[0]?.trim() || "of no declared type"}, not HTML or plain text`,
    };
  }
  if (!res.body) return { problem: "page has no body" };
  let truncated = false;
  try {
    // Buffered (at most maxBytes) rather than streamed into HTMLRewriter,
    // which in Bun cannot read a JavaScript stream.
    const bytes = new Uint8Array(
      await new Response(firstBytes(res.body, maxBytes, () => (truncated = true))).arrayBuffer()
    );
    const source = decode(bytes, charsetOf(type, bytes));
    const text = html
      ? await pageText(new Response(source, { headers: { "content-type": "text/html" } }))
      : source.replace(/\s+/g, " ").trim();
    return { text, truncated };
  } catch (error) {
    return {
      problem: `could not read the page body: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Typographic variants a writer or a model swaps when copying a quote. */
const FOLD: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "‚": "'",
  "‛": "'",
  "′": "'",
  "`": "'",
  "´": "'",
  "“": '"',
  "”": '"',
  "„": '"',
  "‟": '"',
  "″": '"',
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
  "―": "-",
  "−": "-",
  "…": "...",
};

/**
 * Text with quote marks, dashes, ellipses, spacing and case folded, plus the
 * index in the original text of every folded character.
 */
function folded(text: string): { text: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let c = FOLD[text[i]!] ?? text[i]!;
    if (/\s/.test(c)) {
      if (!out || out.endsWith(" ")) continue;
      c = " ";
    } else if (c.toLowerCase().length === c.length) c = c.toLowerCase();
    for (const part of c) {
      out += part;
      at.push(i);
    }
  }
  return { text: out, at };
}

/**
 * The passage of `text` that `quote` copies, in the page's own wording, or
 * null. Differences in quote marks, dashes, ellipses, spacing and letter case
 * are ignored for quotes of MIN_FOLDED_QUOTE characters or more.
 */
export function findQuote(text: string, quote: string): string | null {
  if (text.includes(quote)) return quote;
  const page = folded(text);
  const wanted = folded(quote).text.trim();
  if (wanted.length < MIN_FOLDED_QUOTE) return null;
  const start = page.text.indexOf(wanted);
  if (start < 0) return null;
  return text.slice(page.at[start], page.at[start + wanted.length - 1]! + 1);
}

/** What the quote check found. Absent from a result whose citation declares no quote. */
export type QuoteCheck = "found" | "not-found" | "unchecked";

export interface QuoteOutcome {
  verdict: Verdict;
  quoteCheck: QuoteCheck;
  detail: string;
}

const clip = (quote: string, max = 80) =>
  `“${quote.length > max ? `${quote.slice(0, max - 1).trimEnd()}…` : quote}”`;

/**
 * The verdict on a page's text for the quotes cited from it, or on the reason
 * it could not be read. PASS needs every quote found. A quote missing from a
 * page read in full, with enough text to search, is FAIL; missing from a page
 * cut off at the size limit or with almost no text, it is UNKNOWN.
 */
export function quoteOutcome(page: PageText | { problem: string }, quotes: string[]): QuoteOutcome {
  if ("problem" in page) {
    return {
      verdict: "UNKNOWN",
      quoteCheck: "unchecked",
      detail: `quote not checked: ${page.problem}`,
    };
  }
  const missing = quotes.filter((q) => findQuote(page.text, q) === null);
  if (!missing.length) {
    return {
      verdict: "PASS",
      quoteCheck: "found",
      detail: quotes.length === 1 ? "quote found" : `all ${quotes.length} quotes found`,
    };
  }
  const count = quotes.length === 1 ? "" : ` (${missing.length} of ${quotes.length})`;
  if (page.truncated) {
    return {
      verdict: "UNKNOWN",
      quoteCheck: "unchecked",
      detail: `quote not checked${count}: not in the part of the page read before the size limit: ${clip(missing[0]!)}`,
    };
  }
  if (page.text.length < MIN_PAGE_CHARS) {
    return {
      verdict: "UNKNOWN",
      quoteCheck: "unchecked",
      detail: `quote not checked: page has ${page.text.length} characters of text, as a script-rendered page does`,
    };
  }
  return {
    verdict: "FAIL",
    quoteCheck: "not-found",
    detail: `quote not found${count}: ${clip(missing[0]!)}`,
  };
}
