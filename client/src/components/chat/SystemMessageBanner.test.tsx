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

/**
 * Readability and overflow of the banner (class contract, same kind of pin as
 * mobileTouchTargets.test.tsx: jsdom has no layout engine and no Tailwind, so
 * the rows pin the classes the compiled CSS turns into behaviour, and a browser
 * measures the rendering at 390 px and the contrast).
 *  - the risk level needs the darker amber in the light theme (amber-600 is
 *    3.07:1 on the banner's amber-50, amber-700 is 4.84:1); the dark theme
 *    keeps its amber-400;
 *  - long ids and one long word wrap inside the row with `wrap-anywhere`
 *    (`overflow-wrap: anywhere`), which breaks only when a word does not fit
 *    and so keeps a short id whole; `break-all` would break short ids too and
 *    `break-words` does not shrink the flex item, so neither is allowed here.
 */
// The long ids and the word carry no hyphen, slash or space, which would let a line break by itself.
const longConnectorId = "salesforceconnectorx0123456789abcdef0123456789abcdef";
const longActionId = "upsertAccountFromBatchRun0123456789abcdef0123456789abcd";
const longApprovalContent = JSON.stringify({
  type: "approval_request",
  connectorId: longConnectorId,
  actionId: longActionId,
  riskLevel: "high",
});
const longWord = "systemnotificationaboutthelinkedprojectbeingarchivedbytheowner0123456789abcdefghij";

describe("the banner stays readable and inside the feed width", () => {
  it.each([
    ["light", "text-amber-700", "text-amber-600"],
    ["dark", "text-amber-400", "text-amber-600"],
  ])("%s theme: the risk level reads %s and never %s", (theme, wanted, forbidden) => {
    localStorage.setItem("triologue_theme", theme);
    localStorage.setItem("triologue_language", "en");
    const { container } = renderBanner(approvalContent);
    const risk = Array.from(container.querySelectorAll("span")).find(
      (s) => s.textContent === "(High risk)",
    ) as HTMLElement;
    expect(risk.className).toContain(wanted);
    expect(risk.className).not.toContain(forbidden);
  });

  it.each([
    ["approval_request ids", longApprovalContent, `${longConnectorId}/${longActionId}`],
    ["plain text with one long word", longWord, longWord],
  ])("%s: the text span wraps anywhere and never with break-all", (_name, content, text) => {
    const { container } = renderBanner(content);
    const span = screen.getByText(text) as HTMLElement;
    expect(span.className).toContain("wrap-anywhere");
    expect(span.className).not.toContain("break-all");
    expect(container.textContent).toContain(text);
  });

  it("keeps the approvals link visible and its size next to a long id", () => {
    localStorage.setItem("triologue_language", "en");
    renderBanner(longApprovalContent);
    const link = screen.getByRole("link", { name: /Approvals/ });
    expect(link.className).toContain("shrink-0");
    expect(link.className).toContain("text-xs");
  });
});

describe("the approval banner says the risk as a phrase", () => {
  it.each([
    ["de", "critical", "Kritisches Risiko"],
    ["en", "high", "High risk"],
    ["en", "severe", "Unknown risk"],
  ])("%s / %s", (lang, riskLevel, phrase) => {
    localStorage.setItem("triologue_language", lang);
    renderBanner(
      JSON.stringify({ type: "approval_request", connectorId: "github", actionId: "merge", riskLevel }),
    );
    expect(screen.getByText(`(${phrase})`)).toBeTruthy();
  });
});
