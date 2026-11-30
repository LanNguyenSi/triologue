import { create } from "zustand";
import { io, Socket } from "socket.io-client";
import toast from "react-hot-toast";
import { useChatStore } from "./chatStore";
import { useAuthStore } from "./authStore";
import { useNotificationStore } from "./notificationStore";
import { useThreadStore } from "./threadStore";

/** Longest server `error` message shown in a toast; the rest is cut. */
const ERROR_TOAST_MAX_LENGTH = 300;

interface IncomingMessage {
  id: string;
  threadId?: string | null;
  content?: string | null;
  sender?: {
    id: string;
    username: string;
    displayName: string;
    userType: string;
  } | null;
  createdAt?: string;
  timestamp?: string;
}

const toRoomLastMessage = (message: IncomingMessage) => ({
  id: message.id,
  content: String(message.content ?? "").slice(0, 200),
  sender: message.sender
    ? {
        id: message.sender.id,
        username: message.sender.username,
        displayName: message.sender.displayName,
        userType: message.sender.userType,
      }
    : null,
  timestamp: message.createdAt ?? message.timestamp ?? new Date().toISOString(),
});

interface TypingUser {
  username: string;
  userType: string;
}

/** Live status of an agent's session(s), pushed by the server as `agent:presence`. */
export interface AgentPresenceEvent {
  userId: string;
  status: "online" | "working" | "waiting_approval" | "error" | "offline";
  sessionId: string | null;
  host: string | null;
  project: string | null;
  detail: string | null;
  sessions: number;
  updatedAt: string;
  /** When the status lapses on the server; a live event past it is ignored. */
  expiresAt: string;
}

interface SocketState {
  socket: Socket | null;
  isConnected: boolean;
  typingUsers: TypingUser[];
  /** Latest `agent:presence` per agent user id, newest event wins. */
  agentPresence: Record<string, AgentPresenceEvent>;
  connect: () => void;
  disconnect: () => void;
  sendMessage: (roomId: string, content: string, threadId?: string) => boolean;
  startTyping: (roomId: string) => void;
  stopTyping: (roomId: string) => void;
  addReaction: (messageId: string, emoji: string) => void;
  joinRoom: (roomId: string) => void;
}

