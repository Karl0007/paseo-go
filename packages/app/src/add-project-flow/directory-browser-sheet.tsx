import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ScrollView as RNScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Check from "lucide-react-native/icons/check";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import CornerDownRight from "lucide-react-native/icons/corner-down-right";
import Folder from "lucide-react-native/icons/folder";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import HardDrive from "lucide-react-native/icons/hard-drive";
import House from "lucide-react-native/icons/house";
import Pencil from "lucide-react-native/icons/pencil";
import Search from "lucide-react-native/icons/search";
import Undo2 from "lucide-react-native/icons/undo-2";
import X from "lucide-react-native/icons/x";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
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
  isPathInsideOrEqual,
  normalizeBrowsePath,
  pathComparisonKey,
  resolveChildDirectoryPath,
  type CreatedFolderRecord,
  type DirectoryBreadcrumb,
  type DirectoryBrowserEntry,
  type DirectoryQuickJumpRoot,
} from "./directory-browser-model";
import { parentDirectory, validateNewFolderName } from "./options";

const SNAP_POINTS = ["90%"];
const DESKTOP_HEIGHT = 560;
const EMPTY_ENTRIES: DirectoryBrowserEntry[] = [];

const ThemedSearch = withUnistyles(Search);
const ThemedFolder = withUnistyles(Folder);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedCornerDownRight = withUnistyles(CornerDownRight);
const ThemedPencil = withUnistyles(Pencil);
const ThemedCheck = withUnistyles(Check);
const ThemedX = withUnistyles(X);
const ThemedUndo = withUnistyles(Undo2);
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

function AddressBar({
  currentDir,
  breadcrumbs,
  parentDir,
  canCreateFolder,
  creatingOpen,
  onGoUp,
  onNavigate,
  onToggleCreateFolder,
  testID,
}: {
  currentDir: string;
  breadcrumbs: readonly DirectoryBreadcrumb[];
  parentDir: string | null;
  canCreateFolder: boolean;
  creatingOpen: boolean;
  onGoUp: () => void;
  onNavigate: (path: string) => void;
  onToggleCreateFolder: () => void;
  testID: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(currentDir);
  const [editKey, setEditKey] = useState(0);

  const startEditing = useCallback(() => {
    setDraft(currentDir);
    setEditKey((key) => key + 1);
    setEditing(true);
  }, [currentDir]);

  const cancelEditing = useCallback(() => {
    setEditing(false);
  }, []);

  const commitEditing = useCallback(() => {
    const trimmed = draft.trim();
    setEditing(false);
    if (trimmed) onNavigate(trimmed);
  }, [draft, onNavigate]);

  // Leave edit mode automatically if navigation occurred via chips or other controls.
  useEffect(() => {
    setEditing(false);
  }, [currentDir]);

  const upButtonStyle = useMemo(
    () => [styles.barIconButton, !parentDir && styles.barIconButtonDisabled],
    [parentDir],
  );
  const createButtonStyle = useMemo(
    () => [
      styles.barIconButton,
      creatingOpen && styles.barIconButtonActive,
      !canCreateFolder && styles.barIconButtonDisabled,
    ],
    [canCreateFolder, creatingOpen],
  );

  return (
    <View style={styles.breadcrumbBar}>
      <PressHighlight
        onPress={onGoUp}
        disabled={!parentDir}
        accessibilityRole="button"
        accessibilityLabel="Parent folder"
        style={upButtonStyle}
        highlightStyle={styles.folderRowActive}
        testID={`${testID}-up`}
      >
        <ArrowUp
          size={15}
          color={parentDir ? styles.barIcon.color : styles.barIconDisabled.color}
        />
      </PressHighlight>

      {editing ? (
        <View style={styles.addressEditWrap}>
          <View style={styles.addressEditInput}>
            <FormTextInput
              key={editKey}
              size="sm"
              initialValue={draft}
              onChangeText={setDraft}
              onSubmitEditing={commitEditing}
              placeholder="Enter folder path"
              accessibilityLabel="Folder path"
              autoFocus
              selectTextOnFocus
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="go"
              testID={`${testID}-address-input`}
            />
          </View>
          <PressHighlight
            onPress={commitEditing}
            accessibilityRole="button"
            accessibilityLabel="Go to path"
            style={styles.barIconButton}
            highlightStyle={styles.folderRowActive}
            testID={`${testID}-address-commit`}
          >
            <ThemedCheck size={15} uniProps={accentColor} />
          </PressHighlight>
          <PressHighlight
            onPress={cancelEditing}
            accessibilityRole="button"
            accessibilityLabel="Cancel path edit"
            style={styles.barIconButton}
            highlightStyle={styles.folderRowActive}
            testID={`${testID}-address-cancel`}
          >
            <ThemedX size={15} uniProps={mutedColor} />
          </PressHighlight>
        </View>
      ) : (
        <View style={styles.addressBox}>
          <RNScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.breadcrumbScroller}
            contentContainerStyle={styles.breadcrumbScroll}
            keyboardShouldPersistTaps="always"
          >
            {breadcrumbs.map((crumb, index) => (
              <BreadcrumbItemView
                key={crumb.path}
                crumb={crumb}
                index={index}
                isLast={index === breadcrumbs.length - 1}
                onNavigate={onNavigate}
              />
            ))}
            <PressHighlight
              onPress={startEditing}
              accessibilityRole="button"
              accessibilityLabel="Edit folder path"
              style={styles.addressSpacer}
              highlightStyle={styles.folderRowActive}
              testID={`${testID}-address-spacer`}
            >
              <View style={styles.addressSpacerFill} />
            </PressHighlight>
          </RNScrollView>
          <PressHighlight
            onPress={startEditing}
            accessibilityRole="button"
            accessibilityLabel="Edit folder path"
            style={styles.addressEditButton}
            highlightStyle={styles.folderRowActive}
            testID={`${testID}-address-edit`}
          >
            <ThemedPencil size={13} uniProps={mutedColor} />
          </PressHighlight>
        </View>
      )}

      <PressHighlight
        onPress={onToggleCreateFolder}
        disabled={!canCreateFolder}
        accessibilityRole="button"
        accessibilityLabel="New folder"
        style={createButtonStyle}
        highlightStyle={styles.folderRowActive}
        testID={`${testID}-new-folder-toggle`}
      >
        <FolderPlus
          size={15}
          color={creatingOpen ? styles.barIconActive.color : styles.barIcon.color}
        />
      </PressHighlight>
    </View>
  );
}

