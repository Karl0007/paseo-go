// 常用 screen body: 内网网页/控制台 + ⚡ 快捷指令 + ★ 收藏文件。
// 独立于「工作区」（专注主机/项目/文件树）之外，聚合日常高频入口，并与内置
// Tailscale WebView 浏览器打通；横屏/平板复用到左侧分栏。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated from "react-native-reanimated";
import { router, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Globe from "lucide-react-native/icons/globe";
import Plus from "lucide-react-native/icons/plus";
import Shield from "lucide-react-native/icons/shield";
import Star from "lucide-react-native/icons/star";
import Zap from "lucide-react-native/icons/zap";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useToast } from "@/contexts/toast-context";
import { useAggregatedAgents } from "@/hooks/use-aggregated-agents";
import { useProjects } from "@/hooks/use-projects";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { SHELL_I18N_NAMESPACE } from "@/shell/i18n";
import {
  DETAIL,
  SHELL_TAB,
  shellBookmarkEditHref,
  shellBrowserHref,
  shellCommandEditHref,
} from "@/shell/routes";
import { useShellHostStatuses } from "@/shell/runtime/use-shell-host-statuses";
import { ShellTabHeader } from "@/shell/components/shell-tab-header";
import { WorkspaceFavoriteRow } from "@/shell/components/workspace-favorite-row";
import { WorkspaceCommandRow } from "@/shell/components/workspace-command-row";
import { WebBookmarkRow } from "@/shell/components/web-bookmark-row";
import {
  CommandWorkspacePickerSheet,
  type CommandWorkspaceOption,
} from "@/shell/components/command-workspace-picker";
import { useShellCommandRunner } from "@/shell/commands/use-shell-command-runner";
import { usePaseoGoArchiveStore } from "@/shell/stores/archive";
import { usePaseoGoCommandsStore, type ShellCommand } from "@/shell/stores/commands";
import { usePaseoGoFavoritesStore } from "@/shell/stores/favorites";
import {
  normalizeWebBookmarkUrl,
  sortWebBookmarks,
  usePaseoGoWebBookmarksStore,
  type ShellWebBookmark,
} from "@/shell/stores/web-bookmarks";
import { usePaseoGoTsnetStore } from "@/shell/tsnet/store";
import { buildWorkspaceTree } from "@/shell/workspace/derive";
import { RING_SLOT_COMMON, ringTabPathForSlot, type RingSlot } from "@/shell/gestures/tab-ring";
import { useShellRingSwipe } from "@/shell/gestures/use-shell-ring-swipe";
import { subscribeRailRetap } from "@/shell/tablet/rail-events";
import { confirmDialog } from "@/utils/confirm-dialog";

function SectionBar({
  title,
  actionLabel,
  onAction,
  actionTestID,
  iconKind,
}: {
  title: string;
  actionLabel?: string;
  onAction?: () => void;
  actionTestID?: string;
  iconKind: "web" | "command" | "favorite";
}) {
  let icon = <Star size={13} color={styles.sectionHeaderText.color} />;
  if (iconKind === "web") {
    icon = <Globe size={13} color={styles.sectionHeaderText.color} />;
  } else if (iconKind === "command") {
    icon = <Zap size={13} color={styles.sectionHeaderText.color} />;
  }
  return (
    <View style={styles.sectionBar}>
      <View style={styles.sectionTitleWrap}>
        {icon}
        <Text style={styles.sectionHeaderText}>{title}</Text>
      </View>
      {actionLabel && onAction ? (
        <PressHighlight
          style={styles.sectionAction}
          onPress={onAction}
          accessibilityRole="button"
          testID={actionTestID}
        >
          <Plus size={14} color={styles.accentColor.color} />
          <Text style={styles.sectionActionText}>{actionLabel}</Text>
        </PressHighlight>
      ) : null}
    </View>
  );
}

