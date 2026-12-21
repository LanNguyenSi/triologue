// @vitest-environment jsdom
/**
 * Every Select on the agent-memory pages is named by its field (the label for
 * the labelled ones, an aria-label for the filter), not by its current value
 * or placeholder. A required Select adds a visually hidden word for
 * "required" to its label and keeps the star a visual cue only, so its name
 * carries the word and no star.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { AgentMemoryCreatePage } from "../pages/AgentMemoryCreatePage";
import { AgentMemoryEditPage } from "../pages/AgentMemoryEditPage";
import { AgentMemoryPage } from "../pages/AgentMemoryPage";
import { expectSelectNamed } from "./helpers/selectNaming";

vi.mock("../contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn() }),
}));

vi.mock("../contexts/LanguageContext", () => {
  const t = (key: string) => key;
  const setLanguage = () => undefined;
  return { useLanguage: () => ({ t, language: "en", setLanguage }) };
});

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

vi.mock("../pages/memoryApi", async () => {
  const actual = await vi.importActual<typeof import("../pages/memoryApi")>(
    "../pages/memoryApi",
  );
  return {
    ...actual,
    fetchMemoryProjects: vi.fn(async () => [{ id: "p1", name: "Project One" }]),
    memoryApi: vi.fn(async (path: string) => {
      if (path.startsWith("/api/memory/mem1")) {
        return json({
          id: "mem1",
          title: "A risk",
          memoryType: "risk",
          scope: "GLOBAL",
          tags: [],
          confidence: 0.7,
          payload: { severity: "high", impact: "x" },
        });
      }
      return json({
        items: [],
        totalCount: 0,
        pageInfo: { limit: 10, hasMore: false, nextCursor: null },
      });
    }),
  };
});

vi.mock("../lib/i18nToast", () => ({ toastT: { error: vi.fn(), success: vi.fn() } }));

Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
});

describe("agent memory Select call sites", () => {
  it("create page: scope, project and type are named by their labels", async () => {
    render(
      <MemoryRouter>
        <AgentMemoryCreatePage />
      </MemoryRouter>,
    );
    await expectSelectNamed("memory.create.scope memory.scope.global", "memory.create.scope");
    // The project Select is disabled until the scope is "project".
    const scopeTrigger = await screen.findByRole("button", { name: "memory.create.scope memory.scope.global" });
    fireEvent.click(scopeTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "memory.scope.project" }));
    // `t` is mocked as the key, so the hidden word for "required" shows up as
    // its key `common.required` and the star is absent from the name.
    await expectSelectNamed(
      "memory.create.project common.required memory.create.projectPlaceholder",
      "memory.create.project common.required",
    );
    expect(
      document.querySelector("#memory-create-project-label .sr-only")?.className,
    ).toContain("normal-case");
    await expectSelectNamed("memory.create.type memory.type.core.note", "memory.create.type");
  });

  /**
   * The word for "required" is only part of the project label while the
   * project field is required, i.e. with scope "project"; with scope "global"
   * the Select is disabled and must not say required.
   */
  it.each([
    ["memory.scope.global", "memory.create.project memory.create.projectPlaceholder"],
    [
      "memory.scope.project",
      "memory.create.project common.required memory.create.projectPlaceholder",
    ],
  ] as const)(
    "create page: with scope %s the project Select is named %s",
    async (scopeOption, expectedTriggerName) => {
      render(
        <MemoryRouter>
          <AgentMemoryCreatePage />
        </MemoryRouter>,
      );
      if (scopeOption !== "memory.scope.global") {
        const scopeTrigger = await screen.findByRole("button", {
          name: "memory.create.scope memory.scope.global",
        });
        fireEvent.click(scopeTrigger);
        fireEvent.click(await screen.findByRole("option", { name: scopeOption }));
      }
      expect(await screen.findByRole("button", { name: expectedTriggerName })).toBeTruthy();
    },
  );

  it("create page: the risk severity Select is named by its label", async () => {
    render(
      <MemoryRouter>
        <AgentMemoryCreatePage />
      </MemoryRouter>,
    );
    // Switch the type to risk through the type Select.
    const typeTrigger = await screen.findByRole("button", { name: "memory.create.type memory.type.core.note" });
    fireEvent.click(typeTrigger);
    fireEvent.click(await screen.findByRole("option", { name: "memory.type.risk" }));
    await expectSelectNamed(
      /^memory\.fields\.severity common\.required /,
      /^memory\.fields\.severity common\.required$/,
    );
    // Chrome computes the name from rendered text, so the label's CSS uppercase
    // would reach the visually hidden word too: the word needs normal case and
    // must be hidden visually. (The star being hidden from assistive technology
    // is already pinned by the name above, which has no star.)
    const hiddenWord = document.querySelector("#memory-create-severity-label .sr-only");
    expect(hiddenWord?.className).toContain("normal-case");
  });

  it("edit page: type and the risk severity Select are named by their labels", async () => {
    render(
      <MemoryRouter initialEntries={["/memory/mem1/edit"]}>
        <Routes>
          <Route path="/memory/:memoryId/edit" element={<AgentMemoryEditPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /^memory\.fields\.severity/ })).toBeTruthy());
    await expectSelectNamed("memory.create.type memory.type.risk", "memory.create.type");
    await expectSelectNamed(
      "memory.fields.severity common.required High",
      /^memory\.fields\.severity common\.required$/,
    );
    expect(
      document.querySelector("#memory-edit-severity-label .sr-only")?.className,
    ).toContain("normal-case");
  });

  it("list page: the project filter is named by its aria-label", async () => {
    render(
      <MemoryRouter>
        <AgentMemoryPage />
      </MemoryRouter>,
    );
    await expectSelectNamed(
      "memory.filter.projectLabel, memory.filter.projectPlaceholder",
      "memory.filter.projectLabel",
    );
  });
});
