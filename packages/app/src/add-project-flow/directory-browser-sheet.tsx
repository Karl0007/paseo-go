import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ScrollView as RNScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import CornerDownRight from "lucide-react-native/icons/corner-down-right";
import Folder from "lucide-react-native/icons/folder";
import HardDrive from "lucide-react-native/icons/hard-drive";
import House from "lucide-react-native/icons/house";
import Search from "lucide-react-native/icons/search";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostQuery } from "@/data/host-query";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { shortenPath } from "@/utils/shorten-path";
import {
  browserParentDirectory,
  buildBreadcrumbs,
  buildDirectoryBrowserEntries,
  buildQuickJumpRoots,
  detectHostWindowsStyle,
  filterDirectoryBrowserEntries,
  isDirectPathInput,
  normalizeBrowsePath,
  pathComparisonKey,
  type DirectoryBreadcrumb,
  type DirectoryBrowserEntry,
  type DirectoryQuickJumpRoot,
} from "./directory-browser-model";
import { parentDirectory } from "./options";

const SNAP_POINTS = ["90%"];
const DESKTOP_HEIGHT = 560;
const EMPTY_ENTRIES: DirectoryBrowserEntry[] = [];

const ThemedSearch = withUnistyles(Search);
const ThemedFolder = withUnistyles(Folder);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedCornerDownRight = withUnistyles(CornerDownRight);
const ThemedSpinner = withUnistyles(LoadingSpinner, (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
}));
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentColor = (theme: Theme) => ({ color: theme.colors.accent });
const searchIcon = <ThemedSearch size={ICON_SIZE.md} uniProps={mutedColor} />;

export interface DirectoryBrowserSheetProps {
  visible: boolean;
  hostId: string | null;
  initialPath: string;
  recommendedPaths: readonly string[];
  title: string;
  confirmLabel: string;
  onSelect: (path: string) => void;
  onClose: () => void;
  testID?: string;
}

function FolderRow({
  entry,
  index,
  onOpen,
}: {
  entry: DirectoryBrowserEntry;
  index: number;
  onOpen: (path: string) => void;
}) {
  const handlePress = useCallback(() => onOpen(entry.path), [entry.path, onOpen]);
  const style = useMemo(() => [styles.folderRow, index > 0 && settingsStyles.rowBorder], [index]);
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={entry.name}
      onPress={handlePress}
      style={style}
      highlightStyle={styles.folderRowActive}
      testID={`directory-browser-entry-${encodeURIComponent(entry.path)}`}
    >
      <View style={styles.folderIconSlot}>
        <ThemedFolder size={16} uniProps={mutedColor} />
      </View>
      <Text style={styles.folderName} numberOfLines={1}>
        {entry.name}
      </Text>
      <ThemedChevronRight size={15} uniProps={mutedColor} />
    </PressHighlight>
  );
}

function BreadcrumbItemView({
  crumb,
  index,
  isLast,
  onNavigate,
}: {
  crumb: DirectoryBreadcrumb;
  index: number;
  isLast: boolean;
  onNavigate: (path: string) => void;
}) {
  const handlePress = useCallback(() => onNavigate(crumb.path), [crumb.path, onNavigate]);
  const textStyle = useMemo(() => [styles.crumbText, isLast && styles.crumbTextActive], [isLast]);
  return (
    <View style={styles.breadcrumbItem}>
      {index > 0 ? <ThemedChevronRight size={13} uniProps={mutedColor} /> : null}
      <PressHighlight
        accessibilityRole="button"
        accessibilityLabel={crumb.label}
        onPress={handlePress}
        disabled={isLast}
        style={styles.crumbButton}
        highlightStyle={styles.folderRowActive}
        testID={`directory-browser-crumb-${index}`}
      >
        <Text style={textStyle} numberOfLines={1}>
          {crumb.label}
        </Text>
      </PressHighlight>
    </View>
  );
}

function QuickJumpIcon({
  kind,
  active,
}: {
  kind: DirectoryQuickJumpRoot["kind"];
  active: boolean;
}) {
  const color = active ? styles.quickChipTextActive.color : styles.quickChipText.color;
  if (kind === "home") return <House size={12} color={color} />;
  if (kind === "drive") return <HardDrive size={12} color={color} />;
  return null;
}

