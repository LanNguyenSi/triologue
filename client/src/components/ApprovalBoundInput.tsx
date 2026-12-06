import React, { useState } from 'react';

/** Request-body fields the connector proxy consumes itself and leaves out of the input hash. */
export const EXCLUDED_FROM_HASH = ['approvalReason', 'taskId'] as const;

export const BOUND_INPUT_MAX_LINES = 20;
export const BOUND_INPUT_MAX_CHARS = 1500;

/**
 * The value an approval is bound to, shaped the way the server hashes it: the
 * stored request body spread into a plain object (so an array becomes an object
 * with numeric keys, a non-object becomes empty) minus the fields the server
 * leaves out of the hash. Returns undefined when nothing is left.
 */
export function boundInputOf(actionInput: unknown): unknown {
  if (typeof actionInput !== 'object' || actionInput === null) return undefined;
  const rest: Record<string, unknown> = { ...(actionInput as Record<string, unknown>) };
  for (const key of EXCLUDED_FROM_HASH) delete rest[key];
  return Object.keys(rest).length === 0 ? undefined : rest;
}

// Control (Cc) and format (Cf) characters, line/paragraph separators, and the
// Hangul fillers (U+115F, U+1160, U+3164, U+FFA0, category Lo) and the Braille
// pattern blank (U+2800, So): letters and symbols that render as blank space.
// JSON.stringify leaves most of these raw, so bidi overrides, zero-width
// characters and blank-rendering letters could reorder, space out or hide text
// in the card. The layout newline is kept.
const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]/u;

// The combining grapheme joiner (U+034F) and the two Khmer inherent vowels
// (U+17B4, U+17B5): invisible in every font, and no other class covers them.
// A separate class, because a combining mark in the class above trips
// no-misleading-character-class.
const BLANK_MARKS = /[\u034F\u17B4\u17B5]/u;

// Variation selectors (VS1-VS16, VS17-VS256) and the Mongolian free variation
// selectors (U+180B-U+180D, U+180F): invisible, and able to carry a whole
// payload in the gaps of readable text. One selector directly after a base
// stays raw, so VS16 emoji, CJK ideographic variation sequences and Mongolian
// text keep rendering. A selector is escaped when it has no base (string
// start, after whitespace, after a code point this function escapes, after
// another selector) or when it belongs to a run of two or more, which is never
// a presentation hint but smuggled data.
const VARIATION_SELECTOR = /[\uFE00-\uFE0F\u180B-\u180D\u180F\u{E0100}-\u{E01EF}]/u;

// The unassigned code points that are default-ignorable (U+2065, U+FFF0-U+FFF8
// and U+E0000-U+E0FFF minus the tag characters U+E0001 and U+E0020-U+E007F,
// which are Cf, and the selectors U+E0100-U+E01EF above): invisible now and
// reserved for invisible use later, so they are escaped wherever they appear
// and never become a base for a selector. Checked against \p{Cn} and
// \p{Default_Ignorable_Code_Point} in Unicode 18: this set is exactly their
// intersection.
const UNASSIGNED_IGNORABLE = /[\u2065\uFFF0-\uFFF8\u{E0000}\u{E0002}-\u{E001F}\u{E0080}-\u{E00FF}\u{E01F0}-\u{E0FFF}]/u;

const codePointEscape = (ch: string): string => {
  const hex = ch.codePointAt(0)!.toString(16).toUpperCase();
  return hex.length <= 4 ? `\\u${hex.padStart(4, '0')}` : `\\u{${hex}}`;
};

export function escapeInvisible(text: string): { text: string; escaped: boolean } {
  let escaped = false;
  const chars = Array.from(text);
  let out = '';
  let prev: string | undefined;
  let prevEscaped = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') {
      out += ch;
    } else if (INVISIBLE.test(ch) || BLANK_MARKS.test(ch) || UNASSIGNED_IGNORABLE.test(ch)) {
      escaped = true;
      out += codePointEscape(ch);
      prevEscaped = true;
    } else if (VARIATION_SELECTOR.test(ch)) {
      let run = 1;
      while (i + run < chars.length && VARIATION_SELECTOR.test(chars[i + run])) run++;
      const hasBase =
        run === 1 &&
        prev !== undefined &&
        !/\s/.test(prev) &&
        !VARIATION_SELECTOR.test(prev) &&
        !prevEscaped;
      if (hasBase) {
        out += ch;
        prevEscaped = false;
      } else {
        escaped = true;
        for (let k = 0; k < run; k++) out += codePointEscape(chars[i + k]);
        prevEscaped = true;
        i += run - 1;
      }
    } else {
      out += ch;
      prevEscaped = false;
    }
    prev = chars[i];
  }
  return { text: out, escaped };
}

function render(value: unknown): { full: string; shown: string; escaped: boolean } {
  let raw: string;
  try {
    raw = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    raw = String(value);
  }
  const { text: full, escaped } = escapeInvisible(raw);
  const shown = full.split('\n').slice(0, BOUND_INPUT_MAX_LINES).join('\n').slice(0, BOUND_INPUT_MAX_CHARS);
  return { full, shown, escaped };
}

interface Props {
  actionInput: unknown;
  isDark: boolean;
  t: (key: string) => string;
  id: string;
}

/** Shows, as plain text, the exact input an approval authorises. */
export const ApprovalBoundInput: React.FC<Props> = ({ actionInput, isDark, t, id }) => {
  const [expanded, setExpanded] = useState(false);
  const value = boundInputOf(actionInput);
  const muted = isDark ? 'text-gray-400' : 'text-gray-600';
  const regionId = `approval-input-${id}`;

  let body: React.ReactNode;
  if (value === undefined) {
    body = <p className={`text-xs italic ${muted}`}>{t('approvals.input.none')}</p>;
  } else {
    const { full, shown, escaped } = render(value);
    const truncated = shown.length < full.length;
    body = (
      <>
        {escaped && (
          <p className={`mb-1 text-xs ${isDark ? 'text-amber-300' : 'text-amber-800'}`}>
            {t('approvals.input.escaped')}
          </p>
        )}
        <pre
          id={regionId}
          className={`whitespace-pre-wrap break-all rounded border px-2 py-1.5 font-mono text-xs ${
            isDark ? 'border-gray-700 bg-gray-900 text-gray-100' : 'border-gray-200 bg-gray-50 text-gray-900'
          }`}
        >
          {truncated && !expanded ? `${shown}\n…` : full}
        </pre>
        {truncated && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={regionId}
            onClick={() => setExpanded(e => !e)}
            className={`mt-1 text-xs underline ${isDark ? 'text-blue-300' : 'text-blue-700'}`}
          >
            {expanded ? t('approvals.input.collapse') : t('approvals.input.expand')}
          </button>
        )}
      </>
    );
  }

  return (
    <div className={`border-t pt-2 ${isDark ? 'border-gray-700' : 'border-gray-200'}`}>
      <h3 className={`mb-1 text-xs font-medium ${isDark ? 'text-gray-200' : 'text-gray-800'}`}>
        {t('approvals.input.label')}
      </h3>
      {body}
    </div>
  );
};
