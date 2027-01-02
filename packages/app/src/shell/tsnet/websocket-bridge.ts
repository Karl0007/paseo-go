import type { WebSocketFactory } from "@getpaseo/client/internal/daemon-client-transport-types";
import { rewriteUrlForTsnetBridge } from "./routing";
import { getActiveTsnetBridgeEndpoint } from "./store";

export function withTsnetBridgeRouting(baseFactory: WebSocketFactory): WebSocketFactory {
  const factory: WebSocketFactory = (url, options) => {
    const rewritten = rewriteUrlForTsnetBridge(url, getActiveTsnetBridgeEndpoint());
    return baseFactory(rewritten, options);
  };
  factory.supportsDrain = baseFactory.supportsDrain;
  return factory;
}