function QuickJumpChip({
  item,
  active,
  onNavigate,
}: {
  item: DirectoryQuickJumpRoot;
  active: boolean;
  onNavigate: (path: string) => void;
}) {
  const handlePress = useCallback(() => onNavigate(item.path), [item.path, onNavigate]);
  const accessibilityState = useMemo(() => ({ selected: active }), [active]);
  const chipStyle = useMemo(() => [styles.quickChip, active && styles.quickChipActive], [active]);
  const labelStyle = useMemo(
    () => [styles.quickChipText, active && styles.quickChipTextActive],
    [active],
  );
  return (
    <PressHighlight
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      style={chipStyle}
      highlightStyle={styles.folderRowActive}
      testID={`directory-browser-quick-${encodeURIComponent(item.path)}`}
    >
      <QuickJumpIcon kind={item.kind} active={active} />
      <Text style={labelStyle} numberOfLines={1}>
        {item.label}
      </Text>
    </PressHighlight>
  );
}

function DirectoryBrowserListBody({
  isLoading,
  errorMessage,
  visibleEntries,
  hasFilterQuery,
  onNavigate,
  onRetry,
  testID,
}: {
  isLoading: boolean;
  errorMessage: string | null;
  visibleEntries: readonly DirectoryBrowserEntry[];
  hasFilterQuery: boolean;
  onNavigate: (path: string) => void;
  onRetry: () => void;
  testID: string;
}): ReactNode {
  if (isLoading) {
    return (
      <View style={[settingsStyles.card, styles.noticeCard]} testID={`${testID}-loading`}>
        <ThemedSpinner size={15} />
        <Text style={styles.noticeText}>Loading folders...</Text>
      </View>
    );
  }
  if (errorMessage) {
    return (
      <View style={[settingsStyles.card, styles.noticeCard]} testID={`${testID}-error`}>
        <Text style={styles.noticeError}>{errorMessage}</Text>
        <Button variant="secondary" size="sm" onPress={onRetry}>
          Retry
        </Button>
      </View>
    );
  }
  if (visibleEntries.length === 0) {
    return (
      <View style={[settingsStyles.card, styles.noticeCard]} testID={`${testID}-empty`}>
        <Text style={styles.noticeText}>
          {hasFilterQuery
            ? "No matching subfolders"
            : "No subfolders — tap the button below to use this folder"}
        </Text>
      </View>
    );
  }
  return (
    <View style={[settingsStyles.card, styles.listCard]}>
      <ScrollView
        keyboardShouldPersistTaps="always"
        showsVerticalScrollIndicator={false}
        testID={`${testID}-list`}
      >
        {visibleEntries.map((entry, index) => (
          <FolderRow key={entry.path} entry={entry} index={index} onOpen={onNavigate} />
        ))}
      </ScrollView>
    </View>
  );
}

function useDirectoryBrowserQueries(input: {
  visible: boolean;
  hostId: string | null;
  currentDir: string;
}) {
  const { visible, hostId, currentDir } = input;
  // Resolve the host's real home path once per host so `~` expands into real breadcrumbs
  // and lets the user step Up to parent directories even when the host has no projects yet.
  const homeQuery = useHostQuery({
    serverId: hostId,
    queryKey: ["directory-browser-home", hostId],
    read: async (hostClient) => {
      const payload = await hostClient.getDirectorySuggestions({
        query: "~/",
        includeDirectories: true,
        includeFiles: false,
        limit: 1,
      });
      const first = payload.entries?.find((entry) => entry.kind === "directory")?.path ?? null;
      return first ? parentDirectory(first) : null;
    },
    enabled: visible && Boolean(hostId),
    dataShape: "value",
    retry: false,
    staleTimeMs: 5 * 60_000,
  });

  const childrenQuery = useHostQuery({
    serverId: hostId,
    queryKey: ["directory-browser-children", hostId, currentDir],
    read: async (hostClient) => {
      const payload = await hostClient.getDirectorySuggestions({
        cwd: currentDir,
        query: "",
        includeDirectories: true,
        includeFiles: false,
        limit: 100,
      });
      return {
        entries: buildDirectoryBrowserEntries(currentDir, payload.entries ?? []),
        error: payload.error ?? null,
      };
    },
    enabled: visible && Boolean(hostId) && currentDir.length > 0,
    dataShape: "value",
    retry: false,
    staleTimeMs: 15_000,
  });

  return { homeDir: homeQuery.data ?? null, childrenQuery };
}

