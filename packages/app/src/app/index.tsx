import React from "react";
import { Redirect, type Href } from "expo-router";
import { useRouteLocationSelector } from "@/navigation/route-location";
import { StartupSplashScreen } from "@/screens/startup-splash-screen";
import { useEarliestOnlineHostServerId, useHostRuntimeBootstrapState } from "@/app/_layout";
import {
  resolveStartupRoute,
  resolveWorkspaceSelectionStatus,
} from "@/navigation/host-runtime-bootstrap";
import { useHostRegistryStatus, useHosts } from "@/runtime/host-runtime";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import {
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useShellSeam } from "@/shell/use-shell-seam";
import { SHELL } from "@/shell/routes";

const isDesktop = shouldUseDesktopDaemon();

export default function Index() {
  const pathname = useRouteLocationSelector((location) => location.pathname);
  const bootstrapState = useHostRuntimeBootstrapState();
  const anyOnlineHostServerId = useEarliestOnlineHostServerId();
  const hosts = useHosts();
  const hostRegistryStatus = useHostRegistryStatus();
  const workspaceSelection = useLastWorkspaceSelection();
  const isWorkspaceSelectionLoaded = useIsLastWorkspaceSelectionHydrated();
  const workspaceSelectionServerId = workspaceSelection?.serverId ?? null;
  const workspaceSelectionWorkspaceId = workspaceSelection?.workspaceId ?? null;
  const hasHydratedWorkspaceSelectionHost = useHasHydratedWorkspaces(workspaceSelectionServerId);
  const workspaceSelectionExists = useWorkspaceExists(
    workspaceSelectionServerId,
    workspaceSelectionWorkspaceId,
  );

  const shellSeam = useShellSeam();
  // F2: branch only after settings rehydrate — the Redirect unmounts Index on its
  // first frame, stranding a persisted shellMode off-switch. C8: group root, and
  // (shell)/_layout's initialRouteName (last focused tab, else 默认启动) picks the tab.
  if (shellSeam.pending) return <StartupSplashScreen />;
  if (shellSeam.active) return <Redirect href={SHELL.root as Href} />;

  const startupRoute = resolveStartupRoute({
    route: { kind: "index", pathname },
    startupBlocker: bootstrapState.startupBlocker,
    hostRegistryStatus,
    hosts,
    anyOnlineHostServerId,
    workspaceSelection,
    workspaceSelectionStatus: resolveWorkspaceSelectionStatus({
      hasHydratedWorkspaces: hasHydratedWorkspaceSelectionHost,
      workspaceExists: workspaceSelectionExists,
    }),
    isWorkspaceSelectionLoaded,
    isWaitingForHost: bootstrapState.isWaitingForHost,
    isWaitingForSetup: bootstrapState.isWaitingForSetup,
  });

  const splash = <StartupSplashScreen bootstrapState={isDesktop ? bootstrapState : undefined} />;
  if (startupRoute.kind === "redirect") {
    // The loading screen stays up until the target route paints; a redirect alone renders nothing.
    return (
      <>
        {splash}
        <Redirect href={startupRoute.href} />
      </>
    );
  }

  return splash;
}
