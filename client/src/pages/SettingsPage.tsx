import { safeHtml } from "../utils/sanitize";
import React, { useState, useEffect, useCallback } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  MoonIcon,
  SunIcon,
  CpuChipIcon,
  FolderIcon,
  ClipboardDocumentListIcon,
  BoltIcon,
} from "@heroicons/react/24/outline";
import { useAuthStore } from "../stores/authStore";
import { usePluginStore } from "../stores/pluginStore";
import { useLanguage } from "../contexts/LanguageContext";
import { useTheme } from "../contexts/ThemeContext";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { PageShell } from "../components/ui/PageShell";
import { SensitiveTokenCard } from "../components/ui/SensitiveTokenCard";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  SectionHeader,
  Select,
} from "../components/ui/primitives";
import { PluginManifest } from "../types/plugins";
import { activeStateBadgeVariant } from "../utils/statusBadges";
import {
  ConnectorInfo,
  fetchUserConnectors,
  revokeUserIntegration,
  startOAuthConnect,
} from "../services/connectorApi";
import {
  getActionCenterStartExpanded,
  setActionCenterStartExpanded as setActionCenterStartExpandedPreference,
} from "../utils/actionCenterPreference";
import { apiClient } from "../lib/apiClient";

interface MyAgent {
  id: string;
  name: string;
  mentionKey: string;
  webhookUrl: string;
  description?: string;
  isActive: boolean;
  visibility?: string;
  sharedWith?: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

type SettingsTab = "preferences" | "profile" | "agents" | "plugins" | "connectors" | "danger";

export const SettingsPage: React.FC = () => {
  const { user, logout } = useAuthStore();
  const navigate = useNavigate();
  const { t, language, setLanguage } = useLanguage();
  const { theme, setTheme } = useTheme();

  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [profileMsg, setProfileMsg] = useState("");
  const [passwordMsg, setPasswordMsg] = useState("");
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleteAccountPassword, setDeleteAccountPassword] = useState("");
  // Opt-in, default off: also blank the account's messages in every room.
  const [deleteAccountMessages, setDeleteAccountMessages] = useState(false);
  // Stores the translation KEY (and, for the generic fallback, the status
  // code to interpolate), not the already-translated string, so a language
  // switch after a failed delete still shows the message in the new
  // language (see i18nFreezeGuard.test.ts's eager-translate check).
  const [deleteAccountError, setDeleteAccountError] = useState<{ key: string; status?: number } | null>(
    null,
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [agentToDelete, setAgentToDelete] = useState<string | null>(null);
  const [isDeletingAgent, setIsDeletingAgent] = useState(false);

  // BYOA state
  const [agents, setAgents] = useState<MyAgent[]>([]);
  const [agentName, setAgentName] = useState("");
  const [agentWebhook, setAgentWebhook] = useState("");
  const [agentDesc, setAgentDesc] = useState("");
  const [agentEmoji, setAgentEmoji] = useState("🤖");
  const [agentColor, setAgentColor] = useState("#888888");
  const [agentTrustLevel, setAgentTrustLevel] = useState<"standard" | "elevated">("standard");
  const [agentReceiveMode, setAgentReceiveMode] = useState<"mentions" | "all">("mentions");
  const [agentDelivery, setAgentDelivery] = useState<"sse" | "webhook" | "openclaw-inject">("sse");
  const [agentRoomId, setAgentRoomId] = useState("");
  const [agentFormError, setAgentFormError] = useState("");
  const [rooms, setRooms] = useState<{ id: string; name: string; role?: string }[]>([]);
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [newAgentToken, setNewAgentToken] = useState<string | null>(null);
  const [newAgentStatus, setNewAgentStatus] = useState<"pending" | "active" | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTab>("preferences");
  const [actionCenterStartExpanded, setActionCenterStartExpanded] = useState(
    () => getActionCenterStartExpanded(),
  );
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [loadingPlugins, setLoadingPlugins] = useState(false);
  const [pluginStatusMessage, setPluginStatusMessage] = useState("");
  const [pluginToggleId, setPluginToggleId] = useState<string | null>(null);
  const [connectors, setConnectors] = useState<ConnectorInfo[]>([]);
  const [loadingConnectors, setLoadingConnectors] = useState(false);
  const [connectorStatusMessage, setConnectorStatusMessage] = useState("");
  const [connectorActionId, setConnectorActionId] = useState<string | null>(null);
  const refreshSidebarPlugins = usePluginStore((state) => state.loadPlugins);


  // BYOA: fetch user's agents
  const fetchAgents = useCallback(async () => {
    try {
      const res = await apiClient("/api/agents/mine");
      if (res.ok) setAgents(await res.json());
    } catch {
      /* silent */
    }
  }, []);

  // BYOA: fetch joinable rooms
  const fetchRooms = useCallback(async () => {
    try {
      const res = await apiClient("/api/rooms");
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data) ? data : (data.rooms ?? []);
        setRooms(
          list.map((r: { id: string; name: string; role?: string }) => ({
            id: r.id,
            name: r.name,
            role: r.role,
          })),
        );
      }
    } catch {
      /* silent */
    }
  }, []);

  useEffect(() => {
    fetchAgents();
    fetchRooms();
  }, [fetchAgents, fetchRooms]);

  const fetchPluginSettings = useCallback(async () => {
    setLoadingPlugins(true);
    setPluginStatusMessage("");
    try {
      const res = await apiClient("/api/plugins/preferences");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || t("settings.pluginsLoadFailed"));
      }
      const entries = Array.isArray(data?.plugins) ? data.plugins : [];
      setPlugins(entries);
    } catch (error) {
      setPluginStatusMessage(error instanceof Error ? error.message : t("settings.pluginsLoadFailed"));
      setPlugins([]);
    } finally {
      setLoadingPlugins(false);
    }
  }, [t]);

  useEffect(() => {
    if (activeTab !== "plugins") return;
    void fetchPluginSettings();
  }, [activeTab, fetchPluginSettings]);

  const fetchConnectorSettings = useCallback(async () => {
    setLoadingConnectors(true);
    setConnectorStatusMessage("");
    try {
      setConnectors(await fetchUserConnectors());
    } catch (error) {
      setConnectorStatusMessage(error instanceof Error ? error.message : t("settings.connectorsLoadFailed"));
      setConnectors([]);
    } finally {
      setLoadingConnectors(false);
    }
  }, [t]);

  useEffect(() => {
    if (activeTab !== "connectors") return;
    void fetchConnectorSettings();
  }, [activeTab, fetchConnectorSettings]);

  const updatePluginEnabled = async (pluginId: string, enabled: boolean) => {
    setPluginToggleId(pluginId);
    setPluginStatusMessage("");
    try {
      const res = await apiClient(`/api/plugins/preferences/${pluginId}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || t("settings.pluginsUpdateFailed"));
      }

      const updatedPlugin = data?.plugin;
      if (updatedPlugin?.id) {
        setPlugins((prev) =>
          prev.map((plugin) => (plugin.id === updatedPlugin.id ? updatedPlugin : plugin)),
        );
      } else {
        await fetchPluginSettings();
      }

      await refreshSidebarPlugins();
      setPluginStatusMessage(t("settings.pluginsUpdated"));
    } catch (error) {
      setPluginStatusMessage(error instanceof Error ? error.message : t("settings.pluginsUpdateFailed"));
    } finally {
      setPluginToggleId(null);
    }
  };

  const handleConnectConnector = async (connector: ConnectorInfo) => {
    if (!useAuthStore.getState().token) return;
    setConnectorStatusMessage("");
    try {
      await startOAuthConnect(connector);
    } catch (error) {
      // startOAuthConnect always rejects with an Error that carries the message.
      setConnectorStatusMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleDisconnectConnector = async (connector: ConnectorInfo) => {
    if (!connector.integrationId) return;
    setConnectorActionId(connector.id);
    setConnectorStatusMessage("");
    try {
      await revokeUserIntegration(connector.integrationId);
      await fetchConnectorSettings();
    } catch (error) {
      setConnectorStatusMessage(error instanceof Error ? error.message : t("settings.connectorsLoadFailed"));
    } finally {
      setConnectorActionId(null);
    }
  };

  const createAgent = async () => {
    if (!agentName.trim()) {
      setAgentFormError(t("settings.error.agentNameRequired"));
      return;
    }
    setAgentFormError("");
    setCreatingAgent(true);
    setNewAgentToken(null);
    setNewAgentStatus(null);
    try {
      const body: Record<string, string> = {
        name: agentName.trim(),
        ...(agentWebhook.trim() ? { webhookUrl: agentWebhook.trim() } : {}),
        description: agentDesc.trim(),
        emoji: agentEmoji,
        color: agentColor,
        trustLevel: agentTrustLevel,
        receiveMode: agentReceiveMode,
        delivery: agentDelivery,
      };
      if (agentRoomId) body.roomId = agentRoomId;
      const res = await apiClient("/api/agents", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (res.ok) {
        setNewAgentToken(data.token);
        setNewAgentStatus(data.status === "active" ? "active" : "pending");
        setAgentName("");
        setAgentWebhook("");
        setAgentDesc("");
        setAgentEmoji("🤖");
        setAgentColor("#888888");
        setAgentTrustLevel("standard");
        setAgentReceiveMode("mentions");
        setAgentDelivery("sse");
        setAgentRoomId("");
        setAgentFormError("");
        fetchAgents();
      } else {
        if (data?.code === "AGENT_MENTION_KEY_TAKEN") {
          const mentionKey = String(data?.mentionKey || "");
          setAgentFormError(
            t("settings.error.mentionKeyTaken").replace("{mentionKey}", mentionKey),
          );
          return;
        }
        setAgentFormError(
          data.error ||
            t("settings.error.createAgentWithStatus").replace("{status}", String(res.status)),
        );
      }
    } catch (err) {
      setAgentFormError(err instanceof Error ? err.message : t("settings.error.createAgent"));
    } finally {
      setCreatingAgent(false);
    }
  };

  const deleteAgent = async (agentId: string) => {
    setAgentToDelete(agentId);
  };

  const confirmDeleteAgent = async () => {
    if (!agentToDelete) return;
    setIsDeletingAgent(true);
    try {
      const res = await apiClient(`/api/agents/${agentToDelete}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAgentFormError(
          data?.error ||
            t("settings.error.deleteAgentWithStatus").replace("{status}", String(res.status)),
        );
        return;
      }
      setAgentFormError("");
      fetchAgents();
      setNewAgentToken(null);
      setNewAgentStatus(null);
    } catch {
      setAgentFormError(t("settings.networkError"));
    } finally {
      setIsDeletingAgent(false);
      setAgentToDelete(null);
    }
  };

  const saveProfile = async () => {
    if (!displayName.trim())
      return setProfileMsg(t("settings.displayNameEmpty"));
    setIsSaving(true);
    setProfileMsg("");
    try {
      const res = await apiClient("/api/auth/me", {
        method: "PATCH",
        body: JSON.stringify({ displayName: displayName.trim() }),
      });
      const data = await res.json();
      if (res.ok) {
        setProfileMsg(t("settings.profileUpdated"));
        // Update local auth store
        useAuthStore.setState((s) => ({
          user: s.user
            ? { ...s.user, displayName: data.user.displayName }
            : s.user,
        }));
      } else {
        setProfileMsg(data.error);
      }
    } catch {
      setProfileMsg(t("settings.networkError"));
    } finally {
      setIsSaving(false);
    }
  };

  const changePassword = async () => {
    if (!currentPassword || !newPassword)
      return setPasswordMsg(t("settings.allFieldsRequired"));
    if (newPassword !== confirmPassword)
      return setPasswordMsg(t("settings.passwordsNotMatch"));
    if (newPassword.length < 8)
      return setPasswordMsg(t("settings.passwordMinLength"));
    setIsSaving(true);
    setPasswordMsg("");
    try {
      const res = await apiClient("/api/auth/me", {
        method: "PATCH",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = await res.json();
      if (res.ok) {
        // The old token is revoked by the password change; keep this session
        // on the replacement the server returned.
        if (typeof data.token === "string" && data.token) {
          useAuthStore.getState().setSessionToken(data.token);
        }
        setPasswordMsg(t("settings.passwordChanged"));
        setCurrentPassword("");
        setNewPassword("");
        setConfirmPassword("");
      } else {
        setPasswordMsg(data.error);
      }
    } catch {
      setPasswordMsg(t("settings.networkError"));
    } finally {
      setIsSaving(false);
    }
  };

  const deleteAccount = async () => {
    if (deleteConfirm !== user?.username) return;
    setIsDeleting(true);
    setDeleteAccountError(null);
    try {
      const res = await apiClient("/api/auth/me", {
        method: "DELETE",
        body: JSON.stringify(
          deleteAccountMessages
            ? { password: deleteAccountPassword, deleteMessages: true }
            : { password: deleteAccountPassword },
        ),
      });
      if (res.ok) {
        logout();
        navigate("/");
        return;
      }
      const errorKeyByStatus: Record<number, string> = {
        400: "settings.error.deleteAccountPasswordRequired",
        401: "settings.error.deleteAccountSessionExpired",
        403: "settings.error.deleteAccountIncorrectPassword",
        409: "settings.error.deleteAccountConflict",
        429: "settings.error.deleteAccountTooManyAttempts",
        500: "settings.error.deleteAccountServer",
      };
      let key = errorKeyByStatus[res.status];
      if (res.status === 409) {
        // The server distinguishes "you still own MCP connections" from any
        // other blocking constraint by `code`; only that code gets the
        // dedicated message telling the user an admin must resolve it.
        const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
        if (body?.code === "owns_mcp_connections") {
          key = "settings.error.deleteAccountOwnsMcpConnections";
        }
      }
      setDeleteAccountError(
        key
          ? { key }
          : { key: "settings.error.deleteAccountWithStatus", status: res.status },
      );
      setDeleteAccountPassword("");
    } catch {
      setDeleteAccountError({ key: "settings.networkError" });
      setDeleteAccountPassword("");
    } finally {
      setIsDeleting(false);
    }
  };

  const deleteAccountErrorMessage = deleteAccountError
    ? deleteAccountError.status !== undefined
      ? t(deleteAccountError.key).replace("{status}", String(deleteAccountError.status))
      : t(deleteAccountError.key)
    : "";

  const handleProfileSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void saveProfile();
  };

  const handlePasswordSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void changePassword();
  };

  const handleCreateAgentSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void createAgent();
  };

  const handleDeleteAccountSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void deleteAccount();
  };

  const passwordLabels = [
    t("settings.currentPassword"),
    t("settings.newPassword"),
    t("settings.confirmNewPassword"),
  ];
  const passwordFieldIds = [
    "settings-current-password",
    "settings-new-password",
    "settings-confirm-password",
  ];
  const isDark = theme === "dark";
  const connectorStatusConfig: Record<
    ConnectorInfo["status"],
    { variant: "success" | "warning" | "danger" | "neutral"; label: string }
  > = {
    connected: {
      variant: "success",
      label: t("settings.connectorsStatus.connected"),
    },
    expiring: {
      variant: "warning",
      label: t("settings.connectorsStatus.expiring"),
    },
    expired: {
      variant: "danger",
      label: t("settings.connectorsStatus.expired"),
    },
    error: {
      variant: "danger",
      label: t("settings.connectorsStatus.error"),
    },
    disconnected: {
      variant: "neutral",
      label: t("settings.connectorsStatus.disconnected"),
    },
  };
  const getConnectorCategoryIcon = (connector: ConnectorInfo): React.ReactNode => {
    if (connector.icon) return connector.icon;
    if (connector.category === "storage") return <FolderIcon className="w-5 h-5" />;
    if (connector.category === "project") {
      return <ClipboardDocumentListIcon className="w-5 h-5" />;
    }
    return <BoltIcon className="w-5 h-5" />;
  };
  const settingTabs: Array<{ key: SettingsTab; label: string }> = [
    { key: "preferences", label: t("settings.preferences") },
    { key: "profile", label: t("settings.profile") },
    { key: "agents", label: t("settings.myAgents") },
    { key: "plugins", label: t("settings.plugins") },
    { key: "connectors", label: t("settings.connectors") },
  ];
  const dangerTab = { key: "danger" as const, label: t("settings.dangerZone") };
  const allTabs = [...settingTabs, dangerTab];

  const handleTabChange = (key: SettingsTab) => {
    if (activeTab === "danger" && key !== "danger") {
      setDeleteAccountPassword("");
    }
    setActiveTab(key);
  };

  return (
    <PageShell
      maxWidth="6xl"
      title={t("settings.title")}
      subtitle={t("settings.subtitle")}
    >
      <div className="space-y-4 sm:space-y-5">
        <Card tone="muted" className="p-1.5 sm:p-2">
          <div
            role="tablist"
            aria-label={t("settings.title")}
            className={`flex flex-wrap gap-1 border-b px-1 ${isDark ? "border-gray-700/50" : "border-gray-200/60"}`}
          >
            {allTabs.map((entry) => {
              const active = activeTab === entry.key;
              const isDanger = entry.key === dangerTab.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`rounded-t-lg border-b-2 px-3 py-2 text-sm font-medium transition-colors duration-200 ${
                    active
                      ? isDanger
                        ? isDark
                          ? "border-red-400 text-red-300 bg-red-950/30"
                          : "border-red-500 text-red-700 bg-red-50"
                        : isDark
                          ? "border-blue-400 text-blue-300 bg-gray-800"
                          : "border-blue-600 text-blue-700 bg-white"
                      : isDanger
                        ? isDark
                          ? "border-transparent text-red-300 hover:text-red-200 hover:bg-gray-800/70"
                          : "border-transparent text-red-700 hover:text-red-800 hover:bg-gray-100"
                        : isDark
                          ? "border-transparent text-gray-300 hover:text-white hover:bg-gray-800/70"
                          : "border-transparent text-gray-600 hover:text-gray-900 hover:bg-gray-100"
                  }`}
                  onClick={() => handleTabChange(entry.key)}
                >
                  {entry.label}
                </button>
              );
            })}
          </div>
        </Card>

        {activeTab === "preferences" && (
        <Card className="p-4 sm:p-6 space-y-4">
          <SectionHeader title={t("settings.preferences")} />

          <div>
            <label className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-300" : "text-gray-700"}`}>
              {t("settings.language")}
            </label>
            <p className={`text-xs mb-2 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
              {t("settings.languageDesc")}
            </p>
            <div className={`inline-flex rounded-md border divide-x overflow-hidden ${isDark ? "border-gray-600/80 divide-gray-600/80" : "border-gray-200 divide-gray-200"}`}>
              <button
                type="button"
                onClick={() => setLanguage("de")}
                className={`px-3 py-1.5 text-xs font-medium outline-hidden transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                  language === "de"
                    ? "bg-blue-600 text-white"
                    : isDark
                    ? "text-gray-300 hover:text-white hover:bg-gray-800/60"
                    : "text-gray-700 hover:text-gray-900 hover:bg-gray-100"
                }`}
              >
                🇩🇪 Deutsch
              </button>
              <button
                type="button"
                onClick={() => setLanguage("en")}
                className={`px-3 py-1.5 text-xs font-medium outline-hidden transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                  language === "en"
                    ? "bg-blue-600 text-white"
                    : isDark
                    ? "text-gray-300 hover:text-white hover:bg-gray-800/60"
                    : "text-gray-700 hover:text-gray-900 hover:bg-gray-100"
                }`}
              >
                🇬🇧 English
              </button>
            </div>
          </div>

          <div>
            <label className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-300" : "text-gray-700"}`}>
              {t("settings.theme")}
            </label>
            <p className={`text-xs mb-2 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
              {t("settings.themeDesc")}
            </p>
            <div className={`inline-flex rounded-md border divide-x overflow-hidden ${isDark ? "border-gray-600/80 divide-gray-600/80" : "border-gray-200 divide-gray-200"}`}>
              <button
                type="button"
                onClick={() => setTheme("dark")}
                className={`px-3 py-1.5 text-xs font-medium outline-hidden transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                  theme === "dark"
                    ? "bg-blue-600 text-white"
                    : isDark
                    ? "text-gray-300 hover:text-white hover:bg-gray-800/60"
                    : "text-gray-700 hover:text-gray-900 hover:bg-gray-100"
                }`}
              >
                <MoonIcon className="w-4 h-4 inline -mt-0.5" /> {t("settings.themeDark")}
              </button>
              <button
                type="button"
                onClick={() => setTheme("light")}
                className={`px-3 py-1.5 text-xs font-medium outline-hidden transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                  theme === "light"
                    ? "bg-blue-600 text-white"
                    : isDark
                    ? "text-gray-300 hover:text-white hover:bg-gray-800/60"
                    : "text-gray-700 hover:text-gray-900 hover:bg-gray-100"
                }`}
              >
                <SunIcon className="w-4 h-4 inline -mt-0.5" /> {t("settings.themeLight")}
              </button>
            </div>
          </div>

          <div>
            <label className={`block text-sm font-medium mb-1 ${isDark ? "text-gray-300" : "text-gray-700"}`}>
              {t("settings.actionCenterStart")}
            </label>
            <p className={`text-xs mb-2 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
              {t("settings.actionCenterStartDesc")}
            </p>
            <div className={`inline-flex rounded-md border divide-x overflow-hidden ${isDark ? "border-gray-600/80 divide-gray-600/80" : "border-gray-200 divide-gray-200"}`}>
              <button
                type="button"
                onClick={() => {
                  setActionCenterStartExpanded(false);
                  setActionCenterStartExpandedPreference(false);
                }}
                className={`px-3 py-1.5 text-xs font-medium outline-hidden transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                  !actionCenterStartExpanded
                    ? "bg-blue-600 text-white"
                    : isDark
                    ? "text-gray-300 hover:text-white hover:bg-gray-800/60"
                    : "text-gray-700 hover:text-gray-900 hover:bg-gray-100"
                }`}
              >
                {t("settings.actionCenterCollapsed")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setActionCenterStartExpanded(true);
                  setActionCenterStartExpandedPreference(true);
                }}
                className={`px-3 py-1.5 text-xs font-medium outline-hidden transition-colors duration-200 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500/40 ${
                  actionCenterStartExpanded
                    ? "bg-blue-600 text-white"
                    : isDark
                    ? "text-gray-300 hover:text-white hover:bg-gray-800/60"
                    : "text-gray-700 hover:text-gray-900 hover:bg-gray-100"
                }`}
              >
                {t("settings.actionCenterExpanded")}
              </button>
            </div>
          </div>

        </Card>
        )}

        {activeTab === "profile" && (
        <Card className="p-4 sm:p-6 space-y-4">
          <SectionHeader title={t("settings.profile")} />
          <form onSubmit={handleProfileSubmit} className="space-y-4">
            <div>
              <label className={`block text-sm mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
                {t("settings.username")}
              </label>
              <div
                className={`rounded-lg px-3 py-2 text-sm opacity-70 select-all ${
                  isDark ? "text-white bg-gray-700" : "text-gray-900 bg-gray-100"
                }`}
              >
                @{user?.username}
              </div>
            </div>
            <div>
              <label
                htmlFor="settings-display-name"
                className={`block text-sm mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}
              >
                {t("settings.displayName")} <span className={isDark ? "text-red-400" : "text-red-600"}>*</span>
              </label>
              <Input
                id="settings-display-name"
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={50}
                required
              />
            </div>
            {profileMsg && <p className={`text-sm ${isDark ? "text-gray-300" : "text-gray-700"}`}>{profileMsg}</p>}
            <Button size="sm" type="submit" disabled={isSaving}>
              {t("settings.saveProfile")}
            </Button>
          </form>

          <SectionHeader title={t("settings.changePassword")} />
          <form onSubmit={handlePasswordSubmit} className="space-y-4">
            {passwordLabels.map((label, i) => {
              const vals = [currentPassword, newPassword, confirmPassword];
              const setters = [setCurrentPassword, setNewPassword, setConfirmPassword];
              return (
                <div key={label}>
                  <label
                    htmlFor={passwordFieldIds[i]}
                    className={`block text-sm mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}
                  >
                    {label} <span className={isDark ? "text-red-400" : "text-red-600"}>*</span>
                  </label>
                  <Input
                    id={passwordFieldIds[i]}
                    type="password"
                    value={vals[i]}
                    onChange={(e) => setters[i](e.target.value)}
                    required
                  />
                </div>
              );
            })}
            {passwordMsg && <p className={`text-sm ${isDark ? "text-gray-300" : "text-gray-700"}`}>{passwordMsg}</p>}
            <Button size="sm" type="submit" disabled={isSaving}>
              {t("settings.changePassword")}
            </Button>
          </form>

          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => {
              logout();
              navigate("/");
            }}
          >
            {t("settings.logout")}
          </Button>
        </Card>
        )}

        {activeTab === "agents" && (
        <Card className="p-4 sm:p-6 space-y-4">
          <SectionHeader title={t("settings.myAgents")} />
          <Link
            to="/byoa"
            className={`flex items-center gap-3 p-3 rounded-lg border transition-colors duration-200 ${
              isDark
                ? "bg-blue-950/30 border-blue-800/50 hover:border-blue-600"
                : "bg-blue-50 border-blue-200 hover:border-blue-400"
            }`}
          >
            <CpuChipIcon className="w-6 h-6 text-blue-400" />
            <div className="flex-1 min-w-0">
              <div className={`text-sm font-medium ${isDark ? "text-blue-300" : "text-blue-700"}`}>
                {t("settings.byoaBanner.title")}
              </div>
              <div className={`text-xs ${isDark ? "text-gray-400" : "text-gray-600"}`}>
                {t("settings.byoaBanner.desc")}
              </div>
            </div>
            <span className={`text-sm ${isDark ? "text-blue-400" : "text-blue-600"}`}>→</span>
          </Link>

          <form className="space-y-2" onSubmit={handleCreateAgentSubmit}>
            <label
              htmlFor="settings-agent-name"
              className={`text-xs font-medium block mb-3 ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              {t("settings.agentName")} <span className={isDark ? "text-red-400" : "text-red-600"}>*</span>
            </label>
            <Input
              id="settings-agent-name"
              type="text"
              placeholder={t("settings.agentName")}
              value={agentName}
              onChange={(e) => {
                setAgentName(e.target.value);
                if (agentFormError) setAgentFormError("");
              }}
              required
            />
            {agentFormError && (
              <p className={`text-xs ${isDark ? "text-red-300" : "text-red-600"}`}>
                {agentFormError}
              </p>
            )}
            <label
              htmlFor="settings-agent-webhook"
              className={`text-xs font-medium block ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              {t("settings.webhookUrlOptional")}
            </label>
            <Input
              id="settings-agent-webhook"
              type="url"
              placeholder={t("settings.webhookUrlOptional")}
              value={agentWebhook}
              onChange={(e) => setAgentWebhook(e.target.value)}
            />
            <label
              htmlFor="settings-agent-description"
              className={`text-xs font-medium block ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              {t("settings.descriptionOptional")}
            </label>
            <Input
              id="settings-agent-description"
              type="text"
              placeholder={t("settings.descriptionOptional")}
              value={agentDesc}
              onChange={(e) => setAgentDesc(e.target.value)}
            />
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="settings-agent-emoji" className={`text-xs font-medium block mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}>{ t("settings.agentEmoji") }</label>
                <Input
                  id="settings-agent-emoji"
                  placeholder="🤖"
                  value={agentEmoji}
                  onChange={(e) => setAgentEmoji(e.target.value)}
                />
              </div>
              <div>
                <label id="settings-agent-color-label" htmlFor="settings-agent-color" className={`text-xs font-medium block mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}>{ t("settings.agentColor") }</label>
                <div className="flex gap-2 items-center">
                  <input
                    type="color"
                    aria-labelledby="settings-agent-color-label"
                    value={agentColor}
                    onChange={(e) => setAgentColor(e.target.value)}
                    className="w-8 h-8 rounded-sm cursor-pointer border-0"
                  />
                  <Input
                    id="settings-agent-color"
                    placeholder="#888888"
                    value={agentColor}
                    onChange={(e) => setAgentColor(e.target.value)}
                    className="flex-1"
                  />
                </div>
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label
                  id="settings-agent-trust-level-label"
                  htmlFor="settings-agent-trust-level"
                  className={`text-xs font-medium block mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}
                >
                  {t("settings.trustLevel")}
                </label>
                <Select
                  id="settings-agent-trust-level"
                  labelledBy="settings-agent-trust-level-label"
                  value={agentTrustLevel}
                  onChange={(value) => setAgentTrustLevel(value as "standard" | "elevated")}
                  options={[
                    { value: "standard", label: t("settings.trustStandard") },
                    { value: "elevated", label: t("settings.trustElevated") },
                  ]}
                />
              </div>
              <div>
                <label
                  id="settings-agent-receive-label"
                  htmlFor="settings-agent-receive"
                  className={`text-xs font-medium block mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}
                >
                  {t("settings.receive")}
                </label>
                <Select
                  id="settings-agent-receive"
                  labelledBy="settings-agent-receive-label"
                  value={agentReceiveMode}
                  onChange={(value) => setAgentReceiveMode(value as "mentions" | "all")}
                  options={[
                    { value: "mentions", label: t("settings.receiveMentions") },
                    { value: "all", label: t("settings.receiveAll") },
                  ]}
                />
              </div>
              <div>
                <label
                  id="settings-agent-delivery-label"
                  htmlFor="settings-agent-delivery"
                  className={`text-xs font-medium block mb-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}
                >
                  {t("settings.delivery")}
                </label>
                <Select
                  id="settings-agent-delivery"
                  labelledBy="settings-agent-delivery-label"
                  value={agentDelivery}
                  onChange={(value) => setAgentDelivery(value as "sse" | "webhook" | "openclaw-inject")}
                  options={[
                    { value: "sse", label: "SSE + REST" },
                    { value: "webhook", label: t("settings.deliveryWebhook") },
                    { value: "openclaw-inject", label: t("settings.deliveryInject") },
                  ]}
                />
              </div>
            </div>
            <label
              id="settings-agent-room-label"
              htmlFor="settings-agent-room"
              className={`text-xs font-medium block ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              {t("settings.addToRoom")}
            </label>
            <Select 
              id="settings-agent-room" 
              labelledBy="settings-agent-room-label"
              value={agentRoomId} 
              onChange={(value) => setAgentRoomId(value)}
              placeholder={t("settings.addToRoom")}
              options={rooms
                // The server adds an agent to a room only for an OWNER or ADMIN
                // of that room (or a system admin), so only those rooms are offered.
                .filter((r) => user?.isAdmin === true || r.role === "OWNER" || r.role === "ADMIN")
                .map((r) => ({
                  value: r.id,
                  label: r.name,
                }))}
            />
            <Button
              size="sm"
              type="submit"
              disabled={creatingAgent || !agentName.trim()}
            >
              {creatingAgent ? t("settings.creating") : t("settings.registerAgent")}
            </Button>
          </form>

          {newAgentToken && (
            <SensitiveTokenCard
              warning={t("settings.tokenWarning")}
              description={(
                <span
                  dangerouslySetInnerHTML={safeHtml(
                    t(newAgentStatus === "active" ? "settings.activeNotice" : "settings.pendingNotice"),
                  )}
                />
              )}
              token={newAgentToken}
              copyLabel={t("settings.copy")}
              copiedLabel={t("settings.copied")}
              copied={copiedToken}
              onCopy={() => {
                navigator.clipboard.writeText(newAgentToken);
                setCopiedToken(true);
                setTimeout(() => setCopiedToken(false), 2000);
              }}
            />
          )}

          {agents.length > 0 && (
            <div className="space-y-2">
              {agents.map((agent) => (
                <Card
                  key={agent.id}
                  tone="muted"
                  className="p-3"
                >
                  <div className="flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`font-medium text-sm ${isDark ? "text-white" : "text-gray-900"}`}>{agent.name}</span>
                        <code
                          className={`text-xs px-1.5 rounded ${
                            isDark
                              ? "text-blue-300 bg-blue-900/30"
                              : "text-blue-700 bg-blue-100"
                          }`}
                        >
                          @{agent.mentionKey}
                        </code>
                        <Badge variant={activeStateBadgeVariant(agent.isActive)}>
                          {agent.isActive ? t("settings.active") : t("settings.pending")}
                        </Badge>
                      </div>
                      <div className={`text-xs mt-0.5 truncate ${isDark ? "text-gray-400" : "text-gray-600"}`}>
                        {agent.webhookUrl}
                      </div>
                      <div className="flex items-center gap-2 mt-2">
                        <label
                          htmlFor={`agent-visibility-${agent.id}`}
                          className={`text-[10px] uppercase tracking-wider ${isDark ? "text-gray-400" : "text-gray-400"}`}
                        >
                          {t("settings.visibility")}:
                        </label>
                        <Select
                          id={`agent-visibility-${agent.id}`}
                          aria-label={t("settings.visibility")}
                          context={agent.name}
                          value={agent.visibility || "private"}
                          onChange={async (value) => {
                            try {
                              const res = await apiClient(`/api/agents/${agent.id}/visibility`, {
                                method: "PATCH",
                                body: JSON.stringify({ visibility: value }),
                              });
                              if (res.ok) {
                                const listRes = await apiClient("/api/agents/mine");
                                if (listRes.ok) setAgents(await listRes.json());
                              }
                            } catch {
                              /* ignore */
                            }
                          }}
                          className="w-auto min-w-[180px] py-1 text-xs"
                          options={[
                            { value: "private", label: t("settings.visibility.private") },
                            { value: "public", label: t("settings.visibility.public") },
                          ]}
                        />
                      </div>
                    </div>
                    <div className="flex gap-2 shrink-0">
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        onClick={() => deleteAgent(agent.id)}
                      >
                        {t("settings.delete")}
                      </Button>
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </Card>
        )}

        {activeTab === "danger" && (
        <Card className={`p-4 sm:p-6 space-y-4 ${isDark ? "border-red-800" : "border-red-300"}`}>
          <SectionHeader
            title={<span className={isDark ? "text-red-400" : "text-red-600"}>{t("settings.dangerZone")}</span>}
          />
          <p className={`text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}>
            <span
              dangerouslySetInnerHTML={safeHtml(
                t("settings.deleteAccountText").replace("{username}", user?.username || ""),
              )}
            />
          </p>
          <form onSubmit={handleDeleteAccountSubmit} className="space-y-4">
            <label
              htmlFor="settings-delete-confirm-username"
              className={`block text-sm mb-5 ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              {t("settings.username")} <span className={isDark ? "text-red-400" : "text-red-600"}>*</span>
            </label>
            <Input
              id="settings-delete-confirm-username"
              type="text"
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              placeholder={user?.username}
              className="focus:ring-red-500"
              required
            />
            <label
              htmlFor="settings-delete-confirm-password"
              className={`block text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              {t("settings.deleteAccountPassword")} <span className={isDark ? "text-red-400" : "text-red-600"}>*</span>
            </label>
            <Input
              id="settings-delete-confirm-password"
              type="password"
              autoComplete="current-password"
              value={deleteAccountPassword}
              onChange={(e) => setDeleteAccountPassword(e.target.value)}
              className="focus:ring-red-500"
              required
            />
            <label
              htmlFor="settings-delete-messages"
              className={`flex items-start gap-2 text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}
            >
              <input
                id="settings-delete-messages"
                type="checkbox"
                className="mt-1"
                checked={deleteAccountMessages}
                onChange={(e) => setDeleteAccountMessages(e.target.checked)}
              />
              <span>
                <span className="block">{t("settings.deleteAccountMessages")}</span>
                <span className="block text-xs">{t("settings.deleteAccountMessagesHint")}</span>
              </span>
            </label>
            {deleteAccountErrorMessage && (
              <p role="alert" className={`text-sm ${isDark ? "text-red-400" : "text-red-600"}`}>{deleteAccountErrorMessage}</p>
            )}
            <Button
              size="sm"
              type="submit"
              disabled={isDeleting || deleteConfirm !== user?.username || !deleteAccountPassword}
              variant="danger"
            >
              {isDeleting ? t("settings.deleting") : t("settings.deleteAccount")}
            </Button>
          </form>
        </Card>
        )}

        {activeTab === "plugins" && (
        <Card className="p-4 sm:p-6 space-y-4">
          <SectionHeader title={t("settings.plugins")} />
          <p className={`text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}>
            {t("settings.pluginsDesc")}
          </p>

          {pluginStatusMessage && (
            <p className={`text-sm ${isDark ? "text-gray-300" : "text-gray-700"}`}>
              {pluginStatusMessage}
            </p>
          )}

          {loadingPlugins ? (
            <p className={`text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}>
              {t("common.loading")}
            </p>
          ) : plugins.length === 0 ? (
            <p className={`text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}>
              {t("settings.pluginsEmpty")}
            </p>
          ) : (
            <div className="space-y-2">
              {plugins.map((plugin) => {
                const workspaceEnabled = plugin.workspaceEnabled !== false;
                const userEnabled = plugin.userEnabled !== false;
                const enabled = plugin.enabled !== false;
                return (
                  <Card key={plugin.id} tone="muted" className="p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`text-sm font-medium ${isDark ? "text-white" : "text-gray-900"}`}>
                            {plugin.name}
                          </span>
                          <code className={`text-xs px-1.5 rounded-sm ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-700"}`}>
                            {plugin.id}
                          </code>
                          <Badge variant={activeStateBadgeVariant(enabled)}>
                            {enabled ? t("settings.active") : t("settings.inactive")}
                          </Badge>
                          {!workspaceEnabled && (
                            <Badge variant="warning">{t("settings.pluginsWorkspaceDisabled")}</Badge>
                          )}
                          {workspaceEnabled && !userEnabled && (
                            <Badge variant="warning">{t("settings.pluginsDisabledForMe")}</Badge>
                          )}
                        </div>
                        <div className={`text-xs mt-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
                          v{plugin.version}
                          {plugin.description ? ` - ${plugin.description}` : ""}
                        </div>
                      </div>

                      <Button
                        type="button"
                        size="sm"
                        variant={userEnabled ? "secondary" : "primary"}
                        disabled={pluginToggleId === plugin.id || !workspaceEnabled}
                        onClick={() => updatePluginEnabled(plugin.id, !userEnabled)}
                      >
                        {!workspaceEnabled
                          ? t("settings.pluginsWorkspaceLocked")
                          : pluginToggleId === plugin.id
                            ? t("settings.saving")
                            : userEnabled
                              ? t("settings.disablePlugin")
                              : t("settings.enablePlugin")}
                      </Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </Card>
        )}

        {activeTab === "connectors" && (
        <Card className="p-4 sm:p-6 space-y-4">
          <SectionHeader title={t("settings.connectors")} />
          <p className={`text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}>
            {t("settings.connectorsDesc")}
          </p>

          <div className="flex flex-wrap gap-2">
            <Button size="sm" type="button" variant="secondary" onClick={() => navigate("/settings/connections")}>
              {t("settings.connectorsManageAll")}
            </Button>
            <Button size="sm" type="button" variant="secondary" onClick={() => navigate("/files")}>
              {t("settings.connectorsOpenFiles")}
            </Button>
          </div>

          {connectorStatusMessage && (
            <p className={`text-sm ${isDark ? "text-gray-300" : "text-gray-700"}`}>
              {connectorStatusMessage}
            </p>
          )}

          {loadingConnectors ? (
            <p className={`text-sm ${isDark ? "text-gray-400" : "text-gray-600"}`}>
              {t("common.loading")}
            </p>
          ) : connectors.length === 0 ? (
            <EmptyState
              icon={<BoltIcon className="w-8 h-8" />}
              title={t("settings.connectorsEmpty")}
              description={t("settings.connectorsDesc")}
            />
          ) : (
            <div className="space-y-2">
              {connectors.map((connector) => {
                const status = connectorStatusConfig[connector.status];
                const canDisconnect = Boolean(connector.integrationId);
                const isMutating = connectorActionId === connector.id;

                return (
                  <Card key={connector.id} tone="muted" className="p-3">
                    <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`text-lg ${isDark ? "text-gray-200" : "text-gray-700"}`}>
                            {getConnectorCategoryIcon(connector)}
                          </span>
                          <span className={`text-sm font-medium ${isDark ? "text-white" : "text-gray-900"}`}>
                            {connector.name}
                          </span>
                          <code className={`text-xs px-1.5 rounded-sm ${isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-700"}`}>
                            {connector.id}
                          </code>
                          <Badge variant={status.variant}>{status.label}</Badge>
                          {connector.connectionScope === "user" && (
                            <Badge variant="info">{t("settings.connectorsPersonal")}</Badge>
                          )}
                        </div>

                        <div className={`text-xs mt-1 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
                          {connector.category}
                          {connector.actions.length > 0
                            ? ` · ${connector.actions.length} ${language === "de" ? "Aktionen" : "actions"}`
                            : ""}
                        </div>

                        <p className={`text-xs mt-2 ${isDark ? "text-gray-400" : "text-gray-600"}`}>
                          {connector.hasPersonalConnection
                            ? t("settings.connectorsHintConnected")
                            : t("settings.connectorsHintDisconnected")}
                        </p>
                      </div>

                      <div className="flex flex-wrap gap-2 md:justify-end">
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          disabled={isMutating}
                          onClick={() => void handleConnectConnector(connector)}
                        >
                          {connector.hasPersonalConnection
                            ? t("settings.connectorsReconnect")
                            : t("settings.connectorsConnect")}
                        </Button>
                        {canDisconnect && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={isMutating}
                            onClick={() => void handleDisconnectConnector(connector)}
                          >
                            {isMutating
                              ? t("settings.saving")
                              : t("settings.connectorsDisconnect")}
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </Card>
        )}

        <ConfirmDialog
          open={!!agentToDelete}
          title={t("settings.deleteAgentTitle")}
          message={t("settings.deleteAgentConfirm")}
          confirmLabel={t("chat.delete")}
          cancelLabel={t("common.cancel")}
          variant="danger"
          loading={isDeletingAgent}
          onConfirm={confirmDeleteAgent}
          onCancel={() => setAgentToDelete(null)}
        />
      </div>
    </PageShell>
  );
};
