// @vitest-environment jsdom
/**
 * Settings agent visibility Selects (one per agent row) and the create-task
 * form Selects (no label element) are named by their field.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SettingsPage } from "../pages/SettingsPage";
import { CreateTaskForm } from "../components/projects/CreateTaskForm";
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

const agent = (id: string, name: string) => ({
  id,
  name,
  mentionKey: name.toLowerCase(),
  webhookUrl: `https://example.invalid/${id}`,
  isActive: true,
  visibility: "private",
});

vi.mock("../lib/apiClient", () => ({
  apiClient: vi.fn(async (path: string) => {
    if (path === "/api/agents/mine") {
      return {
        ok: true,
        status: 200,
        json: async () => [agent("a1", "Alpha"), agent("a2", "Beta")],
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }),
}));

Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
});

describe("Settings agent visibility Selects", () => {
  it("each agent row has its own visibility Select named by that row's label", async () => {
    render(
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "settings.myAgents" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^settings\.visibility, / })).toHaveLength(2),
    );

    // Each trigger carries its own agent's name and value; the listbox is
    // named by the field alone.
    const first = await expectSelectNamed(
      "settings.visibility, Alpha, settings.visibility.private",
      "settings.visibility",
    );
    const second = await expectSelectNamed(
      "settings.visibility, Beta, settings.visibility.private",
      "settings.visibility",
    );
    expect(first.id).toBeTruthy();
    expect(second.id).toBeTruthy();
    expect(first.id).not.toBe(second.id);

    // The label that names each trigger lives in that trigger's own agent row.
    const rows = [first, second].map((trigger) => {
      const label = document.querySelector(`label[for="${trigger.id}"]`);
      expect(label).toBeTruthy();
      expect(label?.parentElement?.contains(trigger)).toBe(true);
      return trigger.closest("div.p-3, [class*='p-3']")?.textContent ?? "";
    });
    expect(rows[0]).toContain("Alpha");
    expect(rows[0]).not.toContain("Beta");
    expect(rows[1]).toContain("Beta");
    expect(rows[1]).not.toContain("Alpha");
  });
});

describe("CreateTaskForm Selects without a label element", () => {
  it("priority, assignee and reviewer are named by their field", async () => {
    const lookup = new Map([
      ["user-1", { id: "user-1", username: "alice", displayName: "Alice", userType: "HUMAN" as const }],
    ]);
    render(
      <CreateTaskForm
        teamMemberIds={["user-1"]}
        teamMemberLookup={lookup}
        defaultAssigneeId="user-1"
        onSubmit={vi.fn(async () => undefined)}
        onClose={vi.fn()}
      />,
    );
    await expectSelectNamed(
      "projects.task.field.priority, projects.priority.medium",
      "projects.task.field.priority",
    );
    await expectSelectNamed(
      "projects.task.field.assignee, Alice (@alice)",
      "projects.task.field.assignee",
    );
    await expectSelectNamed(
      "projects.task.field.reviewer, projects.task.noReviewer",
      "projects.task.field.reviewer",
    );
  });
});
