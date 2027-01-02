import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Linking, ScrollView, Switch, Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { router, type Href } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Activity from "lucide-react-native/icons/activity";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import Copy from "lucide-react-native/icons/copy";
import ExternalLinkIcon from "lucide-react-native/icons/external-link";
import KeyRound from "lucide-react-native/icons/key-round";
import LogOut from "lucide-react-native/icons/log-out";
import RefreshCw from "lucide-react-native/icons/refresh-cw";
import Shield from "lucide-react-native/icons/shield";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useToast } from "@/contexts/toast-context";
import { useHosts } from "@/runtime/host-runtime";
import { SHELL_I18N_NAMESPACE } from "@/shell/i18n";
import { SHELL } from "@/shell/routes";
import { isTailnetHostname } from "@/shell/tsnet/routing";
import { collectPeerHostnames, usePaseoGoTsnetStore } from "@/shell/tsnet/store";
import { confirmDialog } from "@/utils/confirm-dialog";
import type { TsnetDialTestResult, TsnetPeer, TsnetStatus } from "../../../modules/paseo-tsnet";

const ThemedSwitch = withUnistyles(Switch, (theme) => ({
  trackColor: { false: theme.colors.surface3, true: theme.colors.accent },
  thumbColor: theme.colors.surface0,
}));

interface TailnetHostTarget {
  label: string;
  endpoint: string;
}

function extractHostTargets(
  hosts: ReturnType<typeof useHosts>,
  magicDnsSuffix?: string,
  peerHostnames?: readonly string[],
): TailnetHostTarget[] {
  const seen = new Set<string>();
  const out: TailnetHostTarget[] = [];
  for (const host of hosts) {
    for (const conn of host.connections) {
      if (conn.type !== "directTcp") continue;
      const endpoint = conn.endpoint.trim();
      if (!endpoint || seen.has(endpoint)) continue;
      const rawHost = endpoint.startsWith("[")
        ? endpoint.slice(1, endpoint.indexOf("]"))
        : (endpoint.split(":")[0] ?? "");
      if (isTailnetHostname(rawHost, { magicDnsSuffix, peerHostnames })) {
        seen.add(endpoint);
        out.push({ label: host.label, endpoint });
      }
    }
  }
  return out;
}

function formatPeerMode(peer: TsnetPeer): string {
  if (peer.curAddr) return "P2P";
  if (peer.relay) return `DERP:${peer.relay}`;
  return "";
}

function resolveStateLabel(
  status: TsnetStatus,
  enabled: boolean,
  t: (key: string) => string,
): string {
  if (status.running) return t("tailscale.stateConnected");
  if (status.needsLogin) return t("tailscale.stateNeedsLogin");
  if (enabled) return t("tailscale.stateConnecting");
  return t("tailscale.stateStopped");
}

function formatProbeText(
  result: TsnetDialTestResult | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (!result) return "";
  if (!result.ok) {
    return t("tailscale.probeFail", { message: result.error ?? "failed" });
  }
  let pathHint = "";
  if (result.curAddr) {
    pathHint = t("tailscale.pathDirect");
  } else if (result.relay) {
    pathHint = t("tailscale.pathDerp", { relay: result.relay });
  }
  return [t("tailscale.probeOk", { ms: result.latencyMs }), pathHint].filter(Boolean).join(" · ");
}

function StatusInfoRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.infoRow}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue} numberOfLines={1} ellipsizeMode="middle" selectable>
        {value}
      </Text>
    </View>
  );
}

