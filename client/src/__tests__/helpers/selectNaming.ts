import { expect } from "vitest";
import { screen, fireEvent } from "@testing-library/react";

/**
 * Asserts that a Select's trigger carries the given accessible name (the
 * field, the optional row identity and the current value) and that its open
 * listbox is named by the field alone. Closes the listbox again so several
 * Selects on one page can be checked in turn.
 */
export async function expectSelectNamed(
  triggerName: string | RegExp,
  listboxName: string | RegExp,
  index = 0,
): Promise<HTMLElement> {
  const triggers = await screen.findAllByRole("button", { name: triggerName });
  expect(triggers.length).toBeGreaterThan(index);
  const trigger = triggers[index];
  expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");

  // A field named by a <label> opens its Select when the label is clicked.
  const labelId = trigger.getAttribute("aria-labelledby")?.split(" ")[0];
  const label = labelId ? document.getElementById(labelId) : null;
  if (label) {
    expect(label.tagName).toBe("LABEL");
    fireEvent.click(label);
    expect(await screen.findAllByRole("listbox", { name: listboxName })).not.toHaveLength(0);
    fireEvent.click(trigger);
  }

  fireEvent.click(trigger);
  const listboxes = await screen.findAllByRole("listbox", { name: listboxName });
  expect(listboxes.length).toBeGreaterThan(0);
  fireEvent.click(trigger);
  return trigger;
}
