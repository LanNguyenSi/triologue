// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import {
  ApprovalBoundInput,
  boundInputOf,
  escapeInvisible,
  EXCLUDED_FROM_HASH,
} from '../components/ApprovalBoundInput';
import { EscapedMessage } from '../components/EscapedMessage';

afterEach(cleanup);

const t = (key: string) => key;

function mount(actionInput: unknown) {
  return render(<ApprovalBoundInput actionInput={actionInput} isDark={false} t={t} id="a1" />);
}

describe('boundInputOf', () => {
  it('drops exactly the fields the server leaves out of the hash', () => {
    expect(boundInputOf({ approvalReason: 'r', taskId: 't', path: '/x', nested: { taskId: 'keep' } }))
      .toEqual({ path: '/x', nested: { taskId: 'keep' } });
  });
  it('is undefined for null, undefined, {} and an object holding only excluded fields', () => {
    expect(boundInputOf(null)).toBeUndefined();
    expect(boundInputOf(undefined)).toBeUndefined();
    expect(boundInputOf({})).toBeUndefined();
    expect(boundInputOf({ approvalReason: 'r', taskId: 't' })).toBeUndefined();
  });
  it('shapes an array the way the server hashes it: an object with numeric keys', () => {
    expect(boundInputOf(['a', 'b'])).toEqual({ 0: 'a', 1: 'b' });
    expect(boundInputOf([])).toBeUndefined();
  });
  it('is undefined for a non-object body, which the server hashes as {}', () => {
    expect(boundInputOf('text')).toBeUndefined();
    expect(boundInputOf(5)).toBeUndefined();
  });
  it('keeps falsy but present values', () => {
    expect(boundInputOf({ flag: false })).toEqual({ flag: false });
  });
});

