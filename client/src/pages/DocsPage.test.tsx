// @vitest-environment jsdom
/**
 * Own file: DocsPage had no test. /api/docs answers 404 in production by
 * default, so the page must not link to it.
 */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { DocsPage } from "./DocsPage";

vi.mock("../contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en", t: (key: string) => key }),
}));
vi.mock("../contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light" }),
}));

describe("DocsPage developer links", () => {
  it("points to the OpenAPI spec in the repository, not to /api/docs", () => {
    const { container } = render(
      <MemoryRouter>
        <DocsPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "OpenAPI Spec" }).getAttribute("href")).toBe(
      "https://github.com/LanNguyenSi/triologue/blob/master/server/openapi.yaml",
    );
    expect(container.querySelector('a[href^="/api/"]')).toBeNull();
  });
});
