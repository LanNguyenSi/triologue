// @vitest-environment jsdom
/**
 * The localised words a screen reader hears on the changed Selects, in German
 * and in English. A new file (rather than a row in the sibling files) because
 * those mock the language context for the whole file and mock `t` as the key,
 * so the real strings cannot be asserted there.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ReactElement } from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { MotionGlobalConfig } from "framer-motion";
import { LanguageProvider } from "../contexts/LanguageContext";
import { AgentMemoryCreatePage } from "../pages/AgentMemoryCreatePage";
import { AgentMemoryPage } from "../pages/AgentMemoryPage";
import { SettingsPage } from "../pages/SettingsPage";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn() }),
}));

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

vi.mock("../pages/memoryApi", async () => {
  const actual = await vi.importActual<typeof import("../pages/memoryApi")>(
    "../pages/memoryApi",
  );
  return {
    ...actual,
    fetchMemoryProjects: vi.fn(async () => [{ id: "p1", name: "Project One" }]),
    memoryApi: vi.fn(async () =>
      json({
        items: [],
        totalCount: 0,
        pageInfo: { limit: 10, hasMore: false, nextCursor: null },
      }),
    ),
  };
});

vi.mock("../stores/authStore", () => ({
  useAuthStore: () => ({
    user: { id: "u1", username: "lan", displayName: "Lan" },
    logout: vi.fn(),
  }),
}));

vi.mock("../stores/pluginStore", () => ({
  usePluginStore: (selector: (state: { loadPlugins: () => void }) => unknown) =>
    selector({ loadPlugins: vi.fn() }),
}));

vi.mock("../services/connectorApi", () => ({
  fetchUserConnectors: vi.fn(async () => []),
  revokeUserIntegration: vi.fn(async () => undefined),
}));

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => vi.fn() };
});

vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("../lib/apiClient", () => ({
  apiClient: vi.fn(async (path: string) => {
    if (path === "/api/rooms") {
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: "r1", name: "Owned room", role: "OWNER" }],
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }),
}));

Element.prototype.scrollIntoView = vi.fn();

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const renderWithLanguage = (language: "de" | "en", ui: ReactElement) => {
  localStorage.setItem("triologue_language", language);
  return render(
    <LanguageProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </LanguageProvider>,
  );
};

const clickById = (id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`no element with id ${id}`);
  fireEvent.click(el);
};

describe.each([
  {
    language: "de" as const,
    riskTypeOption: "Risiko",
    projectScopeOption: "Projekt",
    scopeTriggerName: "Scope Global",
    myAgentsTab: /Meine Agenten/,
    severityTriggerName: "Severity erforderlich Auswählen",
    projectTriggerName: "Projekt erforderlich Projekt auswählen",
    listFilterTriggerName: "Projektfilter, Projekt auswählen (optional)",
    roomTriggerName: "Zu Raum hinzufügen (optional) Kein Raum ausgewählt",
  },
  {
    language: "en" as const,
    riskTypeOption: "Risk",
    projectScopeOption: "Project",
    scopeTriggerName: "Scope Global",
    myAgentsTab: /My Agents/,
    severityTriggerName: "Severity required Select",
    projectTriggerName: "Project required Select project",
    listFilterTriggerName: "Project filter, Select project (optional)",
    roomTriggerName: "Add to room (optional) No room chosen",
  },
])("the real $language names", (c) => {
  it("the required severity Select says the word for required and no star", async () => {
    renderWithLanguage(c.language, <AgentMemoryCreatePage />);
    await screen.findByRole("button", { name: c.scopeTriggerName });
    clickById("memory-create-type");
    fireEvent.click(await screen.findByRole("option", { name: c.riskTypeOption }));
    const trigger = await screen.findByRole("button", { name: c.severityTriggerName });
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
  });

  it("the required project Select says the word for required, no star and no optional", async () => {
    renderWithLanguage(c.language, <AgentMemoryCreatePage />);
    await screen.findByRole("button", { name: c.scopeTriggerName });
    clickById("memory-create-scope");
    fireEvent.click(await screen.findByRole("option", { name: c.projectScopeOption }));
    const trigger = await screen.findByRole("button", { name: c.projectTriggerName });
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
  });

  it("the project filter of the list page keeps its optional placeholder", async () => {
    renderWithLanguage(c.language, <AgentMemoryPage />);
    expect(
      await screen.findByRole("button", { name: c.listFilterTriggerName }),
    ).toBeTruthy();
  });

  it("the room Select is named by its label once and a placeholder saying no room", async () => {
    renderWithLanguage(c.language, <SettingsPage />);
    fireEvent.click(await screen.findByRole("tab", { name: c.myAgentsTab }));
    expect(
      await screen.findByRole("button", { name: c.roomTriggerName }),
    ).toBeTruthy();
  });
});
