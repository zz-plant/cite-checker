import { describe, expect, test } from "bun:test";
import { decodeEntities, findQuote, pageText, quoteOutcome, readText } from "../src/quote.ts";

const html = (body: string, type = "text/html; charset=utf-8") =>
  new Response(`<!doctype html><html><head><title>T</title></head><body>${body}</body></html>`, {
    headers: { "content-type": type },
  });
const filler = "The video was shot over two days in a disused warehouse. ".repeat(12);

describe("page text", () => {
  test("leaves out scripts, styles and embedded objects, and keeps menus and footers", async () => {
    const text = await pageText(
      html(
        `<nav>Home</nav><script>window.ads = {"slot": 1};</script>` +
          `<style>.a{color:red}</style><noscript><iframe src="https://x.example"></iframe></noscript>` +
          `<p>Director Steve Barron shot it in 1985.</p><footer>© 2026</footer>`
      )
    );
    expect(text).toBe("Home Director Steve Barron shot it in 1985. © 2026");
  });

  test("decodes entities and keeps inline markup inside words", async () => {
    const text = await pageText(
      html(
        `<p>Barron<em>&#8217;s</em> video &amp; the &ldquo;sketch&rdquo; look&nbsp;took 16&#x2009;weeks.</p><p>Second paragraph.</p>`
      )
    );
    expect(text).toBe("Barron’s video & the “sketch” look took 16 weeks. Second paragraph.");
  });

  test("entity decoding covers numeric, named, accented and Windows-1252 forms", () => {
    expect(decodeEntities("Beyonc&eacute; &Uuml;ber &#146;90s &hellip; &unknown; &#0;")).toBe(
      "Beyoncé Über ’90s … &unknown; &#0;"
    );
  });
});

describe("reading a response as text", () => {
  test("a page over the size limit is read up to the limit and marked truncated", async () => {
    const page = await readText(
      html(`<p>${filler}</p>` + `<div>${"x".repeat(1000)}</div>`.repeat(50)),
      2_000
    );
    expect("text" in page && page.text.startsWith(filler.trim())).toBe(true);
    expect("truncated" in page && page.truncated).toBe(true);
  });

  test("a page under the limit is not marked truncated", async () => {
    const page = await readText(html(`<p>${filler}</p>`));
    expect(page).toEqual({ text: filler.trim(), truncated: false });
  });

  test("decodes a page in the charset it declares", async () => {
    // "It’s" in Windows-1252: the apostrophe is the single byte 0x92.
    const bytes = new Uint8Array([...new TextEncoder().encode("<p>It"), 0x92, 0x73, 0x2e]);
    const page = await readText(
      new Response(bytes, { headers: { "content-type": "text/html; charset=windows-1252" } })
    );
    expect(page).toEqual({ text: "It’s.", truncated: false });
  });

  test("plain text is read; a PDF or an undeclared type is not", async () => {
    const plain = await readText(
      new Response("A  plain\ntext page.", { headers: { "content-type": "text/plain" } })
    );
    expect(plain).toEqual({ text: "A plain text page.", truncated: false });
    const pdf = await readText(
      new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } })
    );
    expect(pdf).toEqual({ problem: "page is application/pdf, not HTML or plain text" });
    const bare = await readText(new Response(new Uint8Array([1, 2, 3])));
    expect("problem" in bare && bare.problem).toContain("of no declared type");
  });
});

describe("finding a quote", () => {
  test("matches despite typographic and spacing differences, and keeps the page's wording", () => {
    const page = "Director Steve Barron’s video — shot in “two days” — used pencil sketches…";
    expect(findQuote(page, 'Steve Barron\'s video - shot in "two days"')).toBe(
      "Steve Barron’s video — shot in “two days”"
    );
    expect(findQuote(page, "used  pencil   sketches...")).toBe("used pencil sketches…");
    expect(findQuote(page, "Director steve barron’s video")).toBe("Director Steve Barron’s video");
    expect(findQuote(page, "Steve Barron’s film was shot")).toBeNull();
    expect(findQuote(page, "’s  video")).toBeNull();
  });
});

describe("the quote verdict", () => {
  const quote = "The video was shot over two days in a warehouse.";
  const read = (text: string, truncated = false) => ({ text: `${filler}${text}`, truncated });

  test("a page that could not be read is UNKNOWN, never PASS", () => {
    expect(quoteOutcome({ problem: "page is application/pdf" }, [quote])).toEqual({
      verdict: "UNKNOWN",
      quoteCheck: "unchecked",
      detail: "quote not checked: page is application/pdf",
    });
  });

  test("PASS needs every quote found", () => {
    expect(quoteOutcome(read(`Intro. ${quote} More.`), [quote])).toEqual({
      verdict: "PASS",
      quoteCheck: "found",
      detail: "quote found",
    });
    expect(
      quoteOutcome(read(`Intro. ${quote}`), [quote, "A quote that was removed later."])
    ).toEqual({
      verdict: "FAIL",
      quoteCheck: "not-found",
      detail: "quote not found (1 of 2): “A quote that was removed later.”",
    });
  });

  test("a missing quote on a page cut off at the size limit is UNKNOWN", () => {
    const r = quoteOutcome(read("Intro.", true), [quote]);
    expect(r.verdict).toBe("UNKNOWN");
    expect(r.detail).toContain("size limit");
  });

  test("a missing quote on a page with almost no text is UNKNOWN", () => {
    const r = quoteOutcome({ text: "Loading…", truncated: false }, [quote]);
    expect(r.verdict).toBe("UNKNOWN");
    expect(r.detail).toContain("script-rendered");
  });

  test("a long missing quote is shortened in the detail", () => {
    const r = quoteOutcome(read(""), ["word ".repeat(40)]);
    expect(r.detail.length).toBeLessThan(110);
    expect(r.detail).toEndWith("…”");
  });
});