function NewFolderInlineBar({
  busy,
  error,
  onCreate,
  onCancel,
  testID,
}: {
  busy: boolean;
  error: string | null;
  onCreate: (name: string) => void;
  onCancel: () => void;
  testID: string;
}) {
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const validationError = trimmed ? validateNewFolderName(name) : null;
  const canSubmit = Boolean(trimmed) && !validationError && !busy;
  const displayError = validationError ?? error;

  const handleSubmit = useCallback(() => {
    if (canSubmit) onCreate(trimmed);
  }, [canSubmit, onCreate, trimmed]);

  const confirmStyle = useMemo(
    () => [styles.barIconButton, !canSubmit && styles.barIconButtonDisabled],
    [canSubmit],
  );

  return (
    <View style={[settingsStyles.card, styles.inlineActionCard]} testID={`${testID}-new-folder`}>
      <View style={styles.inlineActionRow}>
        <View style={styles.addressEditInput}>
          <FormTextInput
            size="sm"
            initialValue=""
            onChangeText={setName}
            onSubmitEditing={handleSubmit}
            placeholder="New folder name"
            accessibilityLabel="New folder name"
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            invalid={Boolean(displayError)}
            returnKeyType="done"
            testID={`${testID}-new-folder-input`}
          />
        </View>
        <PressHighlight
          onPress={handleSubmit}
          disabled={!canSubmit}
          accessibilityRole="button"
          accessibilityLabel="Create folder"
          style={confirmStyle}
          highlightStyle={styles.folderRowActive}
          testID={`${testID}-new-folder-submit`}
        >
          {busy ? <ThemedSpinner size={14} /> : <ThemedCheck size={15} uniProps={accentColor} />}
        </PressHighlight>
        <PressHighlight
          onPress={onCancel}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Cancel new folder"
          style={styles.barIconButton}
          highlightStyle={styles.folderRowActive}
          testID={`${testID}-new-folder-cancel`}
        >
          <ThemedX size={15} uniProps={mutedColor} />
        </PressHighlight>
      </View>
      {displayError ? (
        <Text style={styles.inlineError} testID={`${testID}-new-folder-error`}>
          {displayError}
        </Text>
      ) : null}
    </View>
  );
}