describe('ApprovalBoundInput', () => {
  it('renders the input under the authorisation label and hides excluded fields', () => {
    mount({ itemId: 'A-17', approvalReason: 'secret-reason', taskId: 'task-99' });
    expect(screen.getByRole('heading', { name: 'approvals.input.label' })).toBeTruthy();
    const text = document.querySelector('pre')!.textContent!;
    expect(text).toContain('"itemId": "A-17"');
    expect(text).not.toContain('approvalReason');
    expect(text).not.toContain('secret-reason');
    expect(text).not.toContain('task-99');
  });

  it('renders HTML in a value as text, not markup', () => {
    mount({ text: '<b>bold</b><img src=x onerror=alert(1)>' });
    const pre = document.querySelector('pre')!;
    expect(pre.querySelector('b')).toBeNull();
    expect(pre.querySelector('img')).toBeNull();
    expect(pre.textContent).toContain('<b>bold</b>');
  });

  it('shows the no-input state for an empty input', () => {
    mount({});
    expect(screen.getByText('approvals.input.none')).toBeTruthy();
    expect(document.querySelector('pre')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the no-input state for a missing input', () => {
    mount(undefined);
    expect(screen.getByText('approvals.input.none')).toBeTruthy();
  });

  it('does not truncate a small input and shows no toggle', () => {
    mount({ a: 1 });
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('pre')!.textContent).not.toContain('…');
  });

  it('truncates a long input by lines and expands and collapses via an aria-expanded button', () => {
    const items = Array.from({ length: 40 }, (_, i) => i);
    mount({ items });
    const pre = document.querySelector('pre')!;
    expect(pre.textContent!.split('\n').length).toBe(21);
    expect(pre.textContent).toContain('…');
    expect(pre.textContent).not.toContain('39');
    const btn = screen.getByRole('button', { name: 'approvals.input.expand' });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(btn);
    expect(pre.textContent).toContain('39');
    expect(pre.textContent).not.toContain('…');
    const back = screen.getByRole('button', { name: 'approvals.input.collapse' });
    expect(back.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(back);
    expect(pre.textContent).not.toContain('39');
  });

  it('truncates a long single-line-ish input by characters', () => {
    mount({ blob: 'x'.repeat(5000) });
    const pre = document.querySelector('pre')!;
    expect(pre.textContent!.length).toBeLessThan(1600);
    expect(screen.getByRole('button', { name: 'approvals.input.expand' })).toBeTruthy();
  });
});

describe('thresholds', () => {
  it('does not truncate at exactly the line limit and truncates one line above it', () => {
    const obj = (keys: number) => Object.fromEntries(Array.from({ length: keys }, (_, i) => [`k${i}`, i]));
    // pretty JSON of n keys is n + 2 lines: 20 lines fit, 21 do not (literal limits on purpose)
    mount(obj(18));
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    mount(obj(19));
    expect(screen.getByRole('button', { name: 'approvals.input.expand' })).toBeTruthy();
  });

  it('does not truncate at exactly the character limit and truncates one character above it', () => {
    const withLen = (n: number) => {
      const overhead = JSON.stringify({ b: '' }, null, 2).length;
      return { b: 'x'.repeat(n - overhead) };
    };
    expect(JSON.stringify(withLen(1500), null, 2).length).toBe(1500);
    mount(withLen(1500));
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    mount(withLen(1501));
    expect(screen.getByRole('button', { name: 'approvals.input.expand' })).toBeTruthy();
  });

  it('points aria-controls at the pre it controls', () => {
    mount({ blob: 'x'.repeat(5000) });
    const btn = screen.getByRole('button', { name: 'approvals.input.expand' });
    const pre = document.querySelector('pre')!;
    expect(pre.id).toBeTruthy();
    expect(btn.getAttribute('aria-controls')).toBe(pre.id);
  });

  it('is not a scroll region, collapsed or expanded', () => {
    mount({ blob: 'x'.repeat(5000) });
    const pre = document.querySelector('pre')!;
    expect(pre.className).not.toMatch(/overflow-(auto|scroll|y-)/);
    expect(pre.className).not.toMatch(/max-h-/);
    fireEvent.click(screen.getByRole('button'));
    expect(pre.className).not.toMatch(/overflow-(auto|scroll|y-)/);
    expect(pre.className).not.toMatch(/max-h-/);
  });
});

describe('invisible characters', () => {
  it('shows a bidi override as a literal escape and warns', () => {
    mount({ branch: '\u202Eniam' });
    const text = document.querySelector('pre')!.textContent!;
    expect(text).toContain('\\u202Eniam');
    expect(text).not.toContain('\u202E');
    expect(screen.getByText('approvals.input.escaped')).toBeTruthy();
  });

  it('escapes zero-width, BOM, separators and isolates', () => {
    mount({ a: 'x\u200By\uFEFFz\u2028w\u2066v\u0000u\u007Ft\u0085s\u00ADr\u2029q' });
    const text = document.querySelector('pre')!.textContent!;
    for (const esc of ['\\u200B', '\\uFEFF', '\\u2028', '\\u2066', '\\u0000', '\\u007F', '\\u0085', '\\u00AD', '\\u2029']) expect(text).toContain(esc);
    for (const raw of ['\u200B', '\uFEFF', '\u2028', '\u2066', '\u0000', '\u007F', '\u0085', '\u00AD', '\u2029']) expect(text.includes(raw)).toBe(false);
  });

  it('escapes astral format characters with braces', () => {
    expect(escapeInvisible('a\u{E0041}b')).toEqual({ text: 'a\\u{E0041}b', escaped: true });
  });

  it('shows no warning for plain text and keeps layout newlines', () => {
    mount({ a: 'plain', b: 1 });
    expect(screen.queryByText('approvals.input.escaped')).toBeNull();
    expect(document.querySelector('pre')!.textContent).toContain('\n');
  });

  it('keeps a literal backslash-u sequence distinguishable from an escaped character', () => {
    mount({ a: '\\u202E' });
    expect(screen.queryByText('approvals.input.escaped')).toBeNull();
  });
});

describe('blank-rendering letters and symbols', () => {
  const blanks: Array<{ char: string; escape: string; label: string }> = [
    { char: '\u115F', escape: '\\u115F', label: 'Hangul choseong filler' },
    { char: '\u1160', escape: '\\u1160', label: 'Hangul medial filler' },
    { char: '\u3164', escape: '\\u3164', label: 'Hangul filler' },
    { char: '\uFFA0', escape: '\\uFFA0', label: 'halfwidth Hangul filler' },
    { char: '\u2800', escape: '\\u2800', label: 'Braille pattern blank' },
  ];

  for (const { char, escape, label } of blanks) {
    it(`escapes the ${label} alone and inside text`, () => {
      expect(escapeInvisible(char)).toEqual({ text: escape, escaped: true });
      expect(escapeInvisible(`Merge PR #42${char}into main`)).toEqual({
        text: `Merge PR #42${escape}into main`,
        escaped: true,
      });
    });

    it(`shows the ${label} in the bound input as the escape with the warning`, () => {
      mount({ reason: `open${char}the project` });
      const text = document.querySelector('pre')!.textContent!;
      expect(text).toContain(`"reason": "open${escape}the project"`);
      expect(text.includes(char)).toBe(false);
      expect(screen.getByText('approvals.input.escaped')).toBeTruthy();
    });
  }

  it('escapes every blank letter of one input in a single pass', () => {
    const all = '\u115F\u1160\u3164\uFFA0\u2800';
    expect(escapeInvisible(all)).toEqual({
      text: '\\u115F\\u1160\\u3164\\uFFA0\\u2800',
      escaped: true,
    });
  });

  it('leaves visible spacing characters unchanged', () => {
    for (const char of ['\u00A0', '\u2003', '\u3000']) {
      expect(escapeInvisible(`a${char}b`)).toEqual({ text: `a${char}b`, escaped: false });
    }
  });

  it('leaves a Braille dot and Hangul letters unchanged', () => {
    for (const char of ['\u2801', '\uD55C', '\u1100']) {
      expect(escapeInvisible(`a${char}b`)).toEqual({ text: `a${char}b`, escaped: false });
    }
  });

  it('leaves an emoji with variation selector sixteen unchanged', () => {
    expect(escapeInvisible('\u2764\uFE0F')).toEqual({ text: '\u2764\uFE0F', escaped: false });
  });

  it('leaves plain ASCII unchanged', () => {
    expect(escapeInvisible('plain ASCII 42')).toEqual({ text: 'plain ASCII 42', escaped: false });
  });

  it('shows no warning for a bound input of visible spacing, Hangul letters and an emoji', () => {
    mount({ a: '\u00A0\u2003\u3000\u2801\uD55C\u1100\u2764\uFE0F', b: 'plain' });
    const text = document.querySelector('pre')!.textContent!;
    expect(text).toContain('\u00A0\u2003\u3000\u2801\uD55C\u1100\u2764\uFE0F');
    expect(screen.queryByText('approvals.input.escaped')).toBeNull();
  });
});

describe('exclusion list matches the server', () => {
  it('equals the keys proxy.ts deletes from the hashed input', () => {
    const src = readFileSync(
      resolve(process.cwd(), '../server/src/connectors/proxy.ts'),
      'utf8',
    );
    const dotted = [...src.matchAll(/delete\s+(?:\(rawInput[^)]*\)|rawInput)\.(\w+)/g)].map(m => m[1]);
    const bracketed = [...src.matchAll(/delete\s+(?:\(rawInput[^)]*\)|rawInput)\[\s*['"](\w+)['"]\s*\]/g)].map(m => m[1]);
    // Every delete on rawInput must be one of the two parsed forms.
    const allDeletes = [...src.matchAll(/delete\s+\(?rawInput/g)].length;
    expect(dotted.length + bracketed.length).toBe(allDeletes);
    const keys = [...dotted, ...bracketed].sort();
    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toEqual([...EXCLUDED_FROM_HASH].sort());
  });
});

describe('the three invisible marks', () => {
  const marks: Array<{ char: string; escape: string; label: string }> = [
    { char: '\u034F', escape: '\\u034F', label: 'combining grapheme joiner' },
    { char: '\u17B4', escape: '\\u17B4', label: 'Khmer inherent vowel QAQ' },
    { char: '\u17B5', escape: '\\u17B5', label: 'Khmer inherent vowel QI' },
  ];

  for (const { char, escape, label } of marks) {
    it(`escapes the ${label} alone and inside text`, () => {
      expect(escapeInvisible(char)).toEqual({ text: escape, escaped: true });
      expect(escapeInvisible(`Merge PR #42${char}into main`)).toEqual({
        text: `Merge PR #42${escape}into main`,
        escaped: true,
      });
    });
  }
});

describe('variation selectors', () => {
  const run16 =
    '\uFE00\uFE01\u{E0100}\uFE02\u{E0101}\uFE03\u{E0102}\uFE04\u{E0103}\uFE05\u{E0104}\uFE06\u{E0105}\uFE07\u{E0106}\uFE08';
  const run16Escaped =
    '\\uFE00\\uFE01\\u{E0100}\\uFE02\\u{E0101}\\uFE03\\u{E0102}\\uFE04\\u{E0103}\\uFE05\\u{E0104}\\uFE06\\u{E0105}\\uFE07\\u{E0106}\\uFE08';

  it('leaves exactly one selector after a base raw (VS16 emoji, text presentation, CJK variant)', () => {
    expect(escapeInvisible('\u2764\uFE0F')).toEqual({ text: '\u2764\uFE0F', escaped: false });
    expect(escapeInvisible('\u2603\uFE0E')).toEqual({ text: '\u2603\uFE0E', escaped: false });
    expect(escapeInvisible('\u845B\u{E0100}')).toEqual({ text: '\u845B\u{E0100}', escaped: false });
  });

  it('escapes one selector with no base before it (string start)', () => {
    expect(escapeInvisible('\uFE0Fa')).toEqual({ text: '\\uFE0Fa', escaped: true });
  });

  it('escapes one selector after a space and after a newline, keeping the newline', () => {
    expect(escapeInvisible('a \uFE0F')).toEqual({ text: 'a \\uFE0F', escaped: true });
    expect(escapeInvisible('a\n\uFE0F')).toEqual({ text: 'a\n\\uFE0F', escaped: true });
  });

  it('escapes one selector after an escaped code point', () => {
    expect(escapeInvisible('\u200B\uFE0F')).toEqual({ text: '\\u200B\\uFE0F', escaped: true });
  });

  it('escapes both selectors of a run of two after a base', () => {
    expect(escapeInvisible('a\uFE0F\uFE0F')).toEqual({ text: 'a\\uFE0F\\uFE0F', escaped: true });
  });

  it('escapes a long mixed run of sixteen selectors after a base', () => {
    expect(escapeInvisible(`a${run16}`)).toEqual({ text: `a${run16Escaped}`, escaped: true });
    expect(escapeInvisible(`a${run16}`).text.includes('\uFE00')).toBe(false);
  });

  it('escapes every selector of a run at string start', () => {
    expect(escapeInvisible(run16)).toEqual({ text: run16Escaped, escaped: true });
  });

  it('escapes the ZWJs of a couple sequence and keeps the VS16 on the heart raw', () => {
    expect(escapeInvisible('\u{1F469}\u200D\u2764\uFE0F\u200D\u{1F468}')).toEqual({
      text: '\u{1F469}\\u200D\u2764\uFE0F\\u200D\u{1F468}',
      escaped: true,
    });
  });

  it('escapes the ZWJs of a family sequence and leaves the people raw', () => {
    expect(escapeInvisible('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')).toEqual({
      text: '\u{1F468}\\u200D\u{1F469}\\u200D\u{1F467}',
      escaped: true,
    });
  });

  it('leaves an astral selector after a surrogate-pair base raw (one code point)', () => {
    expect(escapeInvisible('\u{1F600}\u{E0100}')).toEqual({ text: '\u{1F600}\u{E0100}', escaped: false });
  });
});

describe('Mongolian free variation selectors', () => {
  const mongolian = ['\u180B', '\u180C', '\u180D', '\u180F'];
  const esc = (char: string) => `\\u${char.codePointAt(0)!.toString(16).toUpperCase()}`;

  for (const char of mongolian) {
    it(`leaves one ${esc(char)} after a Mongolian letter raw and escapes it with no base`, () => {
      expect(escapeInvisible('\u1820' + char)).toEqual({ text: '\u1820' + char, escaped: false });
      expect(escapeInvisible('a \u1820' + char + 'a')).toEqual({
        text: 'a \u1820' + char + 'a',
        escaped: false,
      });
      expect(escapeInvisible(char + 'a')).toEqual({ text: esc(char) + 'a', escaped: true });
      expect(escapeInvisible(' \u1820' + char)).toEqual({ text: ' \u1820' + char, escaped: false });
      expect(escapeInvisible('\u1820\u200B' + char)).toEqual({
        text: '\u1820\\u200B' + esc(char),
        escaped: true,
      });
    });
  }

  it('escapes a run of U+180B and U+180C after a base', () => {
    expect(escapeInvisible('a\u180B\u180C')).toEqual({ text: 'a\\u180B\\u180C', escaped: true });
    expect(escapeInvisible('\u1820\u180B\u180C')).toEqual({
      text: '\u1820\\u180B\\u180C',
      escaped: true,
    });
  });

  it('escapes a run of the four Mongolian selectors at string start', () => {
    expect(escapeInvisible('\u180B\u180C\u180D\u180F')).toEqual({
      text: '\\u180B\\u180C\\u180D\\u180F',
      escaped: true,
    });
  });

  it('escapes a payload interleaved through U+180B, which is no base for a selector', () => {
    expect(escapeInvisible('a\uFE00\u180B\uFE01\u180B\uFE02\u180B\uFE03')).toEqual({
      text: 'a\\uFE00\\u180B\\uFE01\\u180B\\uFE02\\u180B\\uFE03',
      escaped: true,
    });
    expect(escapeInvisible('\u1820\u180B\u{E0100}')).toEqual({
      text: '\u1820\\u180B\\u{E0100}',
      escaped: true,
    });
  });

  it('shows the interleaved Mongolian payload in the bound input as escapes, with the warning', () => {
    mount({ text: 'a\uFE00\u180B\uFE01\u180B' });
    const pre = document.querySelector('pre')!;
    expect(pre.textContent).toContain('"text": "a\\uFE00\\u180B\\uFE01\\u180B"');
    expect(pre.textContent!.includes('\u180B')).toBe(false);
    expect(screen.getByText('approvals.input.escaped')).toBeTruthy();
  });
});

describe('unassigned default-ignorable code points', () => {
  it('escapes U+2065 alone and inside text', () => {
    expect(escapeInvisible('\u2065')).toEqual({ text: '\\u2065', escaped: true });
    expect(escapeInvisible('a\u2065b')).toEqual({ text: 'a\\u2065b', escaped: true });
  });

  it('escapes every code point of U+FFF0-U+FFF8', () => {
    const run = Array.from({ length: 9 }, (_, i) => String.fromCharCode(0xfff0 + i)).join('');
    const expected = Array.from({ length: 9 }, (_, i) => `\\uFFF${i.toString(16).toUpperCase()}`).join('');
    expect(escapeInvisible(run)).toEqual({ text: expected, escaped: true });
    expect(escapeInvisible('a\uFFF0b')).toEqual({ text: 'a\\uFFF0b', escaped: true });
  });

  it('escapes U+E0000, U+E0080 and U+E0FFF, the astral ends of the range', () => {
    expect(escapeInvisible('a\u{E0000}b')).toEqual({ text: 'a\\u{E0000}b', escaped: true });
    expect(escapeInvisible('a\u{E0080}b')).toEqual({ text: 'a\\u{E0080}b', escaped: true });
    expect(escapeInvisible('a\u{E0FFF}b')).toEqual({ text: 'a\\u{E0FFF}b', escaped: true });
  });

  it('escapes a run of U+E01F0 alone and after a base', () => {
    expect(escapeInvisible('\u{E01F0}\u{E01F0}\u{E01F0}')).toEqual({
      text: '\\u{E01F0}\\u{E01F0}\\u{E01F0}',
      escaped: true,
    });
    expect(escapeInvisible('a\u{E01F0}\u{E01F0}')).toEqual({
      text: 'a\\u{E01F0}\\u{E01F0}',
      escaped: true,
    });
    expect(escapeInvisible('a\u{E01F0}')).toEqual({ text: 'a\\u{E01F0}', escaped: true });
  });

  it('escapes a payload interleaved through U+E01F0, which is no base for a selector', () => {
    expect(escapeInvisible('a\u{E01F0}\uFE00\u{E01F0}\uFE01\u{E01F0}')).toEqual({
      text: 'a\\u{E01F0}\\uFE00\\u{E01F0}\\uFE01\\u{E01F0}',
      escaped: true,
    });
    // The one selector directly after the base stays raw, as the rule says;
    // everything the ignorable code point hid behind it is escaped.
    expect(escapeInvisible('a\uFE00\u{E01F0}\uFE01\u{E01F0}\uFE02')).toEqual({
      text: 'a\uFE00\\u{E01F0}\\uFE01\\u{E01F0}\\uFE02',
      escaped: true,
    });
  });

  it('escapes a selector that follows an unassigned ignorable, and keeps U+E0100 on the selector rule', () => {
    expect(escapeInvisible('\u2065\uFE0F')).toEqual({ text: '\\u2065\\uFE0F', escaped: true });
    expect(escapeInvisible('\u{E01F0}\u{E0100}')).toEqual({
      text: '\\u{E01F0}\\u{E0100}',
      escaped: true,
    });
    expect(escapeInvisible('\u845B\u{E0100}')).toEqual({ text: '\u845B\u{E0100}', escaped: false });
  });

  it('leaves the tag characters escaped as the format characters they are', () => {
    expect(escapeInvisible('a\u{E0001}b')).toEqual({ text: 'a\\u{E0001}b', escaped: true });
    expect(escapeInvisible('a\u{E0020}b')).toEqual({ text: 'a\\u{E0020}b', escaped: true });
  });
});

describe('a smuggled selector payload, read the way its consumers read it', () => {
  const payload = 'a\uFE00\uFE01\u{E0100}\uFE02\u{E0101}\uFE03\u{E0102}\uFE04';
  const payloadEscaped = 'a\\uFE00\\uFE01\\u{E0100}\\uFE02\\u{E0101}\\uFE03\\u{E0102}\\uFE04';

  it('shows the payload in the bound input as escapes, with the warning line', () => {
    mount({ text: payload });
    const pre = document.querySelector('pre')!;
    expect(pre.textContent).toContain(`"text": "${payloadEscaped}"`);
    expect(pre.textContent!.includes('\uFE00')).toBe(false);
    expect(screen.getByText('approvals.input.escaped')).toBeTruthy();
  });

  it('shows the payload in an inbox item as escapes, with the escaped marker', () => {
    render(<EscapedMessage message={payload} isDark={false} t={(key) => key} />);
    const text = document.body.textContent!;
    expect(text).toContain(payloadEscaped);
    expect(text.includes('\uFE00')).toBe(false);
    expect(screen.getByText('inbox.message.escaped')).toBeTruthy();
  });

  it('renders a VS16 emoji raw and without a warning, in both consumers', () => {
    mount({ text: 'ship \u2764\uFE0F now' });
    expect(document.querySelector('pre')!.textContent).toContain('ship \u2764\uFE0F now');
    expect(screen.queryByText('approvals.input.escaped')).toBeNull();
    cleanup();
    render(<EscapedMessage message={'ship \u2764\uFE0F now'} isDark={false} t={(key) => key} />);
    expect(document.body.textContent).toContain('ship \u2764\uFE0F now');
    expect(screen.queryByText('inbox.message.escaped')).toBeNull();
  });
});
