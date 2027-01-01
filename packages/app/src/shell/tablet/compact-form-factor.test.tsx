// R2-04 (拍板 2a) regression: the OFFICIAL compact form factor must resolve from
// the RN-core window-dimensions subscription (Dimensions / useWindowDimensions),
// never Unistyles' stale `rt.breakpoint`. Upstream v0.23 migrated
// `useIsCompactFormFactor()` onto `useIsCompactViewport()` (md floor = 600pt),
// which listens to `Dimensions.addEventListener("change")` when mounted outside
// AppShellLayoutProvider and updates reactively on rotation in both directions.
// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const viewport = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { width: 375, height: 812, fontScale: 1, scale: 1 };
  return {
    state,
    listeners,
    setWidth(width: number) {
      state.width = width;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("react-native", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useWindowDimensions: () => viewport.state,
    Dimensions: {
      get: () => viewport.state,
      addEventListener: (_event: string, listener: () => void) => {
        viewport.listeners.add(listener);
        return { remove: () => viewport.listeners.delete(listener) };
      },
    },
  };
});

import { useIsCompactFormFactor } from "@/constants/layout";

describe("useIsCompactFormFactor (window-width source)", () => {
  it.each([
    // Upstream v0.23 md floor = 600dp: phone portrait 375 / 599 → compact,
    // 600 / MatePad portrait 640 / landscape 1024 → wide.
    [375, true],
    [599, true],
    [600, false],
    [640, false],
    [1024, false],
  ])("width %idp → compact=%s", (width, compact) => {
    viewport.setWidth(width);
    const { result } = renderHook(() => useIsCompactFormFactor());
    expect(result.current).toBe(compact);
  });

  it("a live rotation flips the verdict on re-render (no stale face)", () => {
    viewport.setWidth(375);
    const { result } = renderHook(() => useIsCompactFormFactor());
    expect(result.current).toBe(true);
    act(() => viewport.setWidth(1024));
    expect(result.current).toBe(false);
    act(() => viewport.setWidth(375));
    expect(result.current).toBe(true);
  });
});
