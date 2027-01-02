// 常用 tab 内网网页书签行: 标题 + 网址/备注 + 置顶/桌面视图标记。
// Tap 直接打开内置 Tailnet WebView 浏览器；长按弹出 popover 菜单（打开/置顶/编辑/删除）。
import { useCallback, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import * as Haptics from "expo-haptics";
import ExternalLinkIcon from "lucide-react-native/icons/external-link";
import Globe from "lucide-react-native/icons/globe";
import Monitor from "lucide-react-native/icons/monitor";
import PenLine from "lucide-react-native/icons/pen-line";
import Pin from "lucide-react-native/icons/pin";
import Trash from "lucide-react-native/icons/trash";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { SHELL_I18N_NAMESPACE } from "@/shell/i18n";
import type { ShellWebBookmark } from "@/shell/stores/web-bookmarks";

const ThemedExternal = withUnistyles(ExternalLinkIcon, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedPin = withUnistyles(Pin, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedPenLine = withUnistyles(PenLine, (theme) => ({ color: theme.colors.foregroundMuted }));
const ThemedTrash = withUnistyles(Trash, (theme) => ({ color: theme.colors.destructive }));

type BookmarkMenuId = "open" | "pin" | "edit" | "delete";

function menuLeading(id: BookmarkMenuId): ReactElement {
  switch (id) {
    case "open":
      return <ThemedExternal size={16} />;
    case "pin":
      return <ThemedPin size={16} />;
    case "edit":
      return <ThemedPenLine size={16} />;
    case "delete":
      return <ThemedTrash size={16} />;
  }
}

function BookmarkMenuRow({
  id,
  label,
  run,
  testID,
}: {
  id: BookmarkMenuId;
  label: string;
  run: (id: BookmarkMenuId) => void;
  testID: string;
}): ReactElement {
  const onSelect = useCallback(() => run(id), [run, id]);
  return (
    <ContextMenuItem
      leading={menuLeading(id)}
      destructive={id === "delete"}
      onSelect={onSelect}
      testID={testID}
    >
      {label}
    </ContextMenuItem>
  );
}

export function WebBookmarkRow({
  bookmark,
  onOpen,
  onTogglePin,
  onEdit,
  onRemove,
}: {
  bookmark: ShellWebBookmark;
  onOpen: (bookmark: ShellWebBookmark) => void;
  onTogglePin: (bookmark: ShellWebBookmark) => void;
  onEdit: (bookmark: ShellWebBookmark) => void;
  onRemove: (bookmark: ShellWebBookmark) => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const handlePress = useCallback(() => onOpen(bookmark), [bookmark, onOpen]);
  const handleLongPress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
  }, []);
  const runMenuAction = useCallback(
    (id: BookmarkMenuId) => {
      if (id === "open") onOpen(bookmark);
      else if (id === "pin") onTogglePin(bookmark);
      else if (id === "edit") onEdit(bookmark);
      else onRemove(bookmark);
    },
    [bookmark, onEdit, onOpen, onRemove, onTogglePin],
  );

  const subtitle = bookmark.note ? `${bookmark.note} · ${bookmark.url}` : bookmark.url;
  return (
    <ContextMenu compactMode="popover">
      <ContextMenuTrigger
        onPress={handlePress}
        onLongPress={handleLongPress}
        accessibilityRole="button"
        accessibilityLabel={`${bookmark.title} · ${bookmark.url}`}
        testID={`shell-bookmark-row-${bookmark.id}`}
      >
        <View style={styles.row}>
          <Globe size={16} color={styles.globeColor.color} />
          <View style={styles.rowText}>
            <View style={styles.titleLine}>
              <Text style={styles.name} numberOfLines={1}>
                {bookmark.title}
              </Text>
              {bookmark.pinned ? <Pin size={12} color={styles.badgeColor.color} /> : null}
              {bookmark.desktopMode ? <Monitor size={12} color={styles.mutedColor.color} /> : null}
            </View>
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          </View>
        </View>
      </ContextMenuTrigger>
      <ContextMenuContent width={260}>
        <BookmarkMenuRow
          id="open"
          label={t("bookmarks.menu.open")}
          run={runMenuAction}
          testID={`shell-bookmark-menu-open-${bookmark.id}`}
        />
        <BookmarkMenuRow
          id="pin"
          label={bookmark.pinned ? t("bookmarks.menu.unpin") : t("bookmarks.menu.pin")}
          run={runMenuAction}
          testID={`shell-bookmark-menu-pin-${bookmark.id}`}
        />
        <BookmarkMenuRow
          id="edit"
          label={t("bookmarks.menu.edit")}
          run={runMenuAction}
          testID={`shell-bookmark-menu-edit-${bookmark.id}`}
        />
        <ContextMenuSeparator />
        <BookmarkMenuRow
          id="delete"
          label={t("bookmarks.menu.delete")}
          run={runMenuAction}
          testID={`shell-bookmark-menu-delete-${bookmark.id}`}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
  globeColor: {
    color: theme.colors.accent,
  },
  badgeColor: {
    color: theme.colors.accent,
  },
  mutedColor: {
    color: theme.colors.foregroundMuted,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  name: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  subtitle: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
