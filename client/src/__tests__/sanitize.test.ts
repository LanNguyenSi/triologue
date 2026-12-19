// @vitest-environment jsdom
/**
 * Unit tests for client/src/utils/sanitize.ts (XSS sanitizer).
 *
 * Guards tested:
 *   1. A <script> tag is removed from the output (no script element remains).
 *   2. An <a href> whose scheme is not http/https/mailto is stripped: the
 *      scheme is decided by the URL parser (fixed https base), so mixed
 *      case, leading whitespace or control characters, a tab or newline in
 *      the scheme, an entity-encoded colon, data:, vbscript: and an
 *      unparseable value are all removed, while http/https/mailto in any
 *      case and relative links keep their href exactly as written.
 *   3. A benign <b>bold</b> element is preserved intact.
 *   4. An event handler on a disallowed <img> (nested inside an allowed <b>)
 *      is removed along with the img element itself.
 *   5. An event handler directly on an otherwise-allowed tag (e.g. <span onclick>)
 *      is stripped while the tag and its text content are preserved.
 *
 * Mutation-test intent:
 *   - Removing the ALLOWED_TAGS guard would let <script> pass → test 1 fails.
 *   - Removing the isSafeHref scheme-allowlist check (or making it always
 *     true) would let the javascript:, data:, vbscript: and unparseable
 *     hrefs survive → the strip rows of the scheme table fail.
 *   - Writing the parsed URL back instead of the original attribute value
 *     would turn a relative link into an absolute one → the keep rows of
 *     the scheme table fail.
 *   - Removing the attribute-stripping loop would let onclick/onerror survive
 *     → tests 4 and 5 fail.
 *   - Removing ALLOWED_TAGS would also remove non-allowed tags without the
 *     text-content replacement, changing test 3 or 4 unexpectedly.
 */

import { describe, it, expect } from 'vitest';
import { sanitizeHtml } from '../utils/sanitize';

describe('sanitizeHtml — XSS guards', () => {
  // ── 1. <script> tag is stripped ──────────────────────────────────────────

  it('removes the <script> element so no inline script can execute', () => {
    const input = '<b>safe content</b><script>alert("xss")</script>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('<script');
    expect(out).not.toContain('</script>');
    // The surrounding safe content is preserved.
    expect(out).toContain('<b>safe content</b>');
  });

  it('removes a standalone <script> tag with no other content', () => {
    const out = sanitizeHtml('<script>document.cookie="stolen"</script>');
    expect(out).not.toContain('<script');
  });

  // ── 2. javascript: href is removed from <a> tags ─────────────────────────

  it('strips the javascript: href from an <a> tag while keeping the link text', () => {
    const input = '<a href="javascript:alert(document.cookie)">click me</a>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('javascript:');
    // The visible link text and the anchor element itself are preserved.
    expect(out).toContain('click me');
    expect(out).toContain('<a');
  });

  it('preserves a safe https:// href on an <a> tag', () => {
    const input = '<a href="https://example.com" target="_blank">link</a>';
    const out = sanitizeHtml(input);
    expect(out).toContain('href="https://example.com"');
    expect(out).toContain('link');
  });

  // ── 3. Benign allowed tag is preserved ───────────────────────────────────

  it('preserves <b>bold</b> unchanged', () => {
    const out = sanitizeHtml('<b>bold</b>');
    expect(out).toBe('<b>bold</b>');
  });

  it('preserves nested allowed tags', () => {
    const input = '<strong>hello <em>world</em></strong>';
    const out = sanitizeHtml(input);
    expect(out).toContain('<strong>');
    expect(out).toContain('<em>');
    expect(out).toContain('world');
  });

  // ── 4. Event handler on disallowed <img> inside an allowed tag ───────────

  it('removes a nested <img onerror=...> inside <b> — img is disallowed', () => {
    // img is not in ALLOWED_TAGS; it is replaced with its textContent (empty),
    // taking the onerror handler with it.
    const input = '<b>text<img src="x" onerror="alert(1)">after</b>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('<img');
    // Text flanking the img is preserved inside <b>.
    expect(out).toContain('<b>');
    expect(out).toContain('text');
  });

  it('removes an <img> with a src-based tracker when nested inside an allowed tag', () => {
    const input = '<p><img src="https://tracker.evil/pixel.gif" /></p>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('<img');
    expect(out).toContain('<p>');
  });

  // ── 5. Event handler on an otherwise-allowed tag is stripped ─────────────

  it('strips onclick from a <span> tag while preserving the tag and its content', () => {
    const input = '<span onclick="stealData()">visible text</span>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('onclick');
    // <span> itself and its text content must survive.
    expect(out).toContain('<span');
    expect(out).toContain('visible text');
  });

  it('strips multiple event handlers (onerror, onmouseover, onfocus) from allowed tags', () => {
    const input =
      '<code onerror="x()" onmouseover="y()" onfocus="z()">code snippet</code>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('onmouseover');
    expect(out).not.toContain('onfocus');
    expect(out).toContain('<code>');
    expect(out).toContain('code snippet');
  });

  it('strips an unknown/non-safe attribute from an allowed <b> tag', () => {
    // ALLOWED_ATTRS has no entry for B, so any attribute on B is stripped.
    const input = '<b data-secret="leak" style="color:red">text</b>';
    const out = sanitizeHtml(input);
    expect(out).not.toContain('data-secret');
    expect(out).not.toContain('style');
    expect(out).toContain('text');
  });
});