export function DirectoryBrowserSheet({
  visible,
  hostId,
  initialPath,
  recommendedPaths,
  title,
  confirmLabel,
  onSelect,
  onClose,
  testID = "directory-browser-sheet",
}: DirectoryBrowserSheetProps) {
  const isCompact = useIsCompactFormFactor();
  const [currentDir, setCurrentDir] = useState(() => normalizeBrowsePath(initialPath));
  const [filterText, setFilterText] = useState("");
  const [inputResetKey, setInputResetKey] = useState(0);

  // Re-seed whenever the sheet opens on a (possibly new) starting folder or host.
  useEffect(() => {
    if (!visible) return;
    setCurrentDir(normalizeBrowsePath(initialPath));
    setFilterText("");
    setInputResetKey((key) => key + 1);
  }, [visible, initialPath, hostId]);

  const { homeDir, childrenQuery } = useDirectoryBrowserQueries({ visible, hostId, currentDir });

  useEffect(() => {
    if (visible && currentDir === "~" && homeDir) {
      setCurrentDir(normalizeBrowsePath(homeDir));
    }
  }, [visible, currentDir, homeDir]);

  const navigateTo = useCallback((nextPath: string) => {
    setCurrentDir(normalizeBrowsePath(nextPath));
    setFilterText("");
    setInputResetKey((key) => key + 1);
  }, []);

  const parentDir = useMemo(
    () => browserParentDirectory(currentDir, homeDir),
    [currentDir, homeDir],
  );
  const handleGoUp = useCallback(() => {
    if (parentDir) navigateTo(parentDir);
  }, [navigateTo, parentDir]);

  const breadcrumbs = useMemo(() => buildBreadcrumbs(currentDir), [currentDir]);
  const isWindows = useMemo(
    () => detectHostWindowsStyle(currentDir, homeDir, recommendedPaths),
    [currentDir, homeDir, recommendedPaths],
  );
  const quickRoots = useMemo(
    () =>
      buildQuickJumpRoots({
        currentDir,
        homeDir,
        recommendedPaths,
        isWindows,
      }),
    [currentDir, homeDir, isWindows, recommendedPaths],
  );

  const directPathTarget = useMemo(
    () => (isDirectPathInput(filterText) ? normalizeBrowsePath(filterText) : null),
    [filterText],
  );
  const handleGoDirectPath = useCallback(() => {
    if (directPathTarget) navigateTo(directPathTarget);
  }, [directPathTarget, navigateTo]);

  const allEntries = childrenQuery.data?.entries ?? EMPTY_ENTRIES;
  const visibleEntries = useMemo(
    () => (directPathTarget ? allEntries : filterDirectoryBrowserEntries(allEntries, filterText)),
    [allEntries, directPathTarget, filterText],
  );

  const currentKey = useMemo(() => pathComparisonKey(currentDir), [currentDir]);
  const handleConfirm = useCallback(() => {
    onSelect(currentDir);
    onClose();
  }, [currentDir, onClose, onSelect]);
  const handleRetry = useCallback(() => {
    void childrenQuery.refetch();
  }, [childrenQuery]);

  const errorMessage =
    childrenQuery.data?.error ?? (childrenQuery.isError ? "Unable to list folders" : null);
  const isLoading = childrenQuery.isPending && !childrenQuery.data && !errorMessage;

  const header = useMemo(
    () => ({
      title,
      titleTestID: `${testID}-title`,
    }),
    [testID, title],
  );

  const footer = useMemo(
    () => (
      <View style={isCompact ? styles.footerCompact : styles.footerWide}>
        <Text
          style={styles.footerPath}
          numberOfLines={1}
          ellipsizeMode="middle"
          testID={`${testID}-current-path`}
        >
          {shortenPath(currentDir)}
        </Text>
        <Button
          variant="default"
          onPress={handleConfirm}
          style={isCompact ? styles.confirmCompact : styles.confirmWide}
          testID={`${testID}-confirm`}
        >
          {confirmLabel}
        </Button>
      </View>
    ),
    [confirmLabel, currentDir, handleConfirm, isCompact, testID],
  );

  const upButtonStyle = useMemo(
    () => [styles.upButton, !parentDir && styles.upButtonDisabled],
    [parentDir],
  );
  const directJumpStyle = useMemo(() => [settingsStyles.card, styles.directJumpRow], []);

  return (
    <AdaptiveModalSheet
      visible={visible}
      onClose={onClose}
      header={header}
      footer={footer}
      footerContainerStyle={isCompact ? styles.footerContainerCompact : undefined}
      snapPoints={SNAP_POINTS}
      desktopHeight={DESKTOP_HEIGHT}
      scrollable={false}
      contentStyle={styles.content}
      testID={testID}
    >
      {/* Breadcrumb bar + Up button */}
      <View style={styles.breadcrumbBar}>
        <PressHighlight
          onPress={handleGoUp}
          disabled={!parentDir}
          accessibilityRole="button"
          accessibilityLabel="Parent folder"
          style={upButtonStyle}
          highlightStyle={styles.folderRowActive}
          testID={`${testID}-up`}
        >
          <ArrowUp
            size={15}
            color={parentDir ? styles.upIcon.color : styles.upIconDisabled.color}
          />
        </PressHighlight>
        <RNScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.breadcrumbScroll}
          keyboardShouldPersistTaps="always"
        >
          {breadcrumbs.map((crumb, index) => (
            <BreadcrumbItemView
              key={crumb.path}
              crumb={crumb}
              index={index}
              isLast={index === breadcrumbs.length - 1}
              onNavigate={navigateTo}
            />
          ))}
        </RNScrollView>
      </View>

      {/* Quick-jump roots: Home, Windows drives / POSIX root, recent project parents */}
      <RNScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.quickStrip}
        contentContainerStyle={styles.quickStripContent}
        keyboardShouldPersistTaps="always"
      >
        {quickRoots.map((item) => (
          <QuickJumpChip
            key={item.path}
            item={item}
            active={pathComparisonKey(item.path) === currentKey}
            onNavigate={navigateTo}
          />
        ))}
      </RNScrollView>

      {/* Filter current folder OR jump directly to a typed/pasted path */}
      <FormTextInput
        key={inputResetKey}
        initialValue=""
        onChangeText={setFilterText}
        onSubmitEditing={directPathTarget ? handleGoDirectPath : undefined}
        leading={searchIcon}
        placeholder="Filter folders or enter a path"
        accessibilityLabel="Filter folders or enter a path"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType={directPathTarget ? "go" : "search"}
        testID={`${testID}-filter`}
      />

      {/* Subfolder list */}
      <View style={styles.listFrame}>
        {directPathTarget ? (
          <PressHighlight
            accessibilityRole="button"
            onPress={handleGoDirectPath}
            style={directJumpStyle}
            highlightStyle={styles.folderRowActive}
            testID={`${testID}-go-direct`}
          >
            <ThemedCornerDownRight size={16} uniProps={accentColor} />
            <Text style={styles.directJumpText} numberOfLines={1} ellipsizeMode="middle">
              Go to {directPathTarget}
            </Text>
          </PressHighlight>
        ) : null}

        <DirectoryBrowserListBody
          isLoading={isLoading}
          errorMessage={errorMessage}
          visibleEntries={visibleEntries}
          hasFilterQuery={filterText.trim().length > 0 && !directPathTarget}
          onNavigate={navigateTo}
          onRetry={handleRetry}
          testID={testID}
        />
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: {
    gap: theme.spacing[3],
  },
  breadcrumbBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 36,
  },
  upButton: {
    width: 34,
    height: 34,
    borderRadius: theme.borderRadius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  upButtonDisabled: {
    opacity: 0.4,
  },
  upIcon: {
    color: theme.colors.foreground,
  },
  upIconDisabled: {
    color: theme.colors.foregroundMuted,
  },
  breadcrumbScroll: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[2],
  },
  breadcrumbItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  crumbButton: {
    paddingHorizontal: theme.spacing[1.5],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  crumbText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  crumbTextActive: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.semibold,
  },
  quickStrip: {
    flexGrow: 0,
    flexShrink: 0,
  },
  quickStripContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingRight: theme.spacing[2],
  },
  quickChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1.5],
    borderRadius: theme.borderRadius.full,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  quickChipActive: {
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.surface2,
  },
  quickChipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  quickChipTextActive: {
    color: theme.colors.accent,
    fontWeight: theme.fontWeight.medium,
  },
  listFrame: {
    flex: 1,
    minHeight: 0,
    gap: theme.spacing[2],
  },
  directJumpRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
  },
  directJumpText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accent,
  },
  listCard: {
    flex: 1,
    minHeight: 0,
    overflow: "hidden",
  },
  folderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[3],
  },
  folderRowActive: {
    backgroundColor: theme.colors.surface2,
  },
  folderIconSlot: {
    width: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  folderName: {
    flex: 1,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  noticeCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[4],
  },
  noticeText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  noticeError: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
    textAlign: "center",
  },
  footerContainerCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  footerCompact: {
    gap: theme.spacing[2],
  },
  footerWide: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  footerPath: {
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  confirmCompact: {
    width: "100%",
  },
  confirmWide: {
    minWidth: 160,
  },
}));
