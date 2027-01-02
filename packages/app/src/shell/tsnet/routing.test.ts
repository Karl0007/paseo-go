import { describe, expect, it } from "vitest";
import {
  isTailnetHostname,
  isTailscaleIpv4,
  isTailscaleIpv6,
  rewriteUrlForTsnetBridge,
} from "./routing";

describe("shell tsnet routing", () => {
  it("detects RFC 6598 CGNAT IPv4 and Tailscale IPv6 ranges", () => {
    expect(isTailscaleIpv4("100.64.0.1")).toBe(true);
    expect(isTailscaleIpv4("100.89.111.70")).toBe(true);
    expect(isTailscaleIpv4("100.127.255.254")).toBe(true);
    expect(isTailscaleIpv4("100.63.255.254")).toBe(false);
    expect(isTailscaleIpv4("100.128.0.1")).toBe(false);
    expect(isTailscaleIpv4("192.168.1.10")).toBe(false);

    expect(isTailscaleIpv6("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailscaleIpv6("[fd7a:115c:a1e0::42]")).toBe(true);
    expect(isTailscaleIpv6("fe80::1")).toBe(false);
  });

  it("matches ts.net, magicDnsSuffix, extraDomains, and bare peerHostnames", () => {
    expect(isTailnetHostname("desktop-qhargh6.tail07ded5.ts.net")).toBe(true);
    expect(isTailnetHostname("nas.custom.internal", { extraDomains: ["custom.internal"] })).toBe(
      true,
    );
    expect(isTailnetHostname("desktop-qhargh6", { peerHostnames: ["DESKTOP-QHARGH6"] })).toBe(true);
    expect(isTailnetHostname("relay.paseo.sh")).toBe(false);
    expect(isTailnetHostname("127.0.0.1")).toBe(false);
  });

  it("rewrites Tailnet ws/wss/http/https URLs to loopback bridge and leaves non-Tailnet URLs untouched", () => {
    const bridge = {
      port: 43210,
      token: "tok123",
      magicDnsSuffix: "tail07ded5.ts.net",
      peerHostnames: ["desktop-qhargh6"],
    };

    expect(rewriteUrlForTsnetBridge("ws://100.79.101.62:6767/ws?v=2", bridge)).toBe(
      "ws://127.0.0.1:43210/_tsnet/tok123/ws/100.79.101.62:6767/ws?v=2",
    );
    expect(rewriteUrlForTsnetBridge("ws://desktop-qhargh6:6767/ws", bridge)).toBe(
      "ws://127.0.0.1:43210/_tsnet/tok123/ws/desktop-qhargh6:6767/ws",
    );
    expect(rewriteUrlForTsnetBridge("wss://laptop.tail07ded5.ts.net/ws", bridge)).toBe(
      "ws://127.0.0.1:43210/_tsnet/tok123/wss/laptop.tail07ded5.ts.net:443/ws",
    );
    expect(
      rewriteUrlForTsnetBridge("http://100.89.111.70:6767/api/files/download?token=abc", bridge),
    ).toBe(
      "http://127.0.0.1:43210/_tsnet/tok123/http/100.89.111.70:6767/api/files/download?token=abc",
    );

    // Non-tailnet hosts pass through unchanged.
    expect(rewriteUrlForTsnetBridge("wss://relay.paseo.sh/ws", bridge)).toBe(
      "wss://relay.paseo.sh/ws",
    );
    expect(rewriteUrlForTsnetBridge("ws://192.168.1.5:6767/ws", bridge)).toBe(
      "ws://192.168.1.5:6767/ws",
    );
    // Already-rewritten URL is never double-rewritten.
    const already = "ws://127.0.0.1:43210/_tsnet/tok123/ws/100.79.101.62:6767/ws";
    expect(rewriteUrlForTsnetBridge(already, bridge)).toBe(already);
  });
});
