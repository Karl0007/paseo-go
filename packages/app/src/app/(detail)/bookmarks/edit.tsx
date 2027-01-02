// 内网网页书签表单屏: 新建 / 编辑 / 浏览器顶栏一键收藏均走同一表单。
import { useCallback, useEffect, useState } from "react";
import { ScrollView, Switch, Text, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useToast } from "@/contexts/toast-context";
import { SHELL_I18N_NAMESPACE } from "@/shell/i18n";
import { SHELL } from "@/shell/routes";
import { detailBack } from "@/shell/detail-back";
import {
  normalizeWebBookmarkUrl,
  usePaseoGoWebBookmarksStore,
  type ShellWebBookmark,
} from "@/shell/stores/web-bookmarks";

const ThemedSwitch = withUnistyles(Switch, (theme) => ({
  trackColor: { false: theme.colors.surface3, true: theme.colors.accent },
  thumbColor: theme.colors.surface0,
}));

function BookmarkFormBody({
  bookmark,
  initialUrl,
  initialTitle,
  initialDesktopMode,
  onSaved,
}: {
  bookmark: ShellWebBookmark | null;
  initialUrl: string;
  initialTitle: string;
  initialDesktopMode: boolean;
  onSaved: () => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const toast = useToast();
  const [title, setTitle] = useState(bookmark?.title ?? initialTitle);
  const [url, setUrl] = useState(bookmark?.url ?? initialUrl);
  const [note, setNote] = useState(bookmark?.note ?? "");
  const [desktopMode, setDesktopMode] = useState(bookmark?.desktopMode ?? initialDesktopMode);
  const [pinned, setPinned] = useState(bookmark?.pinned ?? false);
  const [urlError, setUrlError] = useState<string | null>(null);

  const handleSave = useCallback(() => {
    const normalized = normalizeWebBookmarkUrl(url);
    if (!normalized) {
      setUrlError(t("bookmarks.errors.invalidUrl"));
      return;
    }
    setUrlError(null);
    const store = usePaseoGoWebBookmarksStore.getState();
    const payload = {
      title,
      url: normalized,
      note,
      desktopMode,
      pinned,
    };
    if (bookmark) {
      store.updateBookmark(bookmark.id, payload);
      toast.show(t("bookmarks.toast.updated"));
    } else {
      store.addBookmark(payload);
      toast.show(t("bookmarks.toast.saved"));
    }
    onSaved();
  }, [bookmark, desktopMode, note, onSaved, pinned, t, title, toast, url]);

  return (
    <ScrollView
      style={styles.body}
      contentContainerStyle={styles.bodyContent}
      keyboardShouldPersistTaps="handled"
      testID="shell-bookmark-form"
    >
      <View style={styles.field}>
        <Text style={styles.fieldLabel}>{t("bookmarks.titleField")}</Text>
        <FormTextInput
          size="md"
          initialValue={bookmark?.title ?? initialTitle}
          onChangeText={setTitle}
          placeholder={t("bookmarks.titlePlaceholder")}
          testID="shell-bookmark-title-input"
        />
      </View>

      <View style={styles.field}>
        <Text style={styles.fieldLabel}>{t("bookmarks.urlField")}</Text>
        <FormTextInput
          size="md"
          initialValue={bookmark?.url ?? initialUrl}
          onChangeText={setUrl}
          placeholder={t("bookmarks.urlPlaceholder")}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          testID="shell-bookmark-url-input"
        />
        {urlError ? <Text style={styles.fieldError}>{urlError}</Text> : null}
      </View>

      <View style={styles.field}>
        <Text style={styles.fieldLabel}>{t("bookmarks.noteField")}</Text>
        <FormTextInput
          size="md"
          initialValue={bookmark?.note ?? ""}
          onChangeText={setNote}
          placeholder={t("bookmarks.notePlaceholder")}
          testID="shell-bookmark-note-input"
        />
      </View>

      <View style={styles.toggleCard}>
        <View style={styles.toggleRow}>
          <View style={styles.toggleTextWrap}>
            <Text style={styles.toggleTitle}>{t("bookmarks.desktopModeField")}</Text>
            <Text style={styles.toggleHint}>{t("bookmarks.desktopModeHint")}</Text>
          </View>
          <ThemedSwitch
            value={desktopMode}
            onValueChange={setDesktopMode}
            accessibilityLabel={t("bookmarks.desktopModeField")}
            testID="shell-bookmark-desktop-switch"
          />
        </View>
        <View style={styles.divider} />
        <View style={styles.toggleRow}>
          <View style={styles.toggleTextWrap}>
            <Text style={styles.toggleTitle}>{t("bookmarks.pinnedField")}</Text>
            <Text style={styles.toggleHint}>{t("bookmarks.pinnedHint")}</Text>
          </View>
          <ThemedSwitch
            value={pinned}
            onValueChange={setPinned}
            accessibilityLabel={t("bookmarks.pinnedField")}
            testID="shell-bookmark-pinned-switch"
          />
        </View>
      </View>

      <Button variant="default" onPress={handleSave} testID="shell-bookmark-save">
        {t("bookmarks.save")}
      </Button>
    </ScrollView>
  );
}

export default function DetailBookmarkEditScreen() {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{
    id?: string;
    url?: string;
    title?: string;
    desktopMode?: string;
  }>();

  const [hydrated, setHydrated] = useState(() => usePaseoGoWebBookmarksStore.persist.hasHydrated());
  useEffect(
    () => usePaseoGoWebBookmarksStore.persist.onFinishHydration(() => setHydrated(true)),
    [],
  );

  const bookmark = usePaseoGoWebBookmarksStore((state) =>
    params.id ? (state.items.find((item) => item.id === params.id) ?? null) : null,
  );
  const handleBack = useCallback(() => detailBack(SHELL.common), []);

  const headerTitle = bookmark ? t("bookmarks.editTitle") : t("bookmarks.newTitle");
  return (
    <View style={styles.screen}>
      <View
        style={[styles.header, { paddingTop: insets.top + 8 }]}
        testID="shell-bookmark-edit-header"
      >
        <PressHighlight
          onPress={handleBack}
          accessibilityRole="button"
          hitSlop={8}
          style={styles.back}
          testID="shell-bookmark-edit-back"
        >
          <ChevronLeft size={22} color={styles.backIcon.color} />
        </PressHighlight>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {headerTitle}
        </Text>
      </View>
      {hydrated ? (
        <BookmarkFormBody
          bookmark={bookmark}
          initialUrl={typeof params.url === "string" ? params.url : ""}
          initialTitle={typeof params.title === "string" ? params.title : ""}
          initialDesktopMode={params.desktopMode === "1"}
          onSaved={handleBack}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
  },
  back: {
    padding: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  backIcon: {
    color: theme.colors.foreground,
  },
  headerTitle: {
    flex: 1,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    padding: theme.spacing[4],
    gap: theme.spacing[4],
  },
  field: {
    gap: theme.spacing[2],
  },
  fieldLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  fieldError: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
  toggleCard: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  },
  toggleTextWrap: {
    flex: 1,
    gap: 2,
  },
  toggleTitle: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  toggleHint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: theme.colors.border,
  },
}));
