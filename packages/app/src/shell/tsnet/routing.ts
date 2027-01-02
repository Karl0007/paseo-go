// Pure Tailnet destination matching & loopback bridge URL rewriting.
// Mirrors packages/app/modules/paseo-tsnet/go/routing.go so JS WebSocket/HTTP
// transport only diverts Tailnet traffic through the in-process tsnet bridge
// while leaving LAN, localhost, relay, and public URLs completely untouched.

export interface TsnetBridgeEndpoint {
  port: number;
  token: string;
  magicDnsSuffix?: string;
  extraDomains?: readonly string[];
  peerHostnames?: readonly string[];
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function normalizeDomain(raw: string): string {
  let domain = raw.trim().toLowerCase();
  while (domain.startsWith(".")) domain = domain.slice(1);
  while (domain.endsWith(".")) domain = domain.slice(0, -1);
  return domain;
}

/** Matches RFC 6598 CGNAT IPv4 range `100.64.0.0/10` (`100.64.0.0` – `100.127.255.255`). */
export function isTailscaleIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
    nums.push(n);
  }
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

/** Matches Tailscale IPv6 ULA prefix `fd7a:115c:a1e0::/48`. */
export function isTailscaleIpv6(host: string): boolean {
  const normalized = normalizeHost(host);
  return normalized.startsWith("fd7a:115c:a1e0:");
}

function matchesDomain(host: string, rawDomain: string | undefined): boolean {
  if (!rawDomain) return false;
  const domain = normalizeDomain(rawDomain);
  return Boolean(domain) && (host === domain || host.endsWith(`.${domain}`));
}

export function isTailnetHostname(
  rawHost: string,
  options?: {
    magicDnsSuffix?: string;
    extraDomains?: readonly string[];
    peerHostnames?: readonly string[];
  },
): boolean {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  if (isTailscaleIpv4(host) || isTailscaleIpv6(host)) return true;
  if (matchesDomain(host, "ts.net") || matchesDomain(host, options?.magicDnsSuffix)) return true;
  if (options?.extraDomains?.some((d) => matchesDomain(host, d))) return true;
  return Boolean(options?.peerHostnames?.some((p) => normalizeHost(p) === host));
}

/**
 * Rewrites a `ws://`, `wss://`, `http://`, or `https://` URL targeting a Tailnet
 * host to our authenticated `127.0.0.1` tsnet loopback bridge. Non-Tailnet URLs
 * and invalid URLs are returned verbatim.
 */
export function rewriteUrlForTsnetBridge(
  rawUrl: string,
  bridge: TsnetBridgeEndpoint | null | undefined,
): string {
  if (!bridge || bridge.port <= 0 || !bridge.token) {
    return rawUrl;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }

  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "ws" && scheme !== "wss" && scheme !== "http" && scheme !== "https") {
    return rawUrl;
  }

  // Never double-rewrite a URL already targeting our loopback bridge.
  if (parsed.pathname.startsWith("/_tsnet/")) {
    return rawUrl;
  }

  if (
    !isTailnetHostname(parsed.hostname, {
      magicDnsSuffix: bridge.magicDnsSuffix,
      extraDomains: bridge.extraDomains,
      peerHostnames: bridge.peerHostnames,
    })
  ) {
    return rawUrl;
  }

  const loopbackProto = scheme === "ws" || scheme === "wss" ? "ws:" : "http:";
  const defaultPort = scheme === "wss" || scheme === "https" ? "443" : "80";
  const hostPort = parsed.port ? parsed.host : `${parsed.host}:${defaultPort}`;
  const path = parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`;
  return `${loopbackProto}//127.0.0.1:${bridge.port}/_tsnet/${bridge.token}/${scheme}/${hostPort}${path}${parsed.search}`;
}
