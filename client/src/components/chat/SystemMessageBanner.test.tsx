// @vitest-environment jsdom
/**
 * New file: no existing test renders SystemMessageBanner.
 * Both variants show the app's bell icon, hidden from assistive technology,
 * and no bell emoji.
 */
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { SystemMessageBanner } from "./SystemMessageBanner";
import { LanguageProvider } from "../../contexts/LanguageContext";
import { ThemeProvider } from "../../contexts/ThemeContext";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const renderBanner = (content: string) =>
  render(
    <LanguageProvider>
      <ThemeProvider>
        <SystemMessageBanner content={content} />
      </ThemeProvider>
    </LanguageProvider>,
  );

describe("SystemMessageBanner bell", () => {
  const approval = JSON.stringify({
    type: "approval_request",
    connectorId: "github",
    actionId: "merge",
    riskLevel: "high",
  });

  it.each([
    ["plain text", "Room was archived"],
    ["approval_request", approval],
  ])("%s variant: svg icon hidden from assistive technology, no emoji", (_name, content) => {
    const { container } = renderBanner(content);
    const icon = container.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(container.textContent).not.toContain("🔔");
  });

  it("keeps the text and the approvals link", () => {
    const plain = renderBanner("Room was archived");
    expect(plain.container.textContent).toContain("Room was archived");
    cleanup();
    renderBanner(approval);
    expect(screen.getByText("github/merge")).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/approvals");
  });
});
