import { nativeWebSocketFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
import type { WebSocketFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import { withTsnetBridgeRouting } from "@/shell/tsnet/websocket-bridge";

const appWebSocketFactory = withTsnetBridgeRouting(nativeWebSocketFactory);

export function createAppWebSocketFactory(): WebSocketFactory {
  return appWebSocketFactory;
}
