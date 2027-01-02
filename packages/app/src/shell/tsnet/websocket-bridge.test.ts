import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocketFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import { INITIAL_TSNET_STATUS } from "../../../modules/paseo-tsnet";
import { usePaseoGoTsnetStore } from "./store";
import { withTsnetBridgeRouting } from "./websocket-bridge";

describe("withTsnetBridgeRouting", () => {
  afterEach(() => {
    usePaseoGoTsnetStore.setState({
      enabled: false,
      available: false,
      status: INITIAL_TSNET_STATUS,
    });
  });

  it("rewrites Tailnet WebSocket URLs when embedded tsnet bridge is active", () => {
    usePaseoGoTsnetStore.setState({
      enabled: true,
      available: true,
      status: {
        ...INITIAL_TSNET_STATUS,
        running: true,
        bridgePort: 45123,
        bridgeToken: "tok999",
        magicDnsSuffix: "tail07ded5.ts.net",
      },
    });

    const spy = vi.fn<WebSocketFactory>();
    const wrapped = withTsnetBridgeRouting(spy);

    wrapped("ws://100.79.101.62:6767/ws?v=1");
    wrapped("wss://relay.paseo.sh/ws");

    expect(spy).toHaveBeenNthCalledWith(
      1,
      "ws://127.0.0.1:45123/_tsnet/tok999/ws/100.79.101.62:6767/ws?v=1",
      undefined,
    );
    expect(spy).toHaveBeenNthCalledWith(2, "wss://relay.paseo.sh/ws", undefined);
  });

  it("passes URLs untouched when embedded tsnet is disabled", () => {
    usePaseoGoTsnetStore.setState({
      enabled: false,
      available: true,
      status: {
        ...INITIAL_TSNET_STATUS,
        bridgePort: 45123,
        bridgeToken: "tok999",
      },
    });

    const spy = vi.fn<WebSocketFactory>();
    const wrapped = withTsnetBridgeRouting(spy);
    wrapped("ws://100.79.101.62:6767/ws");

    expect(spy).toHaveBeenCalledWith("ws://100.79.101.62:6767/ws", undefined);
  });
});
