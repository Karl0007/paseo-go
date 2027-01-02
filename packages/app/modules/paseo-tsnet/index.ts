import { requireOptionalNativeModule } from "expo-modules-core";

export interface TsnetStartConfig {
  hostname?: string;
  authKey?: string;
  controlUrl?: string;
  extraTailnetDomains?: string[];
  extraTailnetCidrs?: string[];
}

export interface TsnetStatus {
  state: string;
  running: boolean;
  needsLogin: boolean;
  authUrl?: string;
  tailnetIp4?: string;
  tailnetIp6?: string;
  hostname?: string;
  dnsName?: string;
  magicDnsSuffix?: string;
  derpRegion?: string;
  peerCount: number;
  onlinePeers: number;
  bridgePort: number;
  bridgeToken?: string;
  proxyPort: number;
  networkEpoch: number;
  lastError?: string;
  recentLogs?: string[];
}

export interface TsnetPeer {
  id: string;
  hostName: string;
  dnsName: string;
  tailscaleIps: string[];
  online: boolean;
  active: boolean;
  curAddr?: string;
  relay?: string;
  os?: string;
}

export interface TsnetDialTestResult {
  ok: boolean;
  hostPort: string;
  latencyMs: number;
  curAddr?: string;
  relay?: string;
  error?: string;
}

export const INITIAL_TSNET_STATUS: TsnetStatus = {
  state: "Stopped",
  running: false,
  needsLogin: false,
  peerCount: 0,
  onlinePeers: 0,
  bridgePort: 0,
  proxyPort: 0,
  networkEpoch: 0,
};

interface PaseoTsnetNativeModule {
  isAvailable(): boolean;
  isWebViewProxySupported(): boolean;
  start(configJson: string): Promise<string>;
  stop(): Promise<boolean>;
  logout(): Promise<boolean>;
  startInteractiveLogin(): Promise<boolean>;
  notifyNetworkChanged(): Promise<boolean>;
  getStatus(): Promise<string>;
  getPeers(): Promise<string>;
  testDial(hostPort: string, timeoutMs?: number): Promise<string>;
  setWebViewProxyEnabled(enabled: boolean): Promise<boolean>;
  clearTrustedCerts(): Promise<boolean>;
  addListener(
    event: "onStatusChange",
    handler: (payload: { statusJson?: string }) => void,
  ): { remove(): void };
}

const nativeModule = requireOptionalNativeModule<PaseoTsnetNativeModule>("PaseoTsnet");

function parseJsonOr<T>(raw: string | undefined | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function isTsnetNativeAvailable(): boolean {
  if (!nativeModule || typeof nativeModule.isAvailable !== "function") {
    return false;
  }
  try {
    return Boolean(nativeModule.isAvailable());
  } catch {
    return false;
  }
}

export function isTsnetWebViewProxySupported(): boolean {
  if (!nativeModule || typeof nativeModule.isWebViewProxySupported !== "function") {
    return false;
  }
  try {
    return Boolean(nativeModule.isWebViewProxySupported());
  } catch {
    return false;
  }
}

export async function startTsnet(config: TsnetStartConfig = {}): Promise<TsnetStatus> {
  if (!nativeModule) return INITIAL_TSNET_STATUS;
  const raw = await nativeModule.start(JSON.stringify(config));
  return parseJsonOr(raw, INITIAL_TSNET_STATUS);
}

export async function stopTsnet(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.stop();
}

export async function logoutTsnet(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.logout();
}

export async function startTsnetInteractiveLogin(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.startInteractiveLogin();
}

export async function notifyTsnetNetworkChanged(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.notifyNetworkChanged();
}

export async function getTsnetStatus(): Promise<TsnetStatus> {
  if (!nativeModule) return INITIAL_TSNET_STATUS;
  const raw = await nativeModule.getStatus();
  return parseJsonOr(raw, INITIAL_TSNET_STATUS);
}

export async function getTsnetPeers(): Promise<TsnetPeer[]> {
  if (!nativeModule) return [];
  const raw = await nativeModule.getPeers();
  return parseJsonOr(raw, []);
}

export async function testTsnetDial(
  hostPort: string,
  timeoutMs = 8000,
): Promise<TsnetDialTestResult> {
  if (!nativeModule) {
    return {
      ok: false,
      hostPort,
      latencyMs: 0,
      error: "Embedded Tailscale module is unavailable on this platform",
    };
  }
  const raw = await nativeModule.testDial(hostPort, timeoutMs);
  return parseJsonOr(raw, {
    ok: false,
    hostPort,
    latencyMs: 0,
    error: "Invalid dial test response",
  });
}

export async function setTsnetWebViewProxyEnabled(enabled: boolean): Promise<boolean> {
  if (!nativeModule || typeof nativeModule.setWebViewProxyEnabled !== "function") {
    return false;
  }
  return nativeModule.setWebViewProxyEnabled(enabled);
}

export async function clearTsnetTrustedCerts(): Promise<void> {
  if (!nativeModule || typeof nativeModule.clearTrustedCerts !== "function") {
    return;
  }
  await nativeModule.clearTrustedCerts();
}

export {
  isTsnetWebViewAvailable,
  TsnetWebView,
  type TsnetWebViewDownloadEvent,
  type TsnetWebViewErrorEvent,
  type TsnetWebViewHandle,
  type TsnetWebViewNavEvent,
  type TsnetWebViewProgressEvent,
  type TsnetWebViewProps,
  type TsnetWebViewSslErrorEvent,
} from "./TsnetWebView";

export function subscribeTsnetStatus(listener: (status: TsnetStatus) => void): () => void {
  if (!nativeModule || typeof nativeModule.addListener !== "function") {
    return () => {};
  }
  const sub = nativeModule.addListener("onStatusChange", (payload) => {
    if (!payload?.statusJson) return;
    const parsed = parseJsonOr<TsnetStatus | null>(payload.statusJson, null);
    if (parsed) listener(parsed);
  });
  return () => {
    sub.remove();
  };
}
