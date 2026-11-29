import { expect } from "vitest";
import { screen, fireEvent } from "@testing-library/react";

/**
 * Asserts that a Select's trigger button carries the given field name and
 * that its open listbox is named by the same field. Closes the listbox again
 * so several Selects on one page can be checked in turn.
 */
export async function expectSelectNamed(
  name: string | RegExp,
  index = 0,
): Promise<HTMLElement> {
  const triggers = await screen.findAllByRole("button", { name });
  expect(triggers.length).toBeGreaterThan(index);
  const trigger = triggers[index];
  expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
  fireEvent.click(trigger);
  const listboxes = await screen.findAllByRole("listbox", { name });
  expect(listboxes.length).toBeGreaterThan(0);
  fireEvent.click(trigger);
  return trigger;
}
