// 内置 Tailnet WebView 浏览器屏（单页全屏 + 顶栏）:
// - 挂载前自动通过 androidx.webkit.ProxyController 开启本进程 smart proxy（Tailnet 走
//   内置 tsnet，公网 CDN 走手机原网络/VPN），卸载时自动恢复，避免影响其他页面。
// - 顶栏提供：关闭返回 / 后退 / 前进 / 可编辑地址栏 / 刷新停止 / 桌面版 UA 切换 / 一键收藏。
// - 仅对 Tailnet 主机支持自签名 HTTPS 证书指纹确认与按主机持久化信任；公网无效证书一律拒绝。
// - 声明 setStackBackBlocked("shell-browser", true) 避免宽网页横滑误触发右滑退屏；Android
//   物理返回键优先网页内后退，退无可退时退出浏览器。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BackHandler, Linking, Text, View } from "react-native";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams, type Href } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import Bookmark from "lucide-react-native/icons/bookmark";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ExternalLinkIcon from "lucide-react-native/icons/external-link";
import Globe from "lucide-react-native/icons/globe";
import Lock from "lucide-react-native/icons/lock";
import Monitor from "lucide-react-native/icons/monitor";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import Smartphone from "lucide-react-native/icons/smartphone";
import XIcon from "lucide-react-native/icons/x";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useToast } from "@/contexts/toast-context";
import { detailBack } from "@/shell/detail-back";
import { setStackBackBlocked } from "@/shell/gestures/stack-back-gate";
import { SHELL_I18N_NAMESPACE } from "@/shell/i18n";
import { DETAIL, SHELL, shellBookmarkEditHref } from "@/shell/routes";
import {
  findWebBookmarkByUrl,
  normalizeWebBookmarkUrl,
  usePaseoGoWebBookmarksStore,
} from "@/shell/stores/web-bookmarks";
import { isTailnetHostname, rewriteUrlForTsnetBridge } from "@/shell/tsnet/routing";
import {
  collectPeerHostnames,
  getActiveTsnetBridgeEndpoint,
  usePaseoGoTsnetStore,
} from "@/shell/tsnet/store";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  isTsnetWebViewAvailable,
  TsnetWebView,
  type TsnetWebViewDownloadEvent,
  type TsnetWebViewErrorEvent,
  type TsnetWebViewHandle,
  type TsnetWebViewNavEvent,
  type TsnetWebViewProgressEvent,
  type TsnetWebViewSslErrorEvent,
} from "../../../modules/paseo-tsnet";

function extractDisplayHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function BrowserTopBar({
  topInset,
  editingUrl,
  editResetKey,
  currentUrl,
  pageTitle,
  canGoBack,
  canGoForward,
  loading,
  desktopMode,
  isBookmarked,
  onClose,
  onGoBack,
  onGoForward,
  onReloadOrStop,
  onStartEditUrl,
  onEditDraftChange,
  onSubmitEditUrl,
  onCancelEditUrl,
  onToggleDesktopMode,
  onBookmarkPress,
}: {
  topInset: number;
  editingUrl: boolean;
  editResetKey: number;
  currentUrl: string;
  pageTitle: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  desktopMode: boolean;
  isBookmarked: boolean;
  onClose: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onReloadOrStop: () => void;
  onStartEditUrl: () => void;
  onEditDraftChange: (text: string) => void;
  onSubmitEditUrl: () => void;
  onCancelEditUrl: () => void;
  onToggleDesktopMode: () => void;
  onBookmarkPress: () => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const isHttps = currentUrl.toLowerCase().startsWith("https://");
  const displayTitle =
    pageTitle.trim() || extractDisplayHost(currentUrl) || t("browser.titleFallback");

  if (editingUrl) {
    return (
      <View style={[styles.topBar, { paddingTop: topInset + 6 }]}>
        <View style={styles.urlEditWrap}>
          <FormTextInput
            key={editResetKey}
            size="sm"
            initialValue={currentUrl}
            onChangeText={onEditDraftChange}
            onSubmitEditing={onSubmitEditUrl}
            placeholder={t("browser.urlPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            selectTextOnFocus
            keyboardType="url"
            returnKeyType="go"
            testID="shell-browser-url-input"
          />
        </View>
        <Button variant="default" size="sm" onPress={onSubmitEditUrl} testID="shell-browser-url-go">
          {t("browser.go")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onPress={onCancelEditUrl}
          testID="shell-browser-url-cancel"
        >
          {t("browser.cancel")}
        </Button>
      </View>
    );
  }

  return (
    <View style={[styles.topBar, { paddingTop: topInset + 6 }]}>
      <PressHighlight
        style={styles.iconBtn}
        onPress={onClose}
        accessibilityRole="button"
        hitSlop={6}
        testID="shell-browser-close"
      >
        <ChevronLeft size={20} color={styles.iconColor.color} />
      </PressHighlight>
      <PressHighlight
        style={[styles.iconBtn, !canGoBack && styles.iconBtnDisabled]}
        onPress={onGoBack}
        disabled={!canGoBack}
        accessibilityRole="button"
        hitSlop={6}
        testID="shell-browser-back"
      >
        <ArrowLeft size={17} color={styles.iconColor.color} />
      </PressHighlight>
      <PressHighlight
        style={[styles.iconBtn, !canGoForward && styles.iconBtnDisabled]}
        onPress={onGoForward}
        disabled={!canGoForward}
        accessibilityRole="button"
        hitSlop={6}
        testID="shell-browser-forward"
      >
        <ArrowRight size={17} color={styles.iconColor.color} />
      </PressHighlight>

      <PressHighlight
        style={styles.addressPill}
        onPress={onStartEditUrl}
        accessibilityRole="button"
        testID="shell-browser-address-pill"
      >
        {isHttps ? (
          <Lock size={12} color={styles.accentColor.color} />
        ) : (
          <Globe size={12} color={styles.mutedColor.color} />
        )}
        <Text style={styles.addressText} numberOfLines={1}>
          {displayTitle}
        </Text>
      </PressHighlight>

      <PressHighlight
        style={styles.iconBtn}
        onPress={onReloadOrStop}
        accessibilityRole="button"
        hitSlop={6}
        testID="shell-browser-reload"
      >
        {loading ? (
          <XIcon size={17} color={styles.iconColor.color} />
        ) : (
          <RotateCw size={16} color={styles.iconColor.color} />
        )}
      </PressHighlight>

      <PressHighlight
        style={[styles.iconBtn, desktopMode && styles.iconBtnActive]}
        onPress={onToggleDesktopMode}
        accessibilityRole="button"
        hitSlop={6}
        testID="shell-browser-desktop-toggle"
      >
        {desktopMode ? (
          <Monitor size={16} color={styles.accentColor.color} />
        ) : (
          <Smartphone size={16} color={styles.mutedColor.color} />
        )}
      </PressHighlight>

      <PressHighlight
        style={styles.iconBtn}
        onPress={onBookmarkPress}
        accessibilityRole="button"
        hitSlop={6}
        testID="shell-browser-bookmark"
      >
        <Bookmark
          size={16}
          color={isBookmarked ? styles.accentColor.color : styles.mutedColor.color}
          fill={isBookmarked ? styles.accentColor.color : "none"}
        />
      </PressHighlight>
    </View>
  );
}

function UnsupportedBrowserFallback({
  url,
  onOpenExternal,
}: {
  url: string;
  onOpenExternal: () => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  return (
    <View style={styles.fallbackWrap} testID="shell-browser-unsupported">
      <Globe size={36} color={styles.mutedColor.color} />
      <Text style={styles.fallbackTitle}>{t("browser.unsupportedTitle")}</Text>
      <Text style={styles.fallbackHint}>{t("browser.unsupportedHint")}</Text>
      <Text style={styles.fallbackUrl} numberOfLines={2} selectable>
        {url}
      </Text>
      <Button variant="default" onPress={onOpenExternal} testID="shell-browser-open-external">
        <ExternalLinkIcon size={15} color={styles.primaryBtnText.color} />
        <Text style={styles.primaryBtnText}>{t("browser.openExternal")}</Text>
      </Button>
    </View>
  );
}

export default function DetailBrowserScreen() {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const params = useLocalSearchParams<{
    url?: string;
    title?: string;
    desktopMode?: string;
    bookmarkId?: string;
  }>();

  const initialUrl = useMemo(() => {
    const raw = typeof params.url === "string" ? params.url : "";
    return normalizeWebBookmarkUrl(raw) ?? "";
  }, [params.url]);

  const webViewRef = useRef<TsnetWebViewHandle | null>(null);
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const [pageTitle, setPageTitle] = useState(typeof params.title === "string" ? params.title : "");
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState(0);
  const [desktopMode, setDesktopMode] = useState(params.desktopMode === "1");
  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState(initialUrl);
  const [editResetKey, setEditResetKey] = useState(0);

  const webViewAvailable = useMemo(() => isTsnetWebViewAvailable(), []);
  const tsnetAvailable = usePaseoGoTsnetStore((s) => s.available);
  const tsnetEnabled = usePaseoGoTsnetStore((s) => s.enabled);
  const tsnetStatus = usePaseoGoTsnetStore((s) => s.status);
  const tsnetPeers = usePaseoGoTsnetStore((s) => s.peers);
  const syncWebViewProxy = usePaseoGoTsnetStore((s) => s.syncWebViewProxy);
  const bookmarks = usePaseoGoWebBookmarksStore((s) => s.items);

  const [proxyReady, setProxyReady] = useState(() => !webViewAvailable || !tsnetEnabled);

  // Prevent wide-dashboard horizontal swipes from triggering detail stack back.
  useEffect(() => {
    setStackBackBlocked("shell-browser", true);
    return () => {
      setStackBackBlocked("shell-browser", false);
    };
  }, []);

  // Enable process-local WebView smart proxy before loading the first Tailnet URL,
  // and clear it cleanly when leaving the browser screen.
  useEffect(() => {
    if (!webViewAvailable) {
      setProxyReady(true);
      return;
    }
    let cancelled = false;
    const shouldProxy = tsnetEnabled && tsnetStatus.proxyPort > 0;
    if (!shouldProxy) {
      setProxyReady(true);
      return;
    }
    setProxyReady(false);
    void (async () => {
      try {
        await syncWebViewProxy(true);
      } finally {
        if (!cancelled) setProxyReady(true);
      }
    })();
    return () => {
      cancelled = true;
      void syncWebViewProxy(false);
    };
  }, [syncWebViewProxy, tsnetEnabled, tsnetStatus.proxyPort, webViewAvailable]);

  // Android hardware back navigates back within WebView history first.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (editingUrl) {
        setEditingUrl(false);
        return true;
      }
      if (canGoBack && webViewRef.current) {
        void webViewRef.current.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [canGoBack, editingUrl]);

  const matchedBookmark = useMemo(
    () => findWebBookmarkByUrl(bookmarks, currentUrl),
    [bookmarks, currentUrl],
  );

  const isTargetTailnet = useMemo(() => {
    if (!currentUrl) return false;
    try {
      const host = new URL(currentUrl).hostname;
      return isTailnetHostname(host, {
        magicDnsSuffix: tsnetStatus.magicDnsSuffix,
        peerHostnames: collectPeerHostnames(tsnetPeers),
      });
    } catch {
      return false;
    }
  }, [currentUrl, tsnetPeers, tsnetStatus.magicDnsSuffix]);

  const handleClose = useCallback(() => detailBack(SHELL.common), []);
  const handleGoBack = useCallback(() => {
    void webViewRef.current?.goBack();
  }, []);
  const handleGoForward = useCallback(() => {
    void webViewRef.current?.goForward();
  }, []);
  const handleReloadOrStop = useCallback(() => {
    if (loading) void webViewRef.current?.stopLoading();
    else void webViewRef.current?.reload();
  }, [loading]);

  const handleStartEditUrl = useCallback(() => {
    setUrlDraft(currentUrl);
    setEditResetKey((k) => k + 1);
    setEditingUrl(true);
  }, [currentUrl]);

  const handleCancelEditUrl = useCallback(() => {
    setEditingUrl(false);
  }, []);

  const handleSubmitEditUrl = useCallback(() => {
    const normalized = normalizeWebBookmarkUrl(urlDraft);
    if (!normalized) {
      toast.show(t("bookmarks.errors.invalidUrl"));
      return;
    }
    setEditingUrl(false);
    setCurrentUrl(normalized);
    void webViewRef.current?.loadUrl(normalized);
  }, [t, toast, urlDraft]);

  const handleToggleDesktopMode = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setDesktopMode((prev) => {
      const next = !prev;
      toast.show(next ? t("browser.desktopOn") : t("browser.desktopOff"));
      return next;
    });
  }, [t, toast]);

  const handleBookmarkPress = useCallback(() => {
    if (matchedBookmark) {
      router.push(shellBookmarkEditHref({ id: matchedBookmark.id }));
      return;
    }
    router.push(
      shellBookmarkEditHref({
        url: currentUrl,
        title: pageTitle,
        desktopMode,
      }),
    );
  }, [currentUrl, desktopMode, matchedBookmark, pageTitle]);

  const handleOpenExternal = useCallback(() => {
    if (!currentUrl) return;
    void Linking.openURL(currentUrl).catch(() => {});
  }, [currentUrl]);

  const handleConfigureTailscale = useCallback(() => {
    router.push(DETAIL.tailscale as Href);
  }, []);

  const handleNavStateChange = useCallback((event: TsnetWebViewNavEvent) => {
    if (event.url) setCurrentUrl(event.url);
    if (event.title) setPageTitle(event.title);
    setCanGoBack(event.canGoBack);
    setCanGoForward(event.canGoForward);
    setLoading(event.loading);
  }, []);

  const handleProgress = useCallback((event: TsnetWebViewProgressEvent) => {
    setProgress(event.progress);
  }, []);

  const handleLoadError = useCallback(
    (event: TsnetWebViewErrorEvent) => {
      setLoading(false);
      if (event.description) {
        toast.show(t("browser.loadError", { description: event.description }));
      }
    },
    [t, toast],
  );

  const handleSslError = useCallback(
    (event: TsnetWebViewSslErrorEvent) => {
      if (!event.isTailnetHost) {
        toast.show(t("browser.sslPublicBlocked", { host: event.host }));
        return;
      }
      void (async () => {
        const confirmed = await confirmDialog({
          title: t("browser.sslTailnetTitle"),
          message: t("browser.sslTailnetMessage", {
            host: event.host,
            fingerprint: event.fingerprintSha256 || "unknown",
          }),
          confirmLabel: t("browser.sslTrust"),
          cancelLabel: t("browser.sslCancel"),
        });
        await webViewRef.current?.respondSslError(confirmed, confirmed);
      })();
    },
    [t, toast],
  );

  const handleDownloadRequest = useCallback(
    (event: TsnetWebViewDownloadEvent) => {
      const url = event.url;
      if (!url) return;
      const rewritten = rewriteUrlForTsnetBridge(url, getActiveTsnetBridgeEndpoint());
      toast.show(t("browser.downloadHint", { filename: event.filename || url }));
      void Linking.openURL(rewritten).catch(() => {});
    },
    [t, toast],
  );

  const showTsnetWarning = tsnetAvailable && isTargetTailnet && !tsnetStatus.running;
  const showProgressBar = loading && progress > 0 && progress < 100;

  let body: ReactNode;
  if (!webViewAvailable) {
    body = <UnsupportedBrowserFallback url={currentUrl} onOpenExternal={handleOpenExternal} />;
  } else if (proxyReady && initialUrl) {
    body = (
      <TsnetWebView
        ref={webViewRef}
        initialUrl={initialUrl}
        desktopMode={desktopMode}
        style={styles.webView}
        onNavigationStateChange={handleNavStateChange}
        onProgress={handleProgress}
        onLoadError={handleLoadError}
        onSslError={handleSslError}
        onDownloadRequest={handleDownloadRequest}
      />
    );
  } else {
    body = <View style={styles.webView} />;
  }

  return (
    <View style={styles.screen} testID="shell-browser-screen">
      <BrowserTopBar
        topInset={insets.top}
        editingUrl={editingUrl}
        editResetKey={editResetKey}
        currentUrl={currentUrl}
        pageTitle={pageTitle}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        loading={loading}
        desktopMode={desktopMode}
        isBookmarked={matchedBookmark !== null}
        onClose={handleClose}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onReloadOrStop={handleReloadOrStop}
        onStartEditUrl={handleStartEditUrl}
        onEditDraftChange={setUrlDraft}
        onSubmitEditUrl={handleSubmitEditUrl}
        onCancelEditUrl={handleCancelEditUrl}
        onToggleDesktopMode={handleToggleDesktopMode}
        onBookmarkPress={handleBookmarkPress}
      />

      {showProgressBar ? (
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${progress}%` }]} />
        </View>
      ) : null}

      {showTsnetWarning ? (
        <PressHighlight
          style={styles.warningBar}
          onPress={handleConfigureTailscale}
          accessibilityRole="button"
          testID="shell-browser-tsnet-warning"
        >
          <ShieldAlert size={14} color={styles.warningIcon.color} />
          <Text style={styles.warningText} numberOfLines={2}>
            {t("browser.tsnetNotReadyHint")}
          </Text>
          <Text style={styles.warningAction}>{t("browser.configureTailscale")}</Text>
        </PressHighlight>
      ) : null}

      {body}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1.5],
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
  },
  iconBtn: {
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  iconBtnActive: {
    backgroundColor: theme.colors.surface2,
  },
  iconBtnDisabled: {
    opacity: 0.35,
  },
  iconColor: {
    color: theme.colors.foreground,
  },
  accentColor: {
    color: theme.colors.accent,
  },
  mutedColor: {
    color: theme.colors.foregroundMuted,
  },
  addressPill: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    height: 32,
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  addressText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
  urlEditWrap: {
    flex: 1,
  },
  progressTrack: {
    height: 2,
    backgroundColor: theme.colors.surface2,
  },
  progressFill: {
    height: 2,
    backgroundColor: theme.colors.accent,
  },
  warningBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
  },
  warningIcon: {
    color: theme.colors.accent,
  },
  warningText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  warningAction: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.accent,
  },
  webView: {
    flex: 1,
  },
  fallbackWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
    gap: theme.spacing[3],
  },
  fallbackTitle: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  fallbackHint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
    lineHeight: 20,
  },
  fallbackUrl: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    textAlign: "center",
  },
  primaryBtnText: {
    color: theme.colors.primaryForeground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
}));
