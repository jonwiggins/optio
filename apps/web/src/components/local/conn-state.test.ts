import { describe, it, expect } from "vitest";
import { altArrowSequence, isMacPlatform, isShiftEnter, SHIFT_ENTER_SEQUENCE } from "./conn-state";

const key = (overrides: Partial<Parameters<typeof isShiftEnter>[0]> = {}) => ({
  type: "keydown",
  key: "Enter",
  shiftKey: true,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...overrides,
});

describe("isShiftEnter", () => {
  it("matches the bare Shift+Enter keydown", () => {
    expect(isShiftEnter(key())).toBe(true);
  });

  it("ignores keyup and keypress so the chord fires once", () => {
    expect(isShiftEnter(key({ type: "keyup" }))).toBe(false);
    expect(isShiftEnter(key({ type: "keypress" }))).toBe(false);
  });

  it("leaves plain Enter to xterm", () => {
    expect(isShiftEnter(key({ shiftKey: false }))).toBe(false);
  });

  it("leaves the rail's Ctrl/⌘+Shift+Enter chord alone", () => {
    expect(isShiftEnter(key({ ctrlKey: true }))).toBe(false);
    expect(isShiftEnter(key({ metaKey: true }))).toBe(false);
    expect(isShiftEnter(key({ altKey: true }))).toBe(false);
  });

  it("leaves Shift+Enter to an input method that is composing", () => {
    expect(isShiftEnter(key({ isComposing: true }))).toBe(false);
    expect(isShiftEnter(key({ keyCode: 229 }))).toBe(false);
    expect(isShiftEnter(key({ isComposing: false, keyCode: 13 }))).toBe(true);
  });

  it("sends ESC CR, the sequence `claude /terminal-setup` installs", () => {
    expect(SHIFT_ENTER_SEQUENCE).toBe("\x1b\r");
  });
});

describe("altArrowSequence", () => {
  const alt = (k: string, overrides: Partial<Parameters<typeof altArrowSequence>[0]> = {}) => ({
    type: "keydown",
    key: k,
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: true,
    ...overrides,
  });

  it("sends the shell's word jumps for ⌥←/⌥→ on a Mac and leaves ⌥↑/⌥↓ as Alt+arrows", () => {
    expect(altArrowSequence(alt("ArrowLeft"), true)).toBe("\x1bb");
    expect(altArrowSequence(alt("ArrowRight"), true)).toBe("\x1bf");
    expect(altArrowSequence(alt("ArrowUp"), true)).toBeNull();
    expect(altArrowSequence(alt("ArrowDown"), true)).toBeNull();
  });

  it("sends Ctrl+arrow for Alt+arrow off a Mac", () => {
    expect(altArrowSequence(alt("ArrowLeft"), false)).toBe("\x1b[1;5D");
    expect(altArrowSequence(alt("ArrowRight"), false)).toBe("\x1b[1;5C");
    expect(altArrowSequence(alt("ArrowUp"), false)).toBe("\x1b[1;5A");
    expect(altArrowSequence(alt("ArrowDown"), false)).toBe("\x1b[1;5B");
  });

  it("leaves every other chord and event to xterm.js", () => {
    for (const mac of [true, false]) {
      expect(altArrowSequence(alt("ArrowLeft", { altKey: false }), mac)).toBeNull();
      expect(altArrowSequence(alt("ArrowLeft", { shiftKey: true }), mac)).toBeNull();
      expect(altArrowSequence(alt("ArrowLeft", { ctrlKey: true }), mac)).toBeNull();
      expect(altArrowSequence(alt("ArrowLeft", { metaKey: true }), mac)).toBeNull();
      expect(altArrowSequence(alt("ArrowLeft", { type: "keyup" }), mac)).toBeNull();
      expect(altArrowSequence(alt("a"), mac)).toBeNull();
    }
  });

  it("leaves the arrows to an input method that is composing", () => {
    for (const mac of [true, false]) {
      expect(altArrowSequence(alt("ArrowLeft", { isComposing: true }), mac)).toBeNull();
      expect(altArrowSequence(alt("ArrowLeft", { keyCode: 229 }), mac)).toBeNull();
      expect(
        altArrowSequence(alt("ArrowLeft", { isComposing: false, keyCode: 37 }), mac),
      ).not.toBeNull();
    }
  });

  it("counts a Mac as xterm.js does", () => {
    expect(isMacPlatform("MacIntel")).toBe(true);
    expect(isMacPlatform("iPad")).toBe(false);
    expect(isMacPlatform("Linux x86_64")).toBe(false);
    expect(isMacPlatform("Win32")).toBe(false);
  });
});
