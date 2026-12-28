import React, { useId, useRef, useState } from "react";
import { BellIcon } from "@heroicons/react/24/outline";
import { useTheme } from "../../contexts/ThemeContext";
import { useLanguage } from "../../contexts/LanguageContext";
import { ApprovalRequestPayload, Message } from "../../types/chat";
import { formatTime } from "./chatUtils";
import { approvalRiskLabelKey } from "../../lib/serverLabels";
import { useRovingContent } from "./useRovingContent";

/**
 * A SYSTEM message is a row of the message feed like any other message: an
 * article with a position, an accessible name and the same keyboard behaviour
 * as its siblings (roving tabindex, its own content follows the row). The feed
 * requires an article per child, so a banner that is not a row makes the whole
 * feed an ARIA violation as soon as its content holds a link.
 *
 * The row shows no sender and has no actions. Its accessible name is a label
 * and the time, both visually hidden, and claims no sender. The description is
 * the rendered text (an approval request is stored as JSON).
 */
export const SystemMessageBanner: React.FC<{
  message: Message;
  /** Whether the row is the one tab stop of its feed (see MessageItem). */
  rowTabStop?: boolean;
  /** 1-based position of this row in its feed (aria-posinset). */
  posInSet?: number;
  /** Size of the feed (aria-setsize); -1 when more messages can be loaded. */
  setSize?: number;
}> = ({ message, rowTabStop = true, posInSet, setSize }) => {
  const { theme } = useTheme();
  const { t } = useLanguage();
  const isDark = theme === 'dark';

  // The approvals link follows the row like the content of a normal message:
  // out of the tab order while the row is inactive, in it once the row has
  // focus. Clicking it still works while the row is inactive.
  const [rowFocused, setRowFocused] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  useRovingContent(rowRef, rowFocused);

  const baseId = useId();
  const nameId = `${baseId}-name`;
  const timeId = `${baseId}-time`;
  const contentId = `${baseId}-content`;

  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(message.content) as Record<string, unknown>; } catch { /* not JSON */ }
  const approval = parsed?.type === 'approval_request'
    ? (parsed as unknown as ApprovalRequestPayload)
    : null;

  const shell = approval
    ? `my-2 mx-3 px-3 py-2 rounded-lg border flex items-center gap-2 text-sm ${
        isDark
          ? 'bg-amber-900/20 border-amber-700/40 text-amber-200'
          : 'bg-amber-50 border-amber-200 text-amber-800'
      }`
    : `my-2 mx-3 px-3 py-2 rounded-lg border text-xs ${
        isDark
          ? 'bg-gray-800/50 border-gray-700/40 text-gray-400'
          : 'bg-gray-50 border-gray-200 text-gray-500'
      }`;
  // The focus ring the sibling rows show; `relative` makes the row the
  // containing block of its visually hidden name and time.
  const rowRing = `relative outline-hidden focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-1 ${
    isDark ? 'focus-visible:ring-offset-gray-900' : 'focus-visible:ring-offset-white'
  }`;

  return (
    <div
      ref={rowRef}
      role="article"
      tabIndex={rowTabStop ? 0 : -1}
      data-message-row={message.id}
      aria-labelledby={`${nameId} ${timeId}`}
      aria-describedby={contentId}
      aria-posinset={posInSet}
      aria-setsize={setSize}
      className={`${shell} ${rowRing}`}
      onFocus={() => setRowFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setRowFocused(false);
        }
      }}
    >
      {/* Neither is visible: the banner shows no sender and no time of its own,
          and the look of both variants stays as it was. */}
      <span id={nameId} className="sr-only">{t('chat.systemMessageAriaLabel')}</span>
      <span id={timeId} className="sr-only">{formatTime(message.createdAt, t)}</span>
      {approval ? (
        <>
          <BellIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span className="flex-1" id={contentId}>
            {t('approvals.banner.waiting')}:{' '}
            <span className="font-mono text-xs wrap-anywhere">{approval.connectorId}/{approval.actionId}</span>
            {approval.riskLevel && <span className={`ml-1 text-xs ${isDark ? 'text-amber-400' : 'text-amber-700'}`}>({t(approvalRiskLabelKey(approval.riskLevel))})</span>}
          </span>
          <a
            href="/approvals"
            className={`text-xs font-medium underline underline-offset-2 shrink-0 ${
              isDark ? 'text-amber-300 hover:text-amber-100' : 'text-amber-700 hover:text-amber-900'
            }`}
          >
            → {t('nav.approvals')}
          </a>
        </>
      ) : (
        <>
          <BellIcon className="inline-block w-3.5 h-3.5 align-text-bottom mr-1" aria-hidden="true" />
          {/* wrap-anywhere: one long word must wrap inside the row instead of
              widening the feed (the approval variant wraps its id span the
              same way). `anywhere`, not `break-all`, breaks only when a word
              does not fit, so a short id stays whole when there is room. */}
          <span id={contentId} className="wrap-anywhere">{message.content}</span>
        </>
      )}
    </div>
  );
};