// ── 6. <a href> scheme allowlist (http/https/mailto or relative only) ──────
//
// The scheme is decided by the URL parser (fixed https base), so every
// browser normalisation of a hostile scheme resolves to it and is removed,
// while allowed schemes in any case and relative links keep their value
// exactly as written. Each row is one input combination driven through
// sanitizeHtml with HTML input (entities decode, then the filter runs).
describe('sanitizeHtml — href scheme allowlist', () => {
  // Attribute values are inserted into a double-quoted href attribute;
  // entities in the literal are decoded by the HTML parser before filtering.
  const link = (href: string) => `<a href="${href}">click</a>`;

  const cases: Array<{ label: string; href: string; keep: boolean }> = [
    // Removed: schemes that resolve to javascript: (or are unparseable).
    { label: 'lowercase javascript:', href: 'javascript:alert(1)', keep: false },
    { label: 'mixed-case JaVaScRiPt:', href: 'JaVaScRiPt:alert(1)', keep: false },
    { label: 'leading space before scheme', href: ' javascript:alert(1)', keep: false },
    { label: 'leading control char before scheme', href: '&#1;javascript:alert(1)', keep: false },
    { label: 'tab inside the scheme', href: 'java&#9;script:alert(1)', keep: false },
    { label: 'newline inside the scheme', href: 'java&#10;script:alert(1)', keep: false },
    { label: 'entity-encoded colon', href: 'javascript&colon;alert(1)', keep: false },
    { label: 'data: scheme', href: 'data:text/html,<script>alert(1)</script>', keep: false },
    { label: 'vbscript: scheme', href: 'vbscript:msgbox', keep: false },
    { label: 'unparseable value', href: 'http://[::1', keep: false },
    // Kept: allowed schemes in any case, and relative links, value verbatim.
    { label: 'http', href: 'http://example.com', keep: true },
    { label: 'HTTP uppercase scheme', href: 'HTTP://EXAMPLE.COM', keep: true },
    { label: 'https', href: 'https://example.com', keep: true },
    { label: 'Https mixed case with path/query/fragment', href: 'Https://Example.COM/a?b=1#c', keep: true },
    { label: 'mailto', href: 'mailto:a@b.com', keep: true },
    { label: 'MAILTO uppercase scheme', href: 'MAILTO:a@b.com', keep: true },
    { label: 'relative root path', href: '/path', keep: true },
    { label: 'relative path', href: 'path', keep: true },
    { label: 'query only', href: '?query', keep: true },
    { label: 'fragment only', href: '#fragment', keep: true },
  ];

  it.each(cases)('$label → $keep', ({ href, keep }) => {
    const out = sanitizeHtml(link(href));
    // The anchor element and its visible text always survive either way.
    expect(out).toContain('<a');
    expect(out).toContain('click');
    if (keep) {
      // The original attribute value is written back, not the parsed URL:
      // an uppercase scheme stays uppercase and a relative link stays relative.
      expect(out).toContain(`href="${href}"`);
    } else {
      // The href is gone but only the href: the rel default is still forced.
      expect(out).not.toContain('href');
      expect(out).toContain('rel="noopener noreferrer"');
    }
  });
});
