// @vitest-environment jsdom
/**
 * Every Select on these pages is named by its field (the label for the
 * labelled ones, an aria-label for the activity filter), not by its current
 * value or placeholder. Lists with one Select per row (milestones) resolve one
 * distinct trigger per row.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { SecretCreatePage } from "../pages/SecretCreatePage";
import { SecretEditPage } from "../pages/SecretEditPage";
import { ProjectEditPage } from "../pages/ProjectEditPage";
import { ProjectActivityPage } from "../pages/ProjectActivityPage";
import { AgentConfigPage } from "../pages/AgentConfigPage";
import { PluginWorkspacePage } from "../pages/PluginWorkspacePage";
import { expectSelectNamed } from "./helpers/selectNaming";

vi.mock("../contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn() }),
}));

vi.mock("../contexts/LanguageContext", () => {
  const t = (key: string) => key;
  const setLanguage = () => undefined;
  return { useLanguage: () => ({ t, language: "en", setLanguage }) };
});

vi.mock("../stores/authStore", () => ({
  useAuthStore: () => ({ token: "test-token", user: { id: "u1", username: "lan" } }),
}));

vi.mock("../stores/chatStore", () => ({
  useChatStore: (selector: (state: { loadRooms: () => void }) => unknown) =>
    selector({ loadRooms: vi.fn() }),
}));

vi.mock("../stores/pluginStore", () => ({
  usePluginStore: () => ({
    plugins: [{ id: "sales-workbench", name: "Sales", version: "1.0.0" }],
    isLoading: false,
    loadPlugins: vi.fn(),
  }),
}));

vi.mock("../lib/i18nToast", () => ({
  toastT: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("../services/auditApi", () => ({
  fetchProjectActivity: vi.fn(async () => ({ items: [], totalCount: 0 })),
}));

vi.mock("../services/agentConfigApi", async () => {
  const actual = await vi.importActual<typeof import("../services/agentConfigApi")>(
    "../services/agentConfigApi",
  );
  return {
    ...actual,
    fetchAgentConfig: vi.fn(async () => ({
      agentTokenId: "agent-1",
      name: "Test Agent",
      config: { ...actual.DEFAULT_AGENT_CONFIG },
    })),
    updateAgentConfig: vi.fn(),
  };
});

vi.mock("../services/connectorApi", () => ({
  fetchConnectors: vi.fn(async () => []),
  fetchPermissions: vi.fn(async () => []),
  updatePermissions: vi.fn(async () => undefined),
}));

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

vi.mock("../lib/apiClient", () => ({
  apiClient: vi.fn(async (path: string) => {
    if (path.startsWith("/api/secrets/")) {
      return ok({ id: "s1", name: "Key", description: "", projectId: "p1" });
    }
    if (path.startsWith("/api/projects?")) {
      return ok([{ id: "p1", name: "Project One", roomId: "r1" }]);
    }
    if (path === "/api/projects/p1") {
      return ok({
        id: "p1",
        name: "Project One",
        ownerId: "u1",
        status: "active",
        projectContext: {
          milestones: [
            { id: "m1", title: "Alpha", dueDate: "", status: "planned", notes: "" },
            { id: "m2", title: "Beta", dueDate: "", status: "done", notes: "" },
          ],
        },
      });
    }
    return ok({});
  }),
}));

Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
});

describe("Select call sites named by their field", () => {
  it("secret create page: project", async () => {
    render(
      <MemoryRouter>
        <SecretCreatePage />
      </MemoryRouter>,
    );
    await expectSelectNamed("secrets.field.project secrets.noProject", "secrets.field.project");
  });

  it("secret edit page: project", async () => {
    render(
      <MemoryRouter initialEntries={["/secrets/s1/edit"]}>
        <Routes>
          <Route path="/secrets/:secretId/edit" element={<SecretEditPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await expectSelectNamed("secrets.field.project Project One", "secrets.field.project");
  });

  it("project edit page: status, and one distinct milestone status per entry", async () => {
    render(
      <MemoryRouter initialEntries={["/projects/p1/edit"]}>
        <Routes>
          <Route path="/projects/:projectId/edit" element={<ProjectEditPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await expectSelectNamed("projects.detail.status projects.status.active", "projects.detail.status");
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /^projects\.context\.milestones\.status, / }),
      ).toHaveLength(2),
    );
    // The row identity (the milestone title) and the value are part of the
    // trigger name; the listbox is named by the field alone.
    const first = await expectSelectNamed(
      "projects.context.milestones.status, Alpha, projects.context.milestones.status.planned",
      "projects.context.milestones.status",
    );
    const second = await expectSelectNamed(
      "projects.context.milestones.status, Beta, projects.context.milestones.status.done",
      "projects.context.milestones.status",
    );
    expect(first.id).toBeTruthy();
    expect(second.id).toBeTruthy();
    expect(first.id).not.toBe(second.id);
    // Each trigger is named through its own entry's label.
    expect(document.querySelector(`label[for="${first.id}"]`)).toBeTruthy();
    expect(document.querySelector(`label[for="${second.id}"]`)).toBeTruthy();
  });

  it("project activity page: the action filter is named by its aria-label", async () => {
    render(
      <MemoryRouter initialEntries={["/projects/p1/activity"]}>
        <Routes>
          <Route path="/projects/:projectId/activity" element={<ProjectActivityPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await expectSelectNamed(
      "projectActivity.filter.label, projectActivity.filter.allActions",
      "projectActivity.filter.label",
    );
  });

  it("agent config page: message frequency, proactivity and language", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/agents/agent-1/config"]}>
        <Routes>
          <Route
            path="/admin/agents/:agentTokenId/config"
            element={<AgentConfigPage />}
          />
        </Routes>
      </MemoryRouter>,
    );
    await expectSelectNamed(
      "agentConfig.field.messageFrequency agentConfig.option.frequencyMedium",
      "agentConfig.field.messageFrequency",
    );
    await expectSelectNamed(
      "agentConfig.field.proactivity agentConfig.option.reactive",
      "agentConfig.field.proactivity",
    );
    await expectSelectNamed(
      "agentConfig.field.language agentConfig.option.languageDe",
      "agentConfig.field.language",
    );
  });

  it("plugin workspace page: the screening project", async () => {
    render(
      <MemoryRouter initialEntries={["/plugins/sales-workbench"]}>
        <Routes>
          <Route path="/plugins/:pluginId" element={<PluginWorkspacePage />} />
        </Routes>
      </MemoryRouter>,
    );
    await expectSelectNamed(
      "plugins.screening.project plugins.screening.projectSelectPlaceholder",
      "plugins.screening.project",
    );
  });
});