function QuickLaunchCard({
  inputResetKey,
  hasUrl,
  onUrlChange,
  onLaunch,
  tsnetAvailable,
  tsnetRunning,
  tsnetIp,
  onOpenTailscale,
}: {
  inputResetKey: number;
  hasUrl: boolean;
  onUrlChange: (value: string) => void;
  onLaunch: () => void;
  tsnetAvailable: boolean;
  tsnetRunning: boolean;
  tsnetIp?: string;
  onOpenTailscale: () => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  return (
    <View style={styles.launchCard}>
      <View style={styles.launchRow}>
        <View style={styles.launchInputWrap}>
          <FormTextInput
            key={inputResetKey}
            size="sm"
            initialValue=""
            onChangeText={onUrlChange}
            onSubmitEditing={onLaunch}
            placeholder={t("common.quickUrlPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="go"
            testID="shell-common-quick-url-input"
          />
        </View>
        <Button
          variant="default"
          size="sm"
          disabled={!hasUrl}
          onPress={onLaunch}
          testID="shell-common-quick-url-go"
        >
          {t("common.quickUrlOpen")}
        </Button>
      </View>
      {tsnetAvailable ? (
        <PressHighlight
          style={styles.tsnetPill}
          onPress={onOpenTailscale}
          accessibilityRole="button"
          testID="shell-common-tsnet-status"
        >
          <Shield
            size={14}
            color={tsnetRunning ? styles.accentColor.color : styles.mutedColor.color}
          />
          <Text style={styles.tsnetPillText} numberOfLines={1}>
            {tsnetRunning
              ? t("common.tsnetReady", { ip: tsnetIp || "Tailnet" })
              : t("common.tsnetOff")}
          </Text>
          <ChevronRight size={14} color={styles.mutedColor.color} />
        </PressHighlight>
      ) : null}
    </View>
  );
}

function EmptyHintCard({ text, testID }: { text: string; testID: string }) {
  return (
    <View style={styles.emptyCard} testID={testID}>
      <Text style={styles.emptyCardText}>{text}</Text>
    </View>
  );
}

export function CommonScreenBody() {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const toast = useToast();

  const scrollRef = useRef<ScrollView | null>(null);
  useEffect(
    () =>
      subscribeRailRetap((section) => {
        if (section === "common") scrollRef.current?.scrollTo({ y: 0, animated: true });
      }),
    [],
  );

  const hosts = useHosts();
  const { projects } = useProjects();
  const { agents } = useAggregatedAgents();
  const sessions = useSessionStore((state) => state.sessions);
  const archivedIds = usePaseoGoArchiveStore((state) => state.archivedIds);
  const hostIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const statuses = useShellHostStatuses(hostIds);
  const hostsById = useMemo(
    () => new Map(hosts.map((host) => [host.serverId, host] as const)),
    [hosts],
  );

  const bookmarks = usePaseoGoWebBookmarksStore((state) => state.items);
  const togglePinned = usePaseoGoWebBookmarksStore((state) => state.togglePinned);
  const removeBookmark = usePaseoGoWebBookmarksStore((state) => state.removeBookmark);
  const touchVisited = usePaseoGoWebBookmarksStore((state) => state.touchVisited);
  const sortedBookmarks = useMemo(() => sortWebBookmarks(bookmarks), [bookmarks]);

  const commands = usePaseoGoCommandsStore((state) => state.items);
  const favorites = usePaseoGoFavoritesStore((state) => state.items);
  const { runningId, pickerCommand, requestRun, selectWorkspace, closePicker, remove } =
    useShellCommandRunner();

  const tsnetAvailable = usePaseoGoTsnetStore((state) => state.available);
  const tsnetStatus = usePaseoGoTsnetStore((state) => state.status);

  const [quickUrl, setQuickUrl] = useState("");
  const [quickUrlResetKey, setQuickUrlResetKey] = useState(0);

  const workspacePaths = useMemo(() => {
    const paths = new Map<string, string>();
    for (const [serverId, session] of Object.entries(sessions)) {
      for (const descriptor of session.workspaces.values()) {
        const directory = descriptor.workspaceDirectory || descriptor.projectRootPath || "";
        if (directory) paths.set(`${serverId}:${descriptor.id}`, directory);
      }
    }
    return paths;
  }, [sessions]);

  const pickerOptions = useMemo<CommandWorkspaceOption[]>(() => {
    if (!pickerCommand) return [];
    const sections = buildWorkspaceTree({
      hosts,
      statuses,
      projects,
      agents,
      workspacePaths,
      archivedIds,
    });
    const section = sections.find((entry) => entry.serverId === pickerCommand.hostId);
    if (!section) return [];
    const options: CommandWorkspaceOption[] = [];
    for (const projectRow of section.projects) {
      for (const worktree of projectRow.worktrees) {
        options.push({
          workspaceId: worktree.workspaceId,
          name: worktree.name,
          projectName: projectRow.name,
        });
      }
    }
    return options;
  }, [agents, archivedIds, hosts, pickerCommand, projects, statuses, workspacePaths]);

  const handleOpenTailscale = useCallback(() => {
    router.push(DETAIL.tailscale as Href);
  }, []);

  const handleQuickLaunch = useCallback(() => {
    const normalized = normalizeWebBookmarkUrl(quickUrl);
    if (!normalized) {
      toast.show(t("bookmarks.errors.invalidUrl"));
      return;
    }
    setQuickUrl("");
    setQuickUrlResetKey((k) => k + 1);
    router.push(shellBrowserHref({ url: normalized }));
  }, [quickUrl, t, toast]);

  const handleAddBookmark = useCallback(() => {
    router.push(shellBookmarkEditHref());
  }, []);

  const handleOpenBookmark = useCallback(
    (bookmark: ShellWebBookmark) => {
      touchVisited(bookmark.id);
      router.push(
        shellBrowserHref({
          url: bookmark.url,
          title: bookmark.title,
          desktopMode: bookmark.desktopMode,
          bookmarkId: bookmark.id,
        }),
      );
    },
    [touchVisited],
  );

  const handleTogglePinBookmark = useCallback(
    (bookmark: ShellWebBookmark) => {
      togglePinned(bookmark.id);
    },
    [togglePinned],
  );

  const handleEditBookmark = useCallback((bookmark: ShellWebBookmark) => {
    router.push(shellBookmarkEditHref({ id: bookmark.id }));
  }, []);

  const handleRemoveBookmark = useCallback(
    (bookmark: ShellWebBookmark) => {
      void (async () => {
        const confirmed = await confirmDialog({
          title: t("bookmarks.menu.deleteConfirmTitle"),
          message: t("bookmarks.menu.deleteConfirmMessage", { title: bookmark.title }),
          confirmLabel: t("bookmarks.menu.deleteConfirm"),
          cancelLabel: t("bookmarks.menu.deleteCancel"),
          destructive: true,
        });
        if (!confirmed) return;
        removeBookmark(bookmark.id);
        toast.show(t("bookmarks.toast.deleted", { title: bookmark.title }));
      })();
    },
    [removeBookmark, t, toast],
  );

  const handleNewCommand = useCallback(() => {
    router.push(shellCommandEditHref());
  }, []);

  const handleEditCommand = useCallback((command: ShellCommand) => {
    router.push(shellCommandEditHref(command.id));
  }, []);

  const handleRemoveCommand = useCallback(
    (command: ShellCommand) => {
      void remove(command);
    },
    [remove],
  );

  const handleRingSlot = useCallback((target: RingSlot) => {
    router.navigate(ringTabPathForSlot(target) as Href);
  }, []);
  const ring = useShellRingSwipe({
    section: SHELL_TAB.common,
    slot: RING_SLOT_COMMON,
    blocked: false,
    onSwitchSlot: handleRingSlot,
  });

  return (
    <View style={styles.screen}>
      <ShellTabHeader title={t("common.title")} />
      <GestureDetector gesture={ring.gesture}>
        <Animated.View
          collapsable={false}
          style={[styles.swipeSurface, ring.surfaceStyle]}
          onLayout={ring.onSurfaceLayout}
        >
          <ScrollView
            ref={scrollRef}
            style={styles.scroll}
            contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled"
            testID="shell-common-list"
          >
            <QuickLaunchCard
              inputResetKey={quickUrlResetKey}
              hasUrl={quickUrl.trim().length > 0}
              onUrlChange={setQuickUrl}
              onLaunch={handleQuickLaunch}
              tsnetAvailable={tsnetAvailable}
              tsnetRunning={tsnetStatus.running}
              tsnetIp={tsnetStatus.tailnetIp4 || tsnetStatus.dnsName}
              onOpenTailscale={handleOpenTailscale}
            />

            <SectionBar
              title={t("common.webSection")}
              iconKind="web"
              actionLabel={t("common.addWeb")}
              onAction={handleAddBookmark}
              actionTestID="shell-common-add-bookmark"
            />
            {sortedBookmarks.length === 0 ? (
              <EmptyHintCard text={t("common.webEmpty")} testID="shell-common-web-empty" />
            ) : (
              <View style={styles.listCard}>
                {sortedBookmarks.map((bookmark) => (
                  <WebBookmarkRow
                    key={bookmark.id}
                    bookmark={bookmark}
                    onOpen={handleOpenBookmark}
                    onTogglePin={handleTogglePinBookmark}
                    onEdit={handleEditBookmark}
                    onRemove={handleRemoveBookmark}
                  />
                ))}
              </View>
            )}

            <SectionBar
              title={t("common.commandsSection")}
              iconKind="command"
              actionLabel={t("workspace.newCommand")}
              onAction={handleNewCommand}
              actionTestID="shell-common-new-command"
            />
            {commands.length === 0 ? (
              <EmptyHintCard
                text={t("common.commandsEmpty")}
                testID="shell-common-commands-empty"
              />
            ) : (
              <View style={styles.listCard}>
                {commands.map((command) => (
                  <WorkspaceCommandRow
                    key={command.id}
                    command={command}
                    hostLabel={hostsById.get(command.hostId)?.label ?? command.hostId}
                    dimmed={(statuses.get(command.hostId) ?? "connecting") !== "online"}
                    running={runningId === command.id}
                    onRun={requestRun}
                    onEdit={handleEditCommand}
                    onRemove={handleRemoveCommand}
                  />
                ))}
              </View>
            )}

            <SectionBar title={t("common.favoritesSection")} iconKind="favorite" />
            {favorites.length === 0 ? (
              <EmptyHintCard
                text={t("common.favoritesEmpty")}
                testID="shell-common-favorites-empty"
              />
            ) : (
              <View style={styles.listCard}>
                {favorites.map((favorite) => (
                  <WorkspaceFavoriteRow
                    key={`${favorite.hostId}:${favorite.path}`}
                    favorite={favorite}
                    hostLabel={hostsById.get(favorite.hostId)?.label ?? favorite.hostId}
                    dimmed={(statuses.get(favorite.hostId) ?? "connecting") !== "online"}
                  />
                ))}
              </View>
            )}
          </ScrollView>
        </Animated.View>
      </GestureDetector>
      <CommandWorkspacePickerSheet
        open={pickerCommand !== null}
        options={pickerOptions}
        onSelect={selectWorkspace}
        onClose={closePicker}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  swipeSurface: {
    flex: 1,
    overflow: "hidden",
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[3],
    paddingBottom: theme.spacing[8],
    gap: theme.spacing[2],
  },
  launchCard: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  launchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  launchInputWrap: {
    flex: 1,
  },
  tsnetPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  tsnetPillText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  sectionBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: theme.spacing[3],
    paddingHorizontal: theme.spacing[1],
  },
  sectionTitleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  sectionHeaderText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foregroundMuted,
    textTransform: "uppercase",
  },
  sectionAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  sectionActionText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accent,
  },
  accentColor: {
    color: theme.colors.accent,
  },
  mutedColor: {
    color: theme.colors.foregroundMuted,
  },
  listCard: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  emptyCard: {
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderStyle: "dashed",
    borderColor: theme.colors.border,
  },
  emptyCardText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundExtraMuted,
    lineHeight: 19,
  },
}));
