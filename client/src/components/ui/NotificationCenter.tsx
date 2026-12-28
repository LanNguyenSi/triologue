import React, { useEffect, useMemo, useRef, useState } from "react";
import { BellIcon, CheckIcon, TrashIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { useNavigate } from "react-router-dom";
import { useLanguage } from "../../contexts/LanguageContext";
import { useTheme } from "../../contexts/ThemeContext";
import { useNotificationStore } from "../../stores/notificationStore";
import { safeNavTarget } from "../../lib/safeNavTarget";
import { EscapedMessage } from "../EscapedMessage";

const typeDotClass: Record<string, string> = {
  info: "bg-blue-500",
  success: "bg-green-500",
  warning: "bg-yellow-500",
  error: "bg-red-500",
};

interface NotificationCenterProps {
  className?: string;
  buttonClassName?: string;
  panelClassName?: string;
  /**
   * Edge of the button the panel lines up with. "right" (default) opens it
   * toward the left, for a button at the right edge of the screen; "left"
   * opens it toward the right, for a button inside the narrow left sidebar.
   */
  panelAlign?: "left" | "right";
}

export const NotificationCenter: React.FC<NotificationCenterProps> = ({
  className = "",
  buttonClassName = "",
  panelClassName = "",
  panelAlign = "right",
}) => {
  const { t } = useLanguage();
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const navigate = useNavigate();

  const allItems = useNotificationStore((s) => s.items);
  const markRead = useNotificationStore((s) => s.markRead);
  const markAllRead = useNotificationStore((s) => s.markAllRead);
  const remove = useNotificationStore((s) => s.remove);
  const clear = useNotificationStore((s) => s.clear);
  const items = useMemo(() => allItems.filter((item) => item.source === "local"), [allItems]);

  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const unreadCount = useMemo(() => items.filter((item) => !item.read).length, [items]);

  useEffect(() => {
    const onDocClick = (event: MouseEvent) => {
      if (!open) return;
      if (!containerRef.current) return;
      if (!containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    markAllRead("local");
  }, [open, markAllRead]);

  return (
    <div
      ref={containerRef}
      className={`relative z-60 ${className}`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`relative p-1.5 rounded-lg transition-colors duration-200 ${
          isDark ? "text-gray-300 hover:bg-gray-800" : "text-gray-600 hover:bg-gray-100"
        } ${buttonClassName}`}
        title={open ? t("notifications.close") : t("notifications.open")}
        // The name stays the same in both states; aria-expanded says which one.
        aria-label={
          unreadCount > 0
            ? `${t("notifications.title")} (${unreadCount} ${t("inbox.unread")})`
            : t("notifications.title")
        }
        aria-expanded={open}
      >
        <BellIcon className="w-5 h-5" />
        {unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-semibold flex items-center justify-center">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className={`absolute ${panelAlign === "left" ? "left-0" : "right-0"} top-full mt-1 w-80 max-w-[calc(100vw-2rem)] rounded-lg border shadow-elevated ${
            isDark ? "bg-gray-900 border-gray-700/50 text-gray-100" : "bg-white border-gray-200/60 text-gray-900"
          } ${panelClassName}`}
        >
          <div className={`flex items-center justify-between px-3 py-2 border-b ${isDark ? "border-gray-700/50" : "border-gray-200/60"}`}>
            <div className="text-sm font-semibold">{t("notifications.title")}</div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => markAllRead("local")}
                className={`rounded-sm p-1 text-xs ${isDark ? "hover:bg-gray-800 text-gray-300" : "hover:bg-gray-100 text-gray-600"}`}
                title={t("notifications.markAllRead")}
                aria-label={t("notifications.markAllRead")}
              >
                <CheckIcon className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => clear("local")}
                className={`rounded-sm p-1 text-xs ${isDark ? "hover:bg-gray-800 text-gray-300" : "hover:bg-gray-100 text-gray-600"}`}
                title={t("notifications.clearAll")}
                aria-label={t("notifications.clearAll")}
              >
                <TrashIcon className="w-4 h-4" />
              </button>
            </div>
          </div>

          {items.length === 0 ? (
            <div className={`px-3 py-6 text-sm text-center ${isDark ? "text-gray-400" : "text-gray-500"}`}>
              {t("notifications.empty")}
            </div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              {items.map((item) => (
                <div
                  key={item.id}
                  className={`px-3 py-2 border-b last:border-b-0 ${isDark ? "border-gray-800" : "border-gray-100"} ${
                    item.read ? "" : isDark ? "bg-gray-800/40" : "bg-blue-50/60"
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <span className={`mt-1 inline-block w-2 h-2 rounded-full ${typeDotClass[item.type] || typeDotClass.info}`} />
                    <button
                      type="button"
                      className="flex-1 text-left min-w-0"
                      onClick={() => {
                        markRead(item.id);
                        if (item.link) {
                          navigate(safeNavTarget(item.link));
                          setOpen(false);
                        }
                      }}
                    >
                      <div className="text-sm font-medium truncate">{item.title}</div>
                      {item.message && (
                        <EscapedMessage
                          message={item.message}
                          isDark={isDark}
                          t={t}
                          className={`text-xs mt-0.5 wrap-anywhere ${isDark ? "text-gray-300" : "text-gray-600"}`}
                        />
                      )}
                      <div className="text-[10px] mt-1 text-gray-400">
                        {new Date(item.createdAt).toLocaleString()}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(item.id)}
                      className={`rounded-sm p-0.5 ${isDark ? "text-gray-500 hover:text-gray-300 hover:bg-gray-800" : "text-gray-400 hover:text-gray-700 hover:bg-gray-100"}`}
                      title={t("notifications.remove")}
                      aria-label={t("notifications.remove")}
                    >
                      <XMarkIcon className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
