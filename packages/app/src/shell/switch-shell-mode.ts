import { router, type Href } from "expo-router";
import { SHELL } from "@/shell/routes";
import { usePaseoGoSettingsStore } from "@/shell/stores/settings";

export interface ShellModeSwitchRouter {
  canDismiss?: () => boolean;
  dismissAll?: () => void;
  replace: (href: Href) => void;
}

/**
 * Persist the shell-mode preference and immediately transition the root route between
 * Paseo Go (`SHELL.root`) and the official startup dispatcher (`/`).
 */
export function applyShellModeToggle(
  enabled: boolean,
  navRouter: ShellModeSwitchRouter = router,
): void {
  usePaseoGoSettingsStore.getState().setShellMode(enabled);
  if (navRouter.canDismiss?.()) {
    navRouter.dismissAll?.();
  }
  navRouter.replace((enabled ? SHELL.root : "/") as Href);
}
