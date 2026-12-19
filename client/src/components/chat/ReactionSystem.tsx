import React, { useState, useRef, useEffect } from "react";
import EmojiPicker, {
  EmojiClickData,
  Theme,
  Categories,
  SkinTonePickerLocation,
} from "emoji-picker-react";
import { FaceSmileIcon } from "@heroicons/react/24/outline";
import { useTheme } from "../../contexts/ThemeContext";
import { useLanguage } from "../../contexts/LanguageContext";

interface Reaction {
  emoji: string;
  count: number;
  users: string[];
  hasReacted: boolean; // Whether current user has reacted with this emoji
}

interface ReactionSystemProps {
  messageId: string;
  reactions?: Reaction[];
  onReact: (messageId: string, emoji: string) => void;
  currentUserId?: string;
  className?: string;
  /**
   * Whether the add-reaction button is a tab stop (tabIndex 0) or only
   * focusable by script (tabIndex -1). The message row passes true only while
   * focus is inside it; the button is revealed visually the same way either
   * way and stays in the accessibility tree. The existing reaction chips are
   * not affected.
   */
  tabbable?: boolean;
  /**
   * Extra controls that share the reaction row (the message actions). The row
   * wraps, so the actions, the chips and the add button never overflow on a
   * phone. Rendered once, first in the row, so the tab order stays actions,
   * chips, add button; the caller decides where it sits from md up (the row
   * itself does not position it).
   */
  actions?: React.ReactNode;
}

export const ReactionSystem: React.FC<ReactionSystemProps> = ({
  messageId,
  reactions = [],
  onReact,
  className = "",
  tabbable = true,
  actions,
}) => {
  const { theme } = useTheme();
  const { t } = useLanguage();
  const isDark = theme === "dark";
  const [showPicker, setShowPicker] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Close picker when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        pickerRef.current &&
        !pickerRef.current.contains(event.target as Node) &&
        buttonRef.current &&
        !buttonRef.current.contains(event.target as Node)
      ) {
        setShowPicker(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleEmojiClick = (emojiData: EmojiClickData) => {
    onReact(messageId, emojiData.emoji);
    setShowPicker(false);
  };

  const handleReactionClick = (emoji: string) => {
    onReact(messageId, emoji);
  };

  return (
    <div className={className}>
      {/* Existing reactions */}
      <div className="flex flex-wrap items-center gap-1 mb-1">
        {actions}
        {reactions.map((reaction) => (
          <button
            key={`${messageId}-${reaction.emoji}`}
            onClick={() => handleReactionClick(reaction.emoji)}
            className={`
              flex items-center gap-1 px-2 py-1 rounded-full text-xs
              transition-colors duration-200 hover:scale-105
              ${
                reaction.hasReacted
                  ? "bg-blue-600 text-white border border-blue-500/60"
                  : isDark
                    ? "bg-gray-700 text-gray-300 border border-gray-600/50 hover:bg-gray-600"
                    : "bg-gray-100 text-gray-700 border border-gray-300/60 hover:bg-gray-200"
              }
            `}
            title={`${(reaction.count === 1
              ? t("chat.reaction.tooltipOne")
              : t("chat.reaction.tooltipMany")
            )
              .replace("{emoji}", reaction.emoji)
              .replace("{count}", String(reaction.count))}${reaction.hasReacted ? ` ${t("chat.reaction.youToo")}` : ""}`}
          >
            <span className="text-base leading-none">{reaction.emoji}</span>
            <span className="font-medium">{reaction.count}</span>
          </button>
        ))}

        {/* Add reaction button */}
        <button
          ref={buttonRef}
          tabIndex={tabbable ? 0 : -1}
          data-tab-managed
          onClick={() => setShowPicker(!showPicker)}
          className={`
            p-1 rounded-full max-md:inline-flex max-md:min-h-11 max-md:min-w-11 max-md:items-center max-md:justify-center transition-colors duration-200
            opacity-0 group-hover:opacity-100 focus:opacity-100
            group-focus-within:opacity-100 [@media(hover:none)]:opacity-100
            ${
              isDark
                ? "text-gray-400 hover:text-gray-200 hover:bg-gray-700"
                : "text-gray-500 hover:text-gray-700 hover:bg-gray-200"
            }
          `}
          title={t("chat.reaction.add")}
          aria-label={t("chat.reaction.add")}
          aria-expanded={showPicker}
        >
          <FaceSmileIcon className="w-4 h-4" />
        </button>
      </div>

      {/* Emoji picker. Anchored to its own zero-height box below the row, not
          to the wrapper, so an absolutely placed control in the row above can
          use a farther ancestor as its containing block. */}
      <div className="relative h-0">
        {showPicker && (
          <div
            ref={pickerRef}
            className="absolute top-0 left-0 z-50 mt-1"
            style={{
              transform: "translateY(0)",
              maxWidth: "350px",
            }}
          >
            <EmojiPicker
              onEmojiClick={handleEmojiClick}
              theme={isDark ? Theme.DARK : Theme.LIGHT}
              width={300}
              height={400}
              searchDisabled={false}
              skinTonePickerLocation={SkinTonePickerLocation.SEARCH}
              previewConfig={{
                defaultEmoji: "1f60a",
                defaultCaption: "Choose your reaction",
                showPreview: true,
              }}
              lazyLoadEmojis={true}
              categories={[
                {
                  name: "Smileys and People",
                  category: Categories.SMILEYS_PEOPLE,
                },
                {
                  name: "Objects",
                  category: Categories.OBJECTS,
                },
                {
                  name: "Nature",
                  category: Categories.ANIMALS_NATURE,
                },
                {
                  name: "Food",
                  category: Categories.FOOD_DRINK,
                },
                {
                  name: "Activities",
                  category: Categories.ACTIVITIES,
                },
                {
                  name: "Travel",
                  category: Categories.TRAVEL_PLACES,
                },
                {
                  name: "Symbols",
                  category: Categories.SYMBOLS,
                },
              ]}
            />
          </div>
        )}
      </div>
    </div>
  );
};

// Utility function to aggregate reactions
export const aggregateReactions = (
  reactions: Array<{ emoji: string; userId: string }>,
  currentUserId?: string,
): Reaction[] => {
  const reactionMap = new Map<string, Reaction>();

  reactions.forEach(({ emoji, userId }) => {
    const existing = reactionMap.get(emoji);
    if (existing) {
      existing.count += 1;
      existing.users.push(userId);
      if (userId === currentUserId) {
        existing.hasReacted = true;
      }
    } else {
      reactionMap.set(emoji, {
        emoji,
        count: 1,
        users: [userId],
        hasReacted: userId === currentUserId,
      });
    }
  });

  return Array.from(reactionMap.values()).sort((a, b) => b.count - a.count);
};
