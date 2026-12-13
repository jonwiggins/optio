import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkLayout } from "./use-work-layout";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("New work layout", () => {
  it("keeps the preference across visits and separates accounts and local use", () => {
    const { result, rerender } = renderHook(
      ({ id, local }: { id: string | null; local: boolean }) => useWorkLayout(id, local),
      { initialProps: { id: "sam" as string | null, local: false } },
    );
    expect(result.current.layout).toBe("standard");
    act(() => result.current.setLayout("compact"));
    rerender({ id: "alex", local: false });
    expect(result.current.layout).toBe("standard");
    rerender({ id: null, local: true });
    expect(result.current.layout).toBe("standard");
    act(() => result.current.setLayout("compact"));
    rerender({ id: null, local: false });
    expect(result.current.layout).toBe("standard");
    rerender({ id: "sam", local: false });
    expect(result.current.layout).toBe("compact");
    act(() => result.current.setLayout("standard"));
    expect(renderHook(() => useWorkLayout("sam", false)).result.current.layout).toBe("standard");
    expect(renderHook(() => useWorkLayout(null, true)).result.current.layout).toBe("compact");
  });

  it("falls back to standard for an unknown preference", () => {
    localStorage.setItem("optio.newWork.layout.user.sam", "invalid");
    expect(renderHook(() => useWorkLayout("sam", false)).result.current.layout).toBe("standard");
  });

  it("still toggles with browser storage disabled", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { result } = renderHook(() => useWorkLayout("sam", false));
    expect(result.current.layout).toBe("standard");
    act(() => result.current.setLayout("compact"));
    expect(result.current.layout).toBe("compact");
  });
});
