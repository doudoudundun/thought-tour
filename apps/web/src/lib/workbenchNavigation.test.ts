import { afterEach, expect, it, vi } from "vitest";
import { isStepNavigationKey } from "./workbenchNavigation.js";

class TestElement {
  constructor(
    private readonly selector: string,
    private readonly parent?: TestElement,
    readonly isContentEditable = false
  ) {}

  closest(selectors: string): TestElement | null {
    return selectors.split(",").map((selector) => selector.trim()).includes(this.selector)
      ? this : this.parent?.closest(selectors) ?? null;
  }
}

afterEach(() => vi.unstubAllGlobals());

it("leaves directional keys to focused controls and modal descendants", () => {
  vi.stubGlobal("Element", TestElement);
  for (const selector of [
    "input", "textarea", "select", "button", "a", "[role='button']", "[role='tab']", "[role='menuitem']",
    "[role='slider']", "[role='dialog']", "[aria-modal='true']", "dialog"
  ]) {
    const event = { key: "ArrowLeft", target: new TestElement("span", new TestElement(selector)) };
    expect(isStepNavigationKey(event as unknown as KeyboardEvent), selector).toBe(false);
  }
  for (const event of [
    { key: "ArrowRight", target: new TestElement("div", undefined, true) },
    { key: "ArrowRight", target: new TestElement("div"), ctrlKey: true },
    { key: "ArrowRight", target: new TestElement("div"), isComposing: true }
  ]) expect(isStepNavigationKey(event as unknown as KeyboardEvent)).toBe(false);
  expect(isStepNavigationKey({ key: "ArrowRight", target: new TestElement("main") } as unknown as KeyboardEvent)).toBe(true);
});
