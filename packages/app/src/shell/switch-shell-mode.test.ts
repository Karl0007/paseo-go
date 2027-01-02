import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => {
  const storage = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        storage.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        storage.delete(key);
      }),
    },
  };
});

import { SHELL } from "@/shell/routes";
import { usePaseoGoSettingsStore } from "@/shell/stores/settings";
import { applyShellModeToggle } from "@/shell/switch-shell-mode";

beforeEach(() => {
  usePaseoGoSettingsStore.setState({ shellMode: null });
});

describe("applyShellModeToggle", () => {
  it("persists false, dismisses open modals/stack, and replaces with root dispatcher", () => {
    const dismissAll = vi.fn();
    const replace = vi.fn();
    applyShellModeToggle(false, {
      canDismiss: () => true,
      dismissAll,
      replace,
    });
    expect(usePaseoGoSettingsStore.getState().shellMode).toBe(false);
    expect(dismissAll).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/");
  });

  it("persists true and replaces with SHELL.root without dismissing when stack cannot dismiss", () => {
    const dismissAll = vi.fn();
    const replace = vi.fn();
    applyShellModeToggle(true, {
      canDismiss: () => false,
      dismissAll,
      replace,
    });
    expect(usePaseoGoSettingsStore.getState().shellMode).toBe(true);
    expect(dismissAll).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith(SHELL.root);
  });
});
