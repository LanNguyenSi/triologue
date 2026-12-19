/**
 * Minimal HTML sanitizer for i18n strings.
 * Allows only safe inline tags (a, b, strong, em, i, code, br, span).
 * Strips everything else including script, img, svg, event handlers.
 *
 * Input is parsed in an inert document (DOMParser), never through the
 * innerHTML of a live-document element, so nothing loaded or run from the
 * input (e.g. an <img onerror>) can execute before the filter removes it.
 *
 * An <a href> is kept only when the URL's scheme is http, https or mailto,
 * as decided by the URL parser with a fixed https base (so relative links
 * resolve to the allowlist and keep their value written back verbatim), or
 * removed otherwise, including when the value cannot be parsed as a URL.
 */

// Fixed base so relative links (no scheme of their own) resolve into the
// allowlist without depending on the page origin. The host is never used.
const HREF_BASE = "https://sanitize.invalid/";
const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function isSafeHref(value: string): boolean {
  // The URL parser is what normalises the value: it strips leading control
  // characters and spaces, removes tabs and newlines inside the scheme and
  // lower-cases it, so `JaVaScRiPt:`, ` java\tscript:` and friends all
  // resolve to `javascript:` here. Attribute values reach us already
  // entity-decoded (`&colon;` is `:`), so an encoded colon is handled too.
  let url: URL;
  try {
    url = new URL(value, HREF_BASE);
  } catch {
    return false;
  }
  return ALLOWED_PROTOCOLS.has(url.protocol);
}

export function sanitizeHtml(html: string): string {
  // The "<body>" prefix keeps leading whitespace, comments and a leading
  // script, style or title in the body (an unprefixed parse moves them to
  // head or drops them), where the walk below filters them as any other node.
  const doc = new DOMParser().parseFromString("<body>" + html, "text/html");

  const ALLOWED_TAGS = new Set([
    "A", "B", "STRONG", "EM", "I", "CODE", "BR", "SPAN", "P", "UL", "OL", "LI",
  ]);
  const ALLOWED_ATTRS: Record<string, Set<string>> = {
    A: new Set(["href", "target", "rel"]),
    SPAN: new Set(["class"]),
  };

  function walk(node: Node): void {
    const children = Array.from(node.childNodes);
    for (const child of children) {
      if (child.nodeType === doc.ELEMENT_NODE) {
        const el = child as Element;
        if (!ALLOWED_TAGS.has(el.tagName)) {
          // Replace disallowed element with its text content
          const text = doc.createTextNode(el.textContent ?? "");
          node.replaceChild(text, el);
          continue;
        }
        // Strip disallowed attributes
        const allowed = ALLOWED_ATTRS[el.tagName] ?? new Set();
        for (const attr of Array.from(el.attributes)) {
          const unsafeHref = attr.name === "href" && !isSafeHref(attr.value);
          if (!allowed.has(attr.name) || unsafeHref) {
            el.removeAttribute(attr.name);
          }
        }
        // Force safe link attributes
        if (el.tagName === "A") {
          el.setAttribute("rel", "noopener noreferrer");
        }
        walk(el);
      }
    }
  }

  walk(doc.body);
  return doc.body.innerHTML;
}

/** Shorthand for React's dangerouslySetInnerHTML with sanitization */
export function safeHtml(html: string): { __html: string } {
  return { __html: sanitizeHtml(html) };
}
