// @vitest-environment jsdom
/**
 * New file: no existing test renders these pages with the real translations.
 * Inbox type, approval status, approval risk, project activity action and
 * resource type are values the server sends; each page shows a word for them in both languages,
 * a general word for a value it does not know, and never the value itself.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { LanguageProvider } from "../contexts/LanguageContext";
import { ThemeProvider } from "../contexts/ThemeContext";
import { InboxPage } from "../pages/InboxPage";
import { ApprovalsPage } from "../pages/ApprovalsPage";
import { ProjectActivityPage } from "../pages/ProjectActivityPage";

const server = vi.hoisted(() => ({
  inbox: [] as unknown[],
  approvals: [] as unknown[],
  activity: [] as unknown[],
  activityQueries: [] as unknown[],
}));

vi.mock("../stores/authStore", () => ({
  useAuthStore: Object.assign(() => ({ user: { id: "u1" }, token: "tok" }), {
    getState: () => ({ token: "tok" }),
  }),
}));
vi.mock("../stores/notificationStore", () => ({
  useNotificationStore: (selector: (s: { loadInbox: () => void }) => unknown) =>
    selector({ loadInbox: vi.fn() }),
}));
vi.mock("../services/auditApi", () => ({
  fetchProjectActivity: async (_projectId: string, query: unknown) => {
    server.activityQueries.push(query);
    return { items: server.activity, totalCount: server.activity.length };
  },
}));
vi.mock("../lib/apiClient", () => ({
  apiClient: async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (url.startsWith("/api/inbox")) return { items: server.inbox };
      // One list per status filter; the page asks for each.
      if (url.startsWith("/api/approvals")) {
        const status = new URL(url, "http://x").searchParams.get("status");
        return {
          approvals: (server.approvals as { status: string }[]).filter((a) =>
            status === "pending" ? a.status === "pending" : status === null || a.status !== "pending",
          ),
        };
      }
      return { id: "p1", name: "Falcon" };
    },
  }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const renderIn = (lang: "de" | "en", path: string, element: React.ReactElement, route = path) => {
  localStorage.setItem("triologue_language", lang);
  return render(
    <LanguageProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={route} element={element} />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </LanguageProvider>,
  );
};

// server value, German, English
const INBOX_TYPES: [string, string, string][] = [
  ["chat.mentioned", "Erwähnung", "Mention"],
  ["project.team.invited", "Teameinladung", "Team invitation"],
  ["task.assigned", "Task zugewiesen", "Task assigned"],
  ["project.workflow.updated", "Workflow geändert", "Workflow updated"],
  ["project.context.updated", "Projektkontext geändert", "Project context updated"],
  ["project.attachment.added", "Projekt-Anhang hinzugefügt", "Project attachment added"],
  ["project.attachment.removed", "Projekt-Anhang entfernt", "Project attachment removed"],
  ["task.attachment.added", "Task-Anhang hinzugefügt", "Task attachment added"],
  ["task.attachment.removed", "Task-Anhang entfernt", "Task attachment removed"],
  ["task.reviewer.assigned", "Reviewer zugewiesen", "Reviewer assigned"],
  ["task.status.changed", "Task-Status geändert", "Task status changed"],
  ["task.review_requested", "Review angefragt", "Review requested"],
  ["task.due_date.changed", "Fälligkeit geändert", "Due date changed"],
  ["task.deleted", "Task gelöscht", "Task deleted"],
  ["task.completed", "Task abgeschlossen", "Task completed"],
  ["room.invited", "Raumeinladung", "Room invitation"],
  ["approval_request", "Freigabeanfrage", "Approval request"],
  ["system.update", "Systemhinweis", "System update"],
  ["brand.new.type", "Benachrichtigung", "Notification"],
  ["constructor", "Benachrichtigung", "Notification"],
];

describe.each([
  ["de", 1],
  ["en", 2],
] as const)("server values are shown as words (%s)", (lang, column) => {
  beforeEach(() => {
    server.inbox = [];
    server.approvals = [];
    server.activity = [];
  });

  it("inbox: every type", async () => {
    server.inbox = INBOX_TYPES.map(([type], i) => ({
      id: `i${i}`,
      type,
      title: `item ${i}`,
      isRead: true,
      createdAt: "2026-11-01T10:00:00.000Z",
    }));
    renderIn(lang, "/inbox", <InboxPage />);
    await screen.findByText("item 0");
    const shown = INBOX_TYPES.map(
      (_, i) => screen.getByText(`item ${i}`).nextElementSibling?.textContent,
    );
    expect(shown).toEqual(INBOX_TYPES.map((row) => row[column]));
  });

  it("approvals: every status and risk, critical with the danger look", async () => {
    // status, German, English, risk, German, English, danger look
    const rows = [
      ["pending", "Ausstehend", "Pending", "low", "Niedriges Risiko", "Low risk", false],
      ["approved", "Genehmigt", "Approved", "medium", "Mittleres Risiko", "Medium risk", false],
      ["rejected", "Abgelehnt", "Rejected", "high", "Hohes Risiko", "High risk", true],
      ["rejected", "Abgelehnt", "Rejected", "critical", "Kritisches Risiko", "Critical risk", true],
      ["expired", "Unbekannter Status", "Unknown status", "severe", "Unbekanntes Risiko", "Unknown risk", false],
    ] as const;
    server.approvals = rows.map((row, i) => ({
      id: `a${i}`,
      connectorId: "github",
      actionId: `action-${i}`,
      status: row[0],
      riskLevel: row[3],
      reason: "",
      taskId: null,
      projectId: null,
      requestedBy: null,
      decidedBy: null,
      decisionNote: null,
      createdAt: "2026-11-01T10:00:00.000Z",
      decidedAt: null,
    }));
    renderIn(lang, "/approvals", <ApprovalsPage />);
    await screen.findByText("github / action-4");
    rows.forEach((row, i) => {
      const riskBadge = screen.getByText(`github / action-${i}`).nextElementSibling as HTMLElement;
      const statusBadge = riskBadge.nextElementSibling as HTMLElement;
      expect(riskBadge.textContent).toBe(row[column + 3]);
      expect(statusBadge.textContent).toBe(row[column]);
      expect(/(^|\s)(bg-red-50|bg-red-900\/30)(\s|$)/.test(riskBadge.className)).toBe(row[6]);
    });
  });

  it("project activity: every action, and the filter offers only those", async () => {
    const actions: [string, string, string][] = [
      ["task.claim", "Task übernommen", "Task claimed"],
      ["task.update", "Task aktualisiert", "Task updated"],
      ["task.assignee_reassigned", "Task-Zuweisung geändert", "Task reassigned"],
      ["attachment.read", "Attachment gelesen", "Attachment read"],
      ["memory.read", "Memory gelesen", "Memory read"],
      ["screening.run", "Screening ausgeführt", "Screening run"],
      ["approval.approved", "Freigabe erteilt", "Approval granted"],
      ["approval.rejected", "Freigabe abgelehnt", "Approval rejected"],
      ["approval.decide.denied", "Freigabeentscheidung verweigert", "Approval decision denied"],
    ];
    const entries: [string, string, string][] = [
      ...actions,
      ["message.send", "Sonstige Aktion", "Other action"],
    ];
    // resource type the server records, German, English
    const resources: [string, string, string][] = [
      ["task", "Task", "Task"],
      ["approval", "Freigabe", "Approval"],
      ["attachment", "Anhang", "Attachment"],
      ["memory", "Memory", "Memory"],
      ["module_run", "Modullauf", "Module run"],
      ["connector", "Ressource", "Resource"],
      ["constructor", "Ressource", "Resource"],
    ];
    server.activity = entries.map(([action], i) => ({
      id: `e${i}`,
      timestamp: "2026-11-01T10:00:00.000Z",
      agentId: "u1",
      action,
      resourceType: resources[i % resources.length][0],
      resourceId: `res-${i}`,
      success: true,
      details: null,
      durationMs: null,
    }));
    renderIn(lang, "/projects/p1/activity", <ProjectActivityPage />, "/projects/:projectId/activity");
    await screen.findByText("(res-0)", { exact: false });
    const shown = entries.map(
      (_, i) => screen.getByText(`(res-${i})`, { exact: false }).parentElement?.firstChild?.textContent,
    );
    expect(shown).toEqual(entries.map((row) => row[column]));
    const shownTypes = entries.map(
      (_, i) =>
        screen.getByText(`(res-${i})`, { exact: false }).parentElement?.querySelector("span.font-medium")
          ?.textContent,
    );
    expect(shownTypes).toEqual(entries.map((_, i) => resources[i % resources.length][column]));

    // jsdom has no scrollIntoView; the open listbox calls it.
    Element.prototype.scrollIntoView = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: /Aktionsfilter|Action filter/ }));
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual([
      lang === "de" ? "Alle Aktionen" : "All Actions",
      ...actions.map((row) => row[column]),
    ]);

    // The label is translated, the request carries the server's own value.
    fireEvent.click(screen.getByRole("option", { name: actions[0][column] }));
    await waitFor(() =>
      expect(server.activityQueries.at(-1)).toMatchObject({ action: actions[0][0] }),
    );
  });
});
