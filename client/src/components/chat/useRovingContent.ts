import React, { useEffect } from "react";

// Interactive elements a row's content can hold (links, code-copy buttons,
// reaction chips, ...). While the row is not active they leave the tab order,
// like the row's own action buttons. Scrollable regions that are focusable
// only through tabindex="0" (code blocks) stay as they are: axe requires a
// scrollable region to be keyboard focusable (scrollable-region-focusable),
// and tabindex -1 does not count.
const CONTENT_FOCUSABLE =
  "a[href], button, input, select, textarea, summary, [contenteditable]";
const SAVED_TABINDEX = "data-row-saved-tabindex";
// Elements whose tab stop is set through a `tabbable` prop (the row's action
// buttons and the add-reaction button) sit in or carry this attribute and are
// left to that prop.
const PROP_MANAGED = "data-tab-managed";

/**
 * Takes the focusable content of an inactive message row out of the tab order
 * (tabindex -1, original value kept in a data attribute) and puts it back
 * while focus is inside the row. A MutationObserver covers content that
 * renders later (code highlighting, images). Prop-managed elements are left
 * alone.
 */
export function useRovingContent(
  rowRef: React.RefObject<HTMLElement | null>,
  active: boolean,
): void {
  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const sync = () => {
      if (active) {
        row.querySelectorAll<HTMLElement>(`[${SAVED_TABINDEX}]`).forEach((el) => {
          const saved = el.getAttribute(SAVED_TABINDEX);
          if (saved) el.setAttribute("tabindex", saved);
          else el.removeAttribute("tabindex");
          el.removeAttribute(SAVED_TABINDEX);
        });
        return;
      }
      row.querySelectorAll<HTMLElement>(CONTENT_FOCUSABLE).forEach((el) => {
        if (el.hasAttribute(SAVED_TABINDEX) || el.closest(`[${PROP_MANAGED}]`)) return;
        el.setAttribute(SAVED_TABINDEX, el.getAttribute("tabindex") ?? "");
        el.setAttribute("tabindex", "-1");
      });
    };
    sync();
    if (active) return;
    const observer = new MutationObserver(sync);
    observer.observe(row, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [rowRef, active]);
}