export const useSocketStore = create<SocketState>((set, get) => ({
  socket: null,
  isConnected: false,
  typingUsers: [],
  agentPresence: {},

  connect: () => {
    const existing = get().socket;
    if (existing?.connected) return;
    if (existing) existing.disconnect();

    const token = useAuthStore.getState().token;
    if (!token) return;

    const socket = io({
      path: "/socket.io",
      auth: { token },
      transports: ["websocket", "polling"],
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
    });

    socket.on("connect", () => {
      console.log("🔌 Connected to socket server");
      set({ isConnected: true });
      // Server auto-joins user to all their authorized rooms on socket connect
    });

    socket.on("disconnect", () => {
      console.log("❌ Disconnected from socket server");
      set({ isConnected: false, agentPresence: {} });
    });

    socket.on("connect_error", (error) => {
      console.error("🔴 Socket connection error:", error.message);
    });

    // The server answers a refused send or reaction on the `error` channel
    // with `{ message }` (socketService.ts). The payload comes from the
    // server and is treated as untrusted text, so it is shown as plain text,
    // not as markup, and capped; without a usable message the user still learns
    // the send did not happen. This only shows the reason: the draft a send
    // already cleared is not restored here.
    socket.on("error", (data: unknown) => {
      const serverMessage =
        data !== null &&
        typeof data === "object" &&
        typeof (data as { message?: unknown }).message === "string" &&
        (data as { message: string }).message.trim().length > 0
          ? (data as { message: string }).message.slice(0, ERROR_TOAST_MAX_LENGTH)
          : null;
      if (serverMessage) {
        toast.error(serverMessage, { id: `socket-error:${serverMessage}` });
        return;
      }
      const lang = localStorage.getItem("triologue_language") || "de";
      toast.error(
        lang === "de"
          ? "Nachricht konnte nicht gesendet werden."
          : "Message could not be sent.",
        { id: "socket-error:fallback" },
      );
    });

    socket.on("message:new", (message) => {
      console.log("📨 New message received:", message);
      const state = useChatStore.getState();
      // A thread reply is not the room's latest message and is not unread in
      // the room list: the threads list carries it.
      if (!message.threadId) {
        state.setRoomLastMessage(message.roomId, toRoomLastMessage(message));
      }
      const currentUser = useAuthStore.getState().user;
      const activeRoomId = state.currentRoom?.id ?? state.currentRoomId;
      const isOwnMessage = currentUser && message.senderId === currentUser.id;
      const pathname = window.location.pathname;
      const roomRouteMatch = pathname.match(/^\/room\/([^/]+)/);
      const visibleRoomId = roomRouteMatch?.[1] ?? null;
      const isViewingSameRoom = visibleRoomId !== null && visibleRoomId === message.roomId;
      if (activeRoomId && message.roomId === activeRoomId) {
        // addMessage keeps a thread reply out of the room list; the reply
        // goes to the thread panel and the threads list instead.
        state.addMessage(message);
        if (message.threadId) useThreadStore.getState().applyReply(message);
      }
      // Increment unread for messages from others only when room is not currently open.
      if (message.roomId && !message.threadId && !isOwnMessage && !isViewingSameRoom) {
        state.incrementUnread(message.roomId);
      }
      // Browser notification when tab is hidden
      if (document.hidden && Notification.permission === 'granted' && message.sender?.username) {
        new Notification(`${message.sender.displayName || message.sender.username}`, {
          body: message.content?.substring(0, 120) || '',
          tag: message.id,
          icon: '/favicon.svg',
        });
      }
    });

    socket.on("message:created", (message) => {
      console.log("✅ Message created:", message);
      const state = useChatStore.getState();
      // A thread reply is not the room's latest message and is not unread in
      // the room list: the threads list carries it.
      if (!message.threadId) {
        state.setRoomLastMessage(message.roomId, toRoomLastMessage(message));
      }
      const currentUser = useAuthStore.getState().user;
      const activeRoomId = state.currentRoom?.id ?? state.currentRoomId;
      const isOwnMessage = currentUser && message.senderId === currentUser.id;
      const pathname = window.location.pathname;
      const roomRouteMatch = pathname.match(/^\/room\/([^/]+)/);
      const visibleRoomId = roomRouteMatch?.[1] ?? null;
      const isViewingSameRoom = visibleRoomId !== null && visibleRoomId === message.roomId;
      if (activeRoomId && message.roomId === activeRoomId) {
        state.addMessage(message);
        if (message.threadId) useThreadStore.getState().applyReply(message);
      }
      if (message.roomId && !message.threadId && !isOwnMessage && !isViewingSameRoom) {
        state.incrementUnread(message.roomId);
      }
    });

    // Reactions
    socket.on(
      "reaction:added",
      (data: {
        messageId: string;
        emoji?: string;
        userId?: string;
        reaction?: { emoji?: string; userId?: string };
      }) => {
        console.log("👍 Reaction added:", data);
        const emoji = data.emoji ?? data.reaction?.emoji;
        const userId = data.userId ?? data.reaction?.userId;
        if (!emoji || !userId) return;
        useChatStore.getState().addReaction(data.messageId, { emoji, userId });
      },
    );

    socket.on(
      "reaction:removed",
      (data: { messageId: string; emoji: string; userId: string }) => {
        console.log("👎 Reaction removed:", data);
        useChatStore
          .getState()
          .removeReaction(data.messageId, data.emoji, data.userId);
      },
    );

    socket.on(
      "message:deleted",
      (data: { messageId: string; roomId: string }) => {
        console.log("🗑️ Message deleted:", data);
        useChatStore.getState().deleteMessage(data.messageId);
        useThreadStore.getState().removeReply(data.messageId);
      },
    );

    socket.on("thread:created", (thread) => {
      if (!thread || typeof thread.id !== "string") return;
      useThreadStore.getState().applyThreadCreated(thread);
    });

    socket.on(
      "message:pinned",
      (data: { messageId: string; roomId: string; pinnedAt: string; pinnedBy: { id: string; username: string; displayName: string } }) => {
        console.log("📌 Message pinned:", data);
        useChatStore.getState().pinMessage(data.messageId, data.pinnedAt, data.pinnedBy);
      },
    );

    socket.on(
      "message:unpinned",
      (data: { messageId: string; roomId: string }) => {
        console.log("📌 Message unpinned:", data);
        useChatStore.getState().unpinMessage(data.messageId);
      },
    );

    socket.on("typing:update", (data) => {
      set((state) => {
        const otherUsers = state.typingUsers.filter(
          (u) => u.username !== data.username,
        );
        return {
          typingUsers: data.isTyping ? [...otherUsers, data] : otherUsers,
        };
      });
    });

    socket.on("agent:presence", (event: AgentPresenceEvent) => {
      if (!event || typeof event.userId !== "string") return;
      set((state) => ({
        agentPresence: { ...state.agentPresence, [event.userId]: event },
      }));
    });

    socket.on("inbox:new", (item) => {
      useNotificationStore.getState().upsertServerItem(item);
    });

    socket.on("mention:warning", (data) => {
      const lang = localStorage.getItem("triologue_language") || "de";
      let msg: string;
      let style: React.CSSProperties;

      if (data.type === 'limit_reached') {
        msg = lang === 'de'
          ? `⚠️ Tägliches Erwähnungslimit erreicht (${data.current}/${data.limit}). Reset um Mitternacht UTC.`
          : `⚠️ Daily mention limit reached (${data.current}/${data.limit}). Resets at midnight UTC.`;
        style = { background: '#fecaca', color: '#991b1b', fontWeight: 600 };
      } else if (data.type === 'threshold') {
        msg = lang === 'de'
          ? `ℹ️ Noch ${data.remaining} Erwähnungen heute übrig (${data.current}/${data.limit}).`
          : `ℹ️ ${data.remaining} mentions remaining today (${data.current}/${data.limit}).`;
        style = { background: '#fef3c7', color: '#92400e', fontWeight: 500 };
      } else {
        msg = data.message;
        style = { background: '#fef3c7', color: '#92400e', fontWeight: 500 };
      }

      toast(msg, { icon: '⚠️', duration: 6000, style });
    });

    socket.on("agent:warning", (data) => {
      const lang = localStorage.getItem("triologue_language") || "de";
      let msg: string;
      let icon = "ℹ️";
      let style: React.CSSProperties = { background: "#f3f4f6", color: "#1f2937", fontWeight: 500 };

      if (data?.type === "suspended") {
        msg = lang === "de"
          ? `⏸️ Agent @${data.mentionKey} wurde suspendiert und antwortet nicht mehr.`
          : `⏸️ Agent @${data.mentionKey} was suspended and will no longer respond.`;
        icon = "⏸️";
        style = { background: "#fef3c7", color: "#92400e", fontWeight: 600 };
      } else if (data?.type === "activated") {
        msg = lang === "de"
          ? `✅ Agent @${data.mentionKey} wurde aktiviert und kann wieder antworten.`
          : `✅ Agent @${data.mentionKey} was activated and can respond again.`;
        icon = "✅";
        style = { background: "#dcfce7", color: "#166534", fontWeight: 600 };
      } else {
        msg = lang === "de"
          ? "Agent-Status wurde aktualisiert."
          : "Agent status was updated.";
      }

      toast(msg, { icon, duration: 5000, style });
    });

    set({ socket });
  },

  disconnect: () => {
    const { socket } = get();
    if (socket) {
      socket.disconnect();
      set({ socket: null, isConnected: false, typingUsers: [], agentPresence: {} });
    }
  },

  sendMessage: (roomId: string, content: string, threadId?: string) => {
    const { socket } = get();
    if (socket?.connected) {
      socket.emit(
        "message:send",
        threadId ? { roomId, content, threadId } : { roomId, content },
      );
      return true;
    }
    return false;
  },

  startTyping: (roomId: string) => {
    const { socket } = get();
    if (socket && socket.connected) {
      socket.emit("typing:start", { roomId });
    }
  },

  stopTyping: (roomId: string) => {
    const { socket } = get();
    if (socket && socket.connected) {
      socket.emit("typing:stop", { roomId });
    }
  },

  addReaction: (messageId: string, emoji: string) => {
    const { socket } = get();
    if (socket && socket.connected) {
      socket.emit("reaction:add", { messageId, emoji });
    }
  },

  joinRoom: (roomId: string) => {
    const { socket } = get();
    if (socket && socket.connected) {
      socket.emit("room:join", { roomId });
    }
  },
}));
