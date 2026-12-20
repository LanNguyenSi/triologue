// @vitest-environment jsdom
/**
 * New file: no existing test renders SystemMessageBanner.
 * Both variants show the app's bell icon, hidden from assistive technology,
 * and no bell emoji, and both are a row of the feed: an article named by
 * "system message" and its time (never by the sender, which the row does not
 * show), described by the text it renders (an approval request is stored as
 * JSON, so message.content is not what a screen reader should get), and with
 * the approvals link in the tab order only while the row has focus.
 */
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import { SystemMessageBanner } from "./SystemMessageBanner";
import { LanguageProvider } from "../../contexts/LanguageContext";
import { ThemeProvider } from "../../contexts/ThemeContext";
import { Message } from "../../types/chat";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const sender = { id: "u2", username: "ice-agent", displayName: "Ice Agent", userType: "AI_ICE" as const };
const approvalContent = JSON.stringify({
  type: "approval_request",
  connectorId: "github",
  actionId: "merge",
  riskLevel: "high",
});

const mkMessage = (content: string): Message => ({
  id: "sys-1",
  content,
  sender,
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  messageType: "SYSTEM",
});

const renderBanner = (content: string, props: Record<string, unknown> = {}) =>
  render(
    <LanguageProvider>
      <ThemeProvider>
        <SystemMessageBanner message={mkMessage(content)} {...props} />
      </ThemeProvider>
    </LanguageProvider>,
  );

const row = () => screen.getByRole("article") as HTMLElement;
const describedBy = (el: HTMLElement) =>
  document.getElementById(el.getAttribute("aria-describedby") as string)?.textContent ?? "";
const focusEl = (el: HTMLElement) => act(() => el.focus());

describe("SystemMessageBanner bell", () => {
  it.each([
    ["plain text", "Room was archived"],
    ["approval_request", approvalContent],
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
    renderBanner(approvalContent);
    expect(screen.getByText("github/merge")).toBeTruthy();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/approvals");
  });
});

describe("the banner is a row of the feed", () => {
  it.each([
    ["en", "Room was archived", "System message 5 min ago"],
    ["en", approvalContent, "System message 5 min ago"],
    ["de", "Room was archived", "Systemnachricht vor 5 Min"],
    ["de", approvalContent, "Systemnachricht vor 5 Min"],
  ])(
    "%s / %s variant: named as a system message with its time, not by its sender",
    (lang, content, name) => {
      localStorage.setItem("triologue_language", lang);
      renderBanner(content);

      // The row shows no sender, so its name must not claim one.
      expect(screen.queryByRole("article", { name: /Ice Agent/ })).toBeNull();
      // aria-labelledby joins the label and the formatted time.
      expect(screen.getByRole("article", { name })).toBe(row());
      // The banner shows neither: both parts stay visually hidden.
      for (const id of (row().getAttribute("aria-labelledby") as string).split(" ")) {
        expect(document.getElementById(id)?.className).toBe("sr-only");
      }
    },
  );

  it.each([
    ["plain text", "Room was archived"],
    ["approval_request", approvalContent],
  ])("%s variant: described by the text it renders, never by the raw content", (_name, content) => {
    renderBanner(content);

    if (content === "Room was archived") {
      expect(describedBy(row())).toBe("Room was archived");
    } else {
      expect(describedBy(row())).toContain("github/merge");
      expect(describedBy(row())).not.toContain("approval_request");
      expect(describedBy(row())).not.toContain("connectorId");
    }
  });

  it("carries its position in the feed and the row id the feed keys on", () => {
    renderBanner(approvalContent, { rowTabStop: false, posInSet: 3, setSize: -1 });

    expect(row().getAttribute("aria-posinset")).toBe("3");
    expect(row().getAttribute("aria-setsize")).toBe("-1");
    expect(row().getAttribute("data-message-row")).toBe("sys-1");
    expect(row().tabIndex).toBe(-1);
  });

  it("the approvals link is out of the tab order while the row is inactive and in it once the row has focus", () => {
    localStorage.setItem("triologue_language", "en");
    renderBanner(approvalContent, { rowTabStop: false });
    const link = screen.getByRole("link", { name: /Approvals/ });

    expect(link.tabIndex).toBe(-1);
    focusEl(row());
    expect(link.tabIndex).toBe(0);
    expect(link.hasAttribute("tabindex")).toBe(false);

    fireEvent.blur(row());
    expect(link.tabIndex).toBe(-1);
  });

  it("has no message actions", () => {
    renderBanner(approvalContent);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});
