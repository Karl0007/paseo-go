import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, Platform } from "react-native";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  getTsnetPeers,
  getTsnetStatus,
  INITIAL_TSNET_STATUS,
  isTsnetNativeAvailable,
  isTsnetWebViewProxySupported,
  logoutTsnet,
  notifyTsnetNetworkChanged,
  setTsnetWebViewProxyEnabled,
  startTsnet,
  startTsnetInteractiveLogin,
  stopTsnet,
  subscribeTsnetStatus,
  testTsnetDial,
  type TsnetDialTestResult,
  type TsnetPeer,
  type TsnetStatus,
} from "../../../modules/paseo-tsnet";
import type { TsnetBridgeEndpoint } from "./routing";

const DEFAULT_HOSTNAME = Platform.OS === "ios" ? "paseo-go-ios" : "paseo-go-android";

const PaseoGoTsnetPersistedSchema = z.strictObject({
  enabled: z.boolean().default(false),
  hostname: z.string().min(1).default(DEFAULT_HOSTNAME),
  controlUrl: z.string().default(""),
});

interface PaseoGoTsnetState {
  // Persisted user preferences
  enabled: boolean;
  hostname: string;
  controlUrl: string;
  // Runtime (non-persisted)
  available: boolean;
  webViewProxySupported: boolean;
  status: TsnetStatus;
  peers: TsnetPeer[];
  busy: boolean;
  // Actions
  setHostname: (hostname: string) => void;
  setControlUrl: (controlUrl: string) => void;
  setEnabled: (enabled: boolean) => Promise<void>;
  startInteractiveLogin: () => Promise<void>;
  loginWithAuthKey: (authKey: string, controlUrl?: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  refreshPeers: () => Promise<void>;
  reconnectNetwork: () => Promise<void>;
  testDial: (hostPort: string) => Promise<TsnetDialTestResult>;
  syncWebViewProxy: (active: boolean) => Promise<boolean>;
}

let statusUnsubscribe: (() => void) | null = null;
let appStateUnsubscribe: (() => void) | null = null;
let bootstrapped = false;
let lastNotifiedEpoch = 0;
let wasRunning = false;

function triggerTailnetHostReconnect(): void {
  try {
    const runtime = getHostRuntimeStore();
    for (const host of runtime.getHosts()) {
      void runtime.runProbeCycleNow(host.serverId);
    }
  } catch {
    // Host runtime may not be initialized in isolated unit tests.
  }
}

function handleIncomingStatus(next: TsnetStatus): void {
  const becameRunning = !wasRunning && next.running;
  const epochBumped = next.running && next.networkEpoch > lastNotifiedEpoch;
  wasRunning = next.running;
  if (next.networkEpoch > lastNotifiedEpoch) {
    lastNotifiedEpoch = next.networkEpoch;
  }

  usePaseoGoTsnetStore.setState({ status: next });

  if (becameRunning || epochBumped) {
    triggerTailnetHostReconnect();
    void usePaseoGoTsnetStore.getState().refreshPeers();
  }
}

export const usePaseoGoTsnetStore = create<PaseoGoTsnetState>()(
  persist<PaseoGoTsnetState, [], [], z.infer<typeof PaseoGoTsnetPersistedSchema>>(
    (set, get) => ({
      enabled: false,
      hostname: DEFAULT_HOSTNAME,
      controlUrl: "",
      available: isTsnetNativeAvailable(),
      webViewProxySupported: isTsnetWebViewProxySupported(),
      status: INITIAL_TSNET_STATUS,
      peers: [],
      busy: false,

      setHostname: (hostname) => {
        const trimmed = hostname.trim();
        set({ hostname: trimmed || DEFAULT_HOSTNAME });
      },

      setControlUrl: (controlUrl) => {
        set({ controlUrl: controlUrl.trim() });
      },

      setEnabled: async (enabled) => {
        if (!get().available) {
          set({ enabled: false });
          return;
        }
        set({ enabled, busy: true });
        try {
          if (enabled) {
            const { hostname, controlUrl } = get();
            const status = await startTsnet({
              hostname,
              controlUrl: controlUrl || undefined,
            });
            handleIncomingStatus(status);
          } else {
            await setTsnetWebViewProxyEnabled(false);
            await stopTsnet();
            wasRunning = false;
            set({ status: INITIAL_TSNET_STATUS, peers: [] });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set((prev) => ({
            status: { ...prev.status, lastError: message },
          }));
        } finally {
          set({ busy: false });
        }
      },

      startInteractiveLogin: async () => {
        if (!get().available) return;
        set({ enabled: true, busy: true });
        try {
          const { hostname, controlUrl } = get();
          const status = await startTsnet({
            hostname,
            controlUrl: controlUrl || undefined,
          });
          handleIncomingStatus(status);
          await startTsnetInteractiveLogin();
          const updated = await getTsnetStatus();
          handleIncomingStatus(updated);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set((prev) => ({
            status: { ...prev.status, lastError: message },
          }));
        } finally {
          set({ busy: false });
        }
      },

      loginWithAuthKey: async (authKey, controlUrlOverride) => {
        const cleanKey = authKey.trim();
        if (!get().available || !cleanKey) return;
        const nextControlUrl =
          controlUrlOverride !== undefined ? controlUrlOverride.trim() : get().controlUrl;
        set({ enabled: true, controlUrl: nextControlUrl, busy: true });
        try {
          await stopTsnet();
          const status = await startTsnet({
            hostname: get().hostname,
            authKey: cleanKey,
            controlUrl: nextControlUrl || undefined,
          });
          handleIncomingStatus(status);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set((prev) => ({
            status: { ...prev.status, lastError: message },
          }));
        } finally {
          set({ busy: false });
        }
      },

      logout: async () => {
        if (!get().available) return;
        set({ busy: true });
        try {
          await setTsnetWebViewProxyEnabled(false);
          await logoutTsnet();
          wasRunning = false;
          set({
            enabled: false,
            status: INITIAL_TSNET_STATUS,
            peers: [],
          });
        } finally {
          set({ busy: false });
        }
      },

      refreshStatus: async () => {
        if (!get().available) return;
        const status = await getTsnetStatus();
        handleIncomingStatus(status);
      },

      refreshPeers: async () => {
        if (!get().available) return;
        const peers = await getTsnetPeers();
        set({ peers });
      },

      reconnectNetwork: async () => {
        if (!get().available) return;
        await notifyTsnetNetworkChanged();
        const status = await getTsnetStatus();
        handleIncomingStatus(status);
        const peers = await getTsnetPeers();
        set({ peers });
        triggerTailnetHostReconnect();
      },

      testDial: async (hostPort) => {
        return testTsnetDial(hostPort, 8000);
      },

      syncWebViewProxy: async (active) => {
        if (!get().available || !get().webViewProxySupported) return false;
        if (!active) {
          return setTsnetWebViewProxyEnabled(false);
        }
        const { enabled, status } = get();
        if (!enabled || status.proxyPort <= 0) return false;
        return setTsnetWebViewProxyEnabled(true);
      },
    }),
    {
      name: "paseoGo.tsnet",
      storage: createValidatedPersistStorage(AsyncStorage, PaseoGoTsnetPersistedSchema),
      partialize: (state) => ({
        enabled: state.enabled,
        hostname: state.hostname,
        controlUrl: state.controlUrl,
      }),
      onRehydrateStorage: () => (state) => {
        if (state?.enabled && isTsnetNativeAvailable()) {
          void state.setEnabled(true);
        }
      },
    },
  ),
);

/** Collects lowercased MagicDNS short names & hostnames from discovered Tailnet peers. */
export function collectPeerHostnames(peers: readonly TsnetPeer[]): string[] {
  const names = new Set<string>();
  for (const peer of peers) {
    const host = peer.hostName.trim().toLowerCase();
    if (host) names.add(host);
    const dns = peer.dnsName.trim().toLowerCase().replace(/\.$/, "");
    if (dns) {
      names.add(dns);
      const shortName = dns.split(".")[0];
      if (shortName) names.add(shortName);
    }
  }
  return Array.from(names);
}

/**
 * Returns the active loopback bridge endpoint when embedded Tailscale is enabled
 * and listening, or `null` when traffic should use the device's normal network.
 */
export function getActiveTsnetBridgeEndpoint(): TsnetBridgeEndpoint | null {
  const { enabled, available, status, peers } = usePaseoGoTsnetStore.getState();
  if (!enabled || !available || status.bridgePort <= 0 || !status.bridgeToken) {
    return null;
  }
  return {
    port: status.bridgePort,
    token: status.bridgeToken,
    magicDnsSuffix: status.magicDnsSuffix,
    peerHostnames: collectPeerHostnames(peers),
  };
}

/**
 * Mounts global tsnet status & AppState listeners once per JS lifecycle.
 * Safe to call repeatedly; no-ops on platforms without the native module.
 */
export function startPaseoTsnetRuntime(): void {
  if (bootstrapped) return;
  const available = isTsnetNativeAvailable();
  usePaseoGoTsnetStore.setState({
    available,
    webViewProxySupported: isTsnetWebViewProxySupported(),
  });
  if (!available) return;

  bootstrapped = true;
  statusUnsubscribe = subscribeTsnetStatus(handleIncomingStatus);

  const sub = AppState.addEventListener("change", (nextState) => {
    if (nextState === "active" && usePaseoGoTsnetStore.getState().enabled) {
      void notifyTsnetNetworkChanged();
      void usePaseoGoTsnetStore.getState().refreshStatus();
    }
  });
  appStateUnsubscribe = () => sub.remove();

  const current = usePaseoGoTsnetStore.getState();
  if (current.enabled && !current.status.running) {
    void current.setEnabled(true);
  }
}

export function stopPaseoTsnetRuntimeForTests(): void {
  statusUnsubscribe?.();
  statusUnsubscribe = null;
  appStateUnsubscribe?.();
  appStateUnsubscribe = null;
  bootstrapped = false;
  lastNotifiedEpoch = 0;
  wasRunning = false;
}