function PeerRow({ peer, onCopyIp }: { peer: TsnetPeer; onCopyIp: (ip: string) => void }) {
  const primaryIp = peer.tailscaleIps[0] ?? "";
  const handlePress = useCallback(() => {
    if (primaryIp) onCopyIp(primaryIp);
  }, [onCopyIp, primaryIp]);
  const subtitle = [primaryIp, peer.os, formatPeerMode(peer)].filter(Boolean).join(" · ");
  return (
    <PressHighlight style={styles.peerRow} onPress={handlePress} accessibilityRole="button">
      <View style={[styles.peerDot, peer.online ? styles.peerDotOnline : styles.peerDotOffline]} />
      <View style={styles.peerBody}>
        <Text style={styles.peerName} numberOfLines={1}>
          {peer.hostName || peer.dnsName}
        </Text>
        <Text style={styles.peerSub} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      {primaryIp ? <Copy size={14} color={styles.mutedIcon.color} /> : null}
    </PressHighlight>
  );
}

function DialProbeRow({
  target,
  result,
  probing,
  onProbe,
}: {
  target: TailnetHostTarget;
  result?: TsnetDialTestResult;
  probing: boolean;
  onProbe: (endpoint: string) => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const handleProbe = useCallback(() => onProbe(target.endpoint), [onProbe, target.endpoint]);
  const resultText = formatProbeText(result, t);
  return (
    <View style={styles.probeRow}>
      <View style={styles.probeBody}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {target.label}
        </Text>
        <Text style={styles.muted} numberOfLines={1}>
          {target.endpoint}
        </Text>
        {resultText ? (
          <Text
            style={[styles.probeResult, result?.ok ? styles.probeResultOk : styles.probeResultErr]}
            numberOfLines={2}
          >
            {resultText}
          </Text>
        ) : null}
      </View>
      <Button
        variant="secondary"
        size="sm"
        disabled={probing}
        onPress={handleProbe}
        testID={`tsnet-probe-${target.endpoint}`}
      >
        {probing ? t("tailscale.probing") : t("tailscale.probeButton")}
      </Button>
    </View>
  );
}

function TailscaleEnableCard({
  enabled,
  busy,
  onToggle,
}: {
  enabled: boolean;
  busy: boolean;
  onToggle: (next: boolean) => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  return (
    <View style={styles.card}>
      <View style={styles.switchRow}>
        <View style={styles.rowBody}>
          <View style={styles.titleLine}>
            <Shield size={16} color={styles.accentIcon.color} />
            <Text style={styles.rowTitle}>{t("tailscale.enable")}</Text>
          </View>
          <Text style={styles.muted}>{t("tailscale.enableHint")}</Text>
        </View>
        <ThemedSwitch
          value={enabled}
          disabled={busy}
          onValueChange={onToggle}
          accessibilityLabel={t("tailscale.enable")}
          testID="tsnet-enable-switch"
        />
      </View>
    </View>
  );
}

function TailscaleStatusCard({
  status,
  enabled,
  busy,
  onReconnect,
}: {
  status: TsnetStatus;
  enabled: boolean;
  busy: boolean;
  onReconnect: () => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const stateLabel = resolveStateLabel(status, enabled, t);
  return (
    <>
      <Text style={styles.sectionHeader}>{t("tailscale.statusHeader")}</Text>
      <View style={styles.card}>
        <StatusInfoRow label={t("tailscale.statusLabel")} value={stateLabel} />
        {status.tailnetIp4 ? <StatusInfoRow label="IPv4" value={status.tailnetIp4} /> : null}
        {status.dnsName ? (
          <StatusInfoRow label={t("tailscale.nodeName")} value={status.dnsName} />
        ) : null}
        {status.derpRegion ? <StatusInfoRow label="DERP" value={status.derpRegion} /> : null}
        {status.running ? (
          <StatusInfoRow
            label={t("tailscale.peersLabel")}
            value={t("tailscale.peersSummary", {
              online: status.onlinePeers,
              total: status.peerCount,
            })}
          />
        ) : null}
        {status.running ? (
          <>
            <Text style={styles.muted}>{t("tailscale.vpnP2pHint")}</Text>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onPress={onReconnect}
              testID="tsnet-reconnect-network"
            >
              {t("tailscale.reconnectButton")}
            </Button>
          </>
        ) : null}
        {status.lastError ? (
          <Text style={styles.errorText} selectable>
            {status.lastError}
          </Text>
        ) : null}
      </View>
    </>
  );
}

function TailscaleLoginCard({
  authUrl,
  busy,
  hostnameInitial,
  authKeyResetKey,
  authKeyHasValue,
  controlUrlInitial,
  showAdvanced,
  onHostnameChange,
  onAuthKeyChange,
  onControlUrlChange,
  onToggleAdvanced,
  onInteractiveLogin,
  onCopyAuthUrl,
  onAuthKeySubmit,
}: {
  authUrl?: string;
  busy: boolean;
  hostnameInitial: string;
  authKeyResetKey: number;
  authKeyHasValue: boolean;
  controlUrlInitial: string;
  showAdvanced: boolean;
  onHostnameChange: (value: string) => void;
  onAuthKeyChange: (value: string) => void;
  onControlUrlChange: (value: string) => void;
  onToggleAdvanced: () => void;
  onInteractiveLogin: () => void;
  onCopyAuthUrl: () => void;
  onAuthKeySubmit: () => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  return (
    <>
      <Text style={styles.sectionHeader}>{t("tailscale.loginHeader")}</Text>
      <View style={styles.card}>
        <Button
          variant="default"
          disabled={busy}
          onPress={onInteractiveLogin}
          testID="tsnet-browser-login"
        >
          <ExternalLinkIcon size={15} color={styles.primaryButtonIcon.color} />
          <Text style={styles.primaryButtonText}>
            {authUrl ? t("tailscale.openAuthUrl") : t("tailscale.signInBrowser")}
          </Text>
        </Button>

        {authUrl ? (
          <PressHighlight
            style={styles.authUrlBox}
            onPress={onCopyAuthUrl}
            accessibilityRole="button"
          >
            <Text style={styles.authUrlText} numberOfLines={2}>
              {authUrl}
            </Text>
            <Copy size={14} color={styles.mutedIcon.color} />
          </PressHighlight>
        ) : null}

        <PressHighlight
          style={styles.advancedToggle}
          onPress={onToggleAdvanced}
          accessibilityRole="button"
        >
          <KeyRound size={14} color={styles.mutedIcon.color} />
          <Text style={styles.advancedToggleText}>{t("tailscale.advancedLogin")}</Text>
          {showAdvanced ? (
            <ChevronUp size={15} color={styles.mutedIcon.color} />
          ) : (
            <ChevronDown size={15} color={styles.mutedIcon.color} />
          )}
        </PressHighlight>

        {showAdvanced ? (
          <View style={styles.advancedForm}>
            <Text style={styles.fieldLabel}>{t("tailscale.hostnameField")}</Text>
            <FormTextInput
              size="sm"
              initialValue={hostnameInitial}
              onChangeText={onHostnameChange}
              placeholder="paseo-go-android"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.fieldLabel}>{t("tailscale.authKeyField")}</Text>
            <FormTextInput
              key={authKeyResetKey}
              size="sm"
              initialValue=""
              onChangeText={onAuthKeyChange}
              placeholder="tskey-auth-..."
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.fieldLabel}>{t("tailscale.controlUrlField")}</Text>
            <FormTextInput
              size="sm"
              initialValue={controlUrlInitial}
              onChangeText={onControlUrlChange}
              placeholder={t("tailscale.controlUrlPlaceholder")}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Button
              variant="secondary"
              disabled={busy || !authKeyHasValue}
              onPress={onAuthKeySubmit}
              testID="tsnet-authkey-submit"
            >
              {t("tailscale.loginWithAuthKey")}
            </Button>
          </View>
        ) : null}
      </View>
    </>
  );
}

function TailscaleProbeCard({
  targets,
  results,
  probingEndpoint,
  onProbe,
}: {
  targets: TailnetHostTarget[];
  results: Record<string, TsnetDialTestResult>;
  probingEndpoint: string | null;
  onProbe: (endpoint: string) => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  if (targets.length === 0) return null;
  return (
    <>
      <Text style={styles.sectionHeader}>{t("tailscale.probeHeader")}</Text>
      <View style={styles.card}>
        <View style={styles.titleLine}>
          <Activity size={14} color={styles.mutedIcon.color} />
          <Text style={styles.muted}>{t("tailscale.probeHint")}</Text>
        </View>
        {targets.map((target) => (
          <DialProbeRow
            key={target.endpoint}
            target={target}
            result={results[target.endpoint]}
            probing={probingEndpoint === target.endpoint}
            onProbe={onProbe}
          />
        ))}
      </View>
    </>
  );
}

function TailscalePeersCard({
  peers,
  onCopyIp,
}: {
  peers: TsnetPeer[];
  onCopyIp: (ip: string) => void;
}) {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  if (peers.length === 0) return null;
  return (
    <>
      <Text style={styles.sectionHeader}>{t("tailscale.peersHeader")}</Text>
      <View style={styles.card}>
        {peers.slice(0, 12).map((peer) => (
          <PeerRow key={peer.id} peer={peer} onCopyIp={onCopyIp} />
        ))}
      </View>
    </>
  );
}

export default function ShellTailscaleScreen() {
  const { t } = useTranslation(SHELL_I18N_NAMESPACE);
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const hosts = useHosts();

  const available = usePaseoGoTsnetStore((s) => s.available);
  const enabled = usePaseoGoTsnetStore((s) => s.enabled);
  const hostname = usePaseoGoTsnetStore((s) => s.hostname);
  const controlUrl = usePaseoGoTsnetStore((s) => s.controlUrl);
  const status = usePaseoGoTsnetStore((s) => s.status);
  const peers = usePaseoGoTsnetStore((s) => s.peers);
  const busy = usePaseoGoTsnetStore((s) => s.busy);
  const setEnabled = usePaseoGoTsnetStore((s) => s.setEnabled);
  const setHostname = usePaseoGoTsnetStore((s) => s.setHostname);
  const startInteractiveLogin = usePaseoGoTsnetStore((s) => s.startInteractiveLogin);
  const loginWithAuthKey = usePaseoGoTsnetStore((s) => s.loginWithAuthKey);
  const logout = usePaseoGoTsnetStore((s) => s.logout);
  const refreshStatus = usePaseoGoTsnetStore((s) => s.refreshStatus);
  const refreshPeers = usePaseoGoTsnetStore((s) => s.refreshPeers);
  const reconnectNetwork = usePaseoGoTsnetStore((s) => s.reconnectNetwork);
  const testDial = usePaseoGoTsnetStore((s) => s.testDial);

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [authKeyInput, setAuthKeyInput] = useState("");
  const [authKeyResetKey, setAuthKeyResetKey] = useState(0);
  const [controlUrlInput, setControlUrlInput] = useState(controlUrl);
  const [hostnameInput, setHostnameInput] = useState(hostname);
  const [probeResults, setProbeResults] = useState<Record<string, TsnetDialTestResult>>({});
  const [probingEndpoint, setProbingEndpoint] = useState<string | null>(null);
  const lastAutoOpenedUrlRef = useRef<string | null>(null);
  const awaitingLoginBrowserRef = useRef(false);

  useEffect(() => {
    if (available) {
      void refreshStatus();
      void refreshPeers();
    }
  }, [available, refreshPeers, refreshStatus]);

  useEffect(() => {
    const url = status.authUrl;
    if (awaitingLoginBrowserRef.current && url && url !== lastAutoOpenedUrlRef.current) {
      lastAutoOpenedUrlRef.current = url;
      awaitingLoginBrowserRef.current = false;
      void Linking.openURL(url).catch(() => {
        toast.show(t("tailscale.openBrowserFailed"));
      });
    }
  }, [status.authUrl, t, toast]);

  const peerHostnames = useMemo(() => collectPeerHostnames(peers), [peers]);
  const hostTargets = useMemo(
    () => extractHostTargets(hosts, status.magicDnsSuffix, peerHostnames),
    [hosts, peerHostnames, status.magicDnsSuffix],
  );
  const sortedPeers = useMemo(
    () =>
      [...peers].sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return (a.hostName || a.dnsName).localeCompare(b.hostName || b.dnsName);
      }),
    [peers],
  );

  const syncHostname = useCallback(() => {
    const trimmed = hostnameInput.trim();
    if (trimmed && trimmed !== hostname) setHostname(trimmed);
  }, [hostname, hostnameInput, setHostname]);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(SHELL.me as Href);
  }, []);

  const handleToggle = useCallback(
    (next: boolean) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      syncHostname();
      void setEnabled(next);
    },
    [setEnabled, syncHostname],
  );

  const handleInteractiveLogin = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    syncHostname();
    if (status.authUrl) {
      void Linking.openURL(status.authUrl).catch(() => {
        toast.show(t("tailscale.openBrowserFailed"));
      });
      return;
    }
    awaitingLoginBrowserRef.current = true;
    void startInteractiveLogin();
  }, [startInteractiveLogin, status.authUrl, syncHostname, t, toast]);

  const handleCopyAuthUrl = useCallback(() => {
    const url = status.authUrl;
    if (!url) return;
    void (async () => {
      await Clipboard.setStringAsync(url);
      toast.show(t("tailscale.copied"));
    })();
  }, [status.authUrl, t, toast]);

  const handleAuthKeySubmit = useCallback(() => {
    const key = authKeyInput.trim();
    if (!key) return;
    syncHostname();
    setAuthKeyInput("");
    setAuthKeyResetKey((k) => k + 1);
    void loginWithAuthKey(key, controlUrlInput);
  }, [authKeyInput, controlUrlInput, loginWithAuthKey, syncHostname]);

  const handleRefresh = useCallback(() => {
    void refreshStatus();
    void refreshPeers();
  }, [refreshPeers, refreshStatus]);

  const handleReconnect = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    void (async () => {
      await reconnectNetwork();
      toast.show(t("tailscale.reconnected"));
    })();
  }, [reconnectNetwork, t, toast]);

  const handleLogout = useCallback(() => {
    void (async () => {
      const confirmed = await confirmDialog({
        title: t("tailscale.logoutConfirmTitle"),
        message: t("tailscale.logoutConfirmMessage"),
        confirmLabel: t("tailscale.logout"),
        cancelLabel: t("me.clearCancel"),
        destructive: true,
      });
      if (!confirmed) return;
      await logout();
      toast.show(t("tailscale.loggedOut"));
    })();
  }, [logout, t, toast]);

  const handleProbe = useCallback(
    (endpoint: string) => {
      setProbingEndpoint(endpoint);
      void (async () => {
        try {
          const res = await testDial(endpoint);
          setProbeResults((prev) => ({ ...prev, [endpoint]: res }));
        } finally {
          setProbingEndpoint((cur) => (cur === endpoint ? null : cur));
        }
      })();
    },
    [testDial],
  );

  const handleCopyPeerIp = useCallback(
    (ip: string) => {
      void (async () => {
        await Clipboard.setStringAsync(ip);
        toast.show(t("tailscale.copied"));
      })();
    },
    [t, toast],
  );

  const toggleAdvanced = useCallback(() => setShowAdvanced((v) => !v), []);
  const showLogout = enabled || Boolean(status.tailnetIp4) || status.needsLogin;

  return (
    <View style={styles.screen}>
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <PressHighlight
          onPress={handleBack}
          accessibilityRole="button"
          hitSlop={8}
          style={styles.iconBtn}
          testID="shell-tailscale-back"
        >
          <ChevronLeft size={22} color={styles.headerIcon.color} />
        </PressHighlight>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {t("tailscale.title")}
        </Text>
        <PressHighlight
          onPress={handleRefresh}
          accessibilityRole="button"
          hitSlop={8}
          style={styles.iconBtn}
          testID="shell-tailscale-refresh"
        >
          <RefreshCw size={18} color={styles.mutedIcon.color} />
        </PressHighlight>
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.content}>
        {!available ? (
          <View style={styles.card}>
            <Text style={styles.rowTitle}>{t("tailscale.unavailableTitle")}</Text>
            <Text style={styles.muted}>{t("tailscale.unavailableHint")}</Text>
          </View>
        ) : (
          <>
            <TailscaleEnableCard enabled={enabled} busy={busy} onToggle={handleToggle} />
            <TailscaleStatusCard
              status={status}
              enabled={enabled}
              busy={busy}
              onReconnect={handleReconnect}
            />
            {status.running ? null : (
              <TailscaleLoginCard
                authUrl={status.authUrl}
                busy={busy}
                hostnameInitial={hostname}
                authKeyResetKey={authKeyResetKey}
                authKeyHasValue={authKeyInput.trim().length > 0}
                controlUrlInitial={controlUrl}
                showAdvanced={showAdvanced}
                onHostnameChange={setHostnameInput}
                onAuthKeyChange={setAuthKeyInput}
                onControlUrlChange={setControlUrlInput}
                onToggleAdvanced={toggleAdvanced}
                onInteractiveLogin={handleInteractiveLogin}
                onCopyAuthUrl={handleCopyAuthUrl}
                onAuthKeySubmit={handleAuthKeySubmit}
              />
            )}
            {status.running ? (
              <TailscaleProbeCard
                targets={hostTargets}
                results={probeResults}
                probingEndpoint={probingEndpoint}
                onProbe={handleProbe}
              />
            ) : null}
            <TailscalePeersCard peers={sortedPeers} onCopyIp={handleCopyPeerIp} />
            {showLogout ? (
              <View style={styles.logoutWrap}>
                <Button
                  variant="outline"
                  disabled={busy}
                  onPress={handleLogout}
                  testID="tsnet-logout"
                >
                  <LogOut size={15} color={styles.destructiveText.color} />
                  <Text style={styles.destructiveText}>{t("tailscale.logout")}</Text>
                </Button>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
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
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.border,
    gap: theme.spacing[2],
  },
  iconBtn: {
    padding: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  headerIcon: {
    color: theme.colors.foreground,
  },
  mutedIcon: {
    color: theme.colors.foregroundMuted,
  },
  accentIcon: {
    color: theme.colors.accent,
  },
  headerTitle: {
    flex: 1,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
    paddingBottom: theme.spacing[8],
  },
  sectionHeader: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
    marginTop: theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
  },
  card: {
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  rowBody: {
    flex: 1,
    gap: theme.spacing[1],
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  rowTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  muted: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    lineHeight: 18,
  },
  infoRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  infoLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  infoValue: {
    flex: 1,
    textAlign: "right",
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
    lineHeight: 18,
  },
  primaryButtonIcon: {
    color: theme.colors.primaryForeground,
  },
  primaryButtonText: {
    color: theme.colors.primaryForeground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  authUrlBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
  },
  authUrlText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
  },
  advancedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  advancedToggleText: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  advancedForm: {
    gap: theme.spacing[2],
    paddingTop: theme.spacing[1],
  },
  fieldLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  probeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingTop: theme.spacing[2],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
  },
  probeBody: {
    flex: 1,
    gap: 2,
  },
  probeResult: {
    fontSize: theme.fontSize.sm,
  },
  probeResultOk: {
    color: theme.colors.accent,
  },
  probeResultErr: {
    color: theme.colors.destructive,
  },
  peerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  peerDot: {
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
  },
  peerDotOnline: {
    backgroundColor: theme.colors.accent,
  },
  peerDotOffline: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  peerBody: {
    flex: 1,
    gap: 1,
  },
  peerName: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  peerSub: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
  },
  logoutWrap: {
    marginTop: theme.spacing[2],
  },
  destructiveText: {
    color: theme.colors.destructive,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
}));