function UndoCreatedFolderBar({
  createdCount,
  latest,
  busy,
  error,
  onUndo,
  testID,
}: {
  createdCount: number;
  latest: CreatedFolderRecord;
  busy: boolean;
  error: string | null;
  onUndo: () => void;
  testID: string;
}) {
  const countSuffix = createdCount > 1 ? ` (${createdCount})` : "";
  return (
    <View style={[settingsStyles.card, styles.undoCard]} testID={`${testID}-undo-bar`}>
      <View style={styles.undoRow}>
        <Text style={styles.undoLabel} numberOfLines={1} ellipsizeMode="middle">
          Created {latest.name}
          {countSuffix}
        </Text>
        <PressHighlight
          onPress={onUndo}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={`Undo creating ${latest.name}`}
          style={styles.undoButton}
          highlightStyle={styles.folderRowActive}
          testID={`${testID}-undo-button`}
        >
          {busy ? <ThemedSpinner size={13} /> : <ThemedUndo size={13} uniProps={accentColor} />}
          <Text style={styles.undoButtonText}>Undo</Text>
        </PressHighlight>
      </View>
      {error ? (
        <Text style={styles.inlineError} testID={`${testID}-undo-error`}>
          {error}
        </Text>
      ) : null}
    </View>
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

function useFolderMutations(input: {
  visible: boolean;
  hostId: string | null;
  currentDir: string;
  onNavigate: (path: string) => void;
}) {
  const { visible, hostId, currentDir, onNavigate } = input;
  const client = useHostRuntimeClient(hostId ?? "");
  const isConnected = useHostRuntimeIsConnected(hostId ?? "");
  const queryClient = useQueryClient();

  const [creatingOpen, setCreatingOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createdStack, setCreatedStack] = useState<CreatedFolderRecord[]>([]);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setCreatingOpen(false);
    setCreateError(null);
    setCreatedStack([]);
    setUndoError(null);
  }, [visible, hostId]);

  const toggleCreate = useCallback(() => {
    setCreateError(null);
    setCreatingOpen((open) => !open);
  }, []);

  const closeCreate = useCallback(() => {
    setCreateError(null);
    setCreatingOpen(false);
  }, []);

  const createFolder = useCallback(
    async (name: string) => {
      if (!client || !isConnected) {
        setCreateError("Host is offline");
        return;
      }
      setCreateBusy(true);
      setCreateError(null);
      try {
        const result = await client.createFileEntry({
          cwd: currentDir,
          parentPath: ".",
          name,
          kind: "directory",
        });
        if (!result.success || !result.path) {
          setCreateError(result.error ?? "Unable to create folder");
          return;
        }
        const fullPath = resolveChildDirectoryPath(currentDir, result.path);
        const record: CreatedFolderRecord = {
          parentDir: currentDir,
          relativePath: result.path,
          fullPath,
          name,
        };
        setCreatedStack((stack) => [...stack, record]);
        setUndoError(null);
        setCreatingOpen(false);
        await queryClient.invalidateQueries({
          queryKey: ["directory-browser-children", hostId, currentDir],
        });
        onNavigate(fullPath);
      } catch (error) {
        setCreateError(error instanceof Error ? error.message : "Unable to create folder");
      } finally {
        setCreateBusy(false);
      }
    },
    [client, currentDir, hostId, isConnected, onNavigate, queryClient],
  );

  const undoLatest = useCallback(async () => {
    const latest = createdStack[createdStack.length - 1];
    if (!latest) return;
    if (!client || !isConnected) {
      setUndoError("Host is offline");
      return;
    }
    setUndoBusy(true);
    setUndoError(null);
    try {
      // Safety guard: only delete a session-created folder if it is still completely empty.
      const listing = await client.listDirectory(latest.parentDir, latest.relativePath);
      if (listing.entries.length > 0) {
        setUndoError("Cannot undo: folder is no longer empty");
        return;
      }
      const deleted = await client.deleteFileEntry({
        cwd: latest.parentDir,
        path: latest.relativePath,
      });
      if (!deleted.success) {
        setUndoError(deleted.error ?? "Unable to remove folder");
        return;
      }
      setCreatedStack((stack) => stack.slice(0, -1));
      await queryClient.invalidateQueries({
        queryKey: ["directory-browser-children", hostId, latest.parentDir],
      });
      if (isPathInsideOrEqual(currentDir, latest.fullPath)) {
        onNavigate(latest.parentDir);
      }
    } catch (error) {
      setUndoError(error instanceof Error ? error.message : "Unable to undo folder creation");
    } finally {
      setUndoBusy(false);
    }
  }, [client, createdStack, currentDir, hostId, isConnected, onNavigate, queryClient]);

  return {
    canCreateFolder: Boolean(client && isConnected),
    creatingOpen,
    createBusy,
    createError,
    createdStack,
    undoBusy,
    undoError,
    toggleCreate,
    closeCreate,
    createFolder,
    undoLatest,
  };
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

  const mutations = useFolderMutations({ visible, hostId, currentDir, onNavigate: navigateTo });
  const handleCreateFolder = useCallback(
    (name: string) => {
      void mutations.createFolder(name);
    },
    [mutations],
  );
  const handleUndoLatest = useCallback(() => {
    void mutations.undoLatest();
  }, [mutations]);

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
    () => buildQuickJumpRoots({ currentDir, homeDir, recommendedPaths, isWindows }),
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
  const latestCreated = mutations.createdStack[mutations.createdStack.length - 1] ?? null;

  const header = useMemo(() => ({ title, titleTestID: `${testID}-title` }), [testID, title]);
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
      <AddressBar
        currentDir={currentDir}
        breadcrumbs={breadcrumbs}
        parentDir={parentDir}
        canCreateFolder={mutations.canCreateFolder}
        creatingOpen={mutations.creatingOpen}
        onGoUp={handleGoUp}
        onNavigate={navigateTo}
        onToggleCreateFolder={mutations.toggleCreate}
        testID={testID}
      />

      {mutations.creatingOpen ? (
        <NewFolderInlineBar
          busy={mutations.createBusy}
          error={mutations.createError}
          onCreate={handleCreateFolder}
          onCancel={mutations.closeCreate}
          testID={testID}
        />
      ) : null}

      {latestCreated ? (
        <UndoCreatedFolderBar
          createdCount={mutations.createdStack.length}
          latest={latestCreated}
          busy={mutations.undoBusy}
          error={mutations.undoError}
          onUndo={handleUndoLatest}
          testID={testID}
        />
      ) : null}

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

      <FormTextInput
        key={inputResetKey}
        initialValue=""
        onChangeText={setFilterText}
        onSubmitEditing={directPathTarget ? handleGoDirectPath : undefined}
        leading={searchIcon}
        placeholder="Filter subfolders or paste a path"
        accessibilityLabel="Filter subfolders or paste a path"
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType={directPathTarget ? "go" : "search"}
        testID={`${testID}-filter`}
      />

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
  barIconButton: {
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
  barIconButtonActive: {
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.surface2,
  },
  barIconButtonDisabled: {
    opacity: 0.4,
  },
  barIcon: {
    color: theme.colors.foreground,
  },
  barIconActive: {
    color: theme.colors.accent,
  },
  barIconDisabled: {
    color: theme.colors.foregroundMuted,
  },
  addressBox: {
    flex: 1,
    minWidth: 0,
    minHeight: 34,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: theme.borderRadius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    paddingLeft: theme.spacing[1.5],
    paddingRight: theme.spacing[1],
  },
  breadcrumbScroller: {
    flex: 1,
    minWidth: 0,
  },
  breadcrumbScroll: {
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
  },
  breadcrumbItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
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
  addressSpacer: {
    flexGrow: 1,
    minWidth: 24,
    height: 28,
    borderRadius: theme.borderRadius.sm,
  },
  addressSpacerFill: {
    flex: 1,
  },
  addressEditButton: {
    width: 26,
    height: 26,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  addressEditWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  addressEditInput: {
    flex: 1,
    minWidth: 0,
  },
  inlineActionCard: {
    padding: theme.spacing[2],
    gap: theme.spacing[1.5],
  },
  inlineActionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  inlineError: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
  undoCard: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    gap: theme.spacing[1],
  },
  undoRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  undoLabel: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  undoButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.sm,
  },
  undoButtonText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accent,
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
