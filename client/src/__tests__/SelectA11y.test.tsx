// @vitest-environment jsdom
/**
 * The open Select listbox must have an accessible name for every caller,
 * without the call site passing anything extra: the name resolves through
 * the trigger button, which is either labelled by a `<label for>` (the id
 * prop wins over the generated one) or names itself from its content
 * (placeholder / selected option) when no id was passed.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Select } from "../components/ui/primitives/Select";

vi.mock("../contexts/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn() }),
}));

Element.prototype.scrollIntoView = vi.fn();

afterEach(() => {
  cleanup();
});

const OPTIONS = [
  { value: "standard", label: "Standard" },
  { value: "elevated", label: "Elevated" },
];

describe("Select listbox accessible name", () => {
  it("names the open listbox from the label of the labelled trigger", async () => {
    render(
      <>
        <label htmlFor="test-select">Trust level</label>
        <Select id="test-select" options={OPTIONS} value="standard" onChange={vi.fn()} />
      </>,
    );

    const trigger = screen.getByRole("button", { name: "Trust level" });
    expect(trigger.getAttribute("id")).toBe("test-select");
    fireEvent.click(trigger);

    expect(await screen.findByRole("listbox", { name: "Trust level" })).toBeTruthy();
  });

  it("names the open listbox from the trigger content when no id is passed", async () => {
    render(
      <Select options={OPTIONS} value="" onChange={vi.fn()} placeholder="Pick a level" />,
    );

    const trigger = screen.getByRole("button", { name: "Pick a level" });
    expect(trigger.getAttribute("id")).toBeTruthy();
    fireEvent.click(trigger);

    expect(await screen.findByRole("listbox", { name: "Pick a level" })).toBeTruthy();
  });
});

describe("Select aria-label prop", () => {
  it("names the trigger and the open listbox by the aria-label", async () => {
    render(
      <Select
        aria-label="Trust level"
        options={OPTIONS}
        value="standard"
        onChange={vi.fn()}
      />,
    );

    // The trigger name is the field plus the selected option; the listbox
    // is named by the field alone.
    const trigger = screen.getByRole("button", { name: "Trust level, Standard" });
    expect(trigger.getAttribute("aria-label")).toBe("Trust level, Standard");
    fireEvent.click(trigger);

    expect(await screen.findByRole("listbox", { name: "Trust level" })).toBeTruthy();
  });

  it("sets no aria-label on the trigger when the prop is not given", () => {
    render(<Select options={OPTIONS} value="standard" onChange={vi.fn()} />);

    const trigger = screen.getByRole("button", { name: "Standard" });
    expect(trigger.hasAttribute("aria-label")).toBe(false);
  });
});

describe("Select field plus value naming", () => {
  it("names the trigger by the field and the selected value, the listbox by the field", async () => {
    render(
      <>
        <label id="lvl-label" htmlFor="lvl">Trust level</label>
        <Select
          id="lvl"
          labelledBy="lvl-label"
          options={OPTIONS}
          value="elevated"
          onChange={vi.fn()}
        />
      </>,
    );

    const trigger = screen.getByRole("button", { name: "Trust level Elevated" });
    fireEvent.click(trigger);

    expect(await screen.findByRole("listbox", { name: "Trust level" })).toBeTruthy();
    expect(screen.queryByRole("listbox", { name: "Trust level Elevated" })).toBeNull();
  });

  it("uses the placeholder as the value when nothing is selected", () => {
    render(
      <>
        <label id="lvl-label" htmlFor="lvl">Trust level</label>
        <Select
          id="lvl"
          labelledBy="lvl-label"
          options={OPTIONS}
          value=""
          placeholder="Pick one"
          onChange={vi.fn()}
        />
      </>,
    );

    expect(screen.getByRole("button", { name: "Trust level Pick one" })).toBeTruthy();
  });

  it("adds the row identity from the context prop between the field and the value", () => {
    render(
      <Select
        aria-label="Status"
        context="Alpha"
        options={OPTIONS}
        value="standard"
        onChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Status, Alpha, Standard" })).toBeTruthy();
  });
});
