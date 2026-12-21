// @vitest-environment jsdom
/**
 * The edit-task dialog Selects and the settings agent-creation Selects are
 * named by their visible label plus the current value, the same way as the
 * other labelled Selects: the label is tied to the trigger with
 * aria-labelledby, and the listbox is named by the label alone.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { MotionGlobalConfig } from "framer-motion";
import { SettingsPage } from "../pages/SettingsPage";
import { EditTaskModal } from "../components/projects/EditTaskModal";
import type { Task, TeamMember } from "../projects/projectDomainTypes";
import { expectSelectNamed } from "./helpers/selectNaming";

MotionGlobalConfig.skipAnimations = true;

vi.mock("../contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn() }),
}));

vi.mock("../contexts/LanguageContext", () => {
  const t = (key: string) => key;
  return { useLanguage: () => ({ t, language: "en", setLanguage: () => undefined }) };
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

afterEach(() => {
  cleanup();
});

const members: TeamMember[] = [
  { id: "user-1", username: "alice", displayName: "Alice", userType: "HUMAN" },
  { id: "user-2", username: "bob", displayName: "Bob", userType: "HUMAN" },
];

const makeTask = (): Task => ({
  id: "task-1",
  projectId: "proj-1",
  title: "Fix the bug",
  description: "It is a bad bug",
  status: "todo",
  assignedTo: "user-1",
  reviewedBy: "user-2",
  reviewer: null,
  priority: "high",
  usedMemoryIds: [],
  attachments: [],
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
});

const renderModal = () =>
  render(
    <EditTaskModal
      open
      task={makeTask()}
      teamMemberIds={members.map((m) => m.id)}
      teamMemberLookup={new Map(members.map((m) => [m.id, m]))}
      saving={false}
      onClose={vi.fn()}
      onSave={vi.fn()}
      onRequestDelete={vi.fn()}
    />,
  );

describe("EditTaskModal Selects keep their value in the accessible name", () => {
  it("priority, assignee and reviewer are named label plus value", async () => {
    renderModal();
    await expectSelectNamed(
      "projects.task.field.priority projects.priority.high",
      "projects.task.field.priority",
    );
    await expectSelectNamed(
      "projects.task.field.assignee Alice (@alice)",
      "projects.task.field.assignee",
    );
    await expectSelectNamed(
      "projects.task.field.reviewer Bob (@bob)",
      "projects.task.field.reviewer",
    );
  });

  it("picking another priority updates the trigger name", async () => {
    renderModal();
    const trigger = await screen.findByRole("button", {
      name: "projects.task.field.priority projects.priority.high",
    });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "projects.priority.low" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "projects.task.field.priority projects.priority.low",
        }),
      ).toBeTruthy(),
    );
  });
});

describe("Settings agent-creation Selects keep their value in the accessible name", () => {
  const openAgents = async () => {
    render(
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "settings.myAgents" }));
    await screen.findByRole("button", { name: "settings.trustLevel settings.trustStandard" });
  };

  it("trust level, receive and delivery are named label plus value", async () => {
    await openAgents();
    await expectSelectNamed("settings.trustLevel settings.trustStandard", "settings.trustLevel");
    await expectSelectNamed("settings.receive settings.receiveMentions", "settings.receive");
    await expectSelectNamed("settings.delivery SSE + REST", "settings.delivery");
  });

  it("add-to-room shows label plus placeholder with nothing chosen", async () => {
    await openAgents();
    // The placeholder is not the label again: with nothing chosen the name
    // would otherwise say "Add to room (optional)" twice.
    await expectSelectNamed(
      "settings.addToRoom settings.addToRoomPlaceholder",
      "settings.addToRoom",
    );
  });

  it("add-to-room is named label plus the chosen room", async () => {
    await openAgents();
    fireEvent.click(
      await screen.findByRole("button", { name: "settings.addToRoom settings.addToRoomPlaceholder" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Owned room" }));
    await expectSelectNamed("settings.addToRoom Owned room", "settings.addToRoom");
  });

  it("picking another trust level updates the trigger name", async () => {
    await openAgents();
    fireEvent.click(screen.getByRole("button", { name: "settings.trustLevel settings.trustStandard" }));
    fireEvent.click(await screen.findByRole("option", { name: "settings.trustElevated" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "settings.trustLevel settings.trustElevated" }),
      ).toBeTruthy(),
    );
  });
});
