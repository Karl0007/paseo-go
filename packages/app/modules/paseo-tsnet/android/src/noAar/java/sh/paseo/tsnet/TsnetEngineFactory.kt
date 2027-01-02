package sh.paseo.tsnet

import android.content.Context

internal object TsnetEngineFactory {
  fun create(
    context: Context,
    stateDir: String,
    netBridge: AndroidNetBridge,
    onStatusChange: (String) -> Unit,
  ): TsnetEngineAdapter {
    return object : TsnetEngineAdapter {
      override val isAvailable: Boolean = false
      override fun start(configJson: String): String =
        """{"state":"Unavailable","running":false,"needsLogin":false,"peerCount":0,"onlinePeers":0,"bridgePort":0,"proxyPort":0,"networkEpoch":0,"lastError":"tsnetbridge.aar not bundled in this build"}"""
      override fun stop() {}
      override fun logout() {}
      override fun startInteractiveLogin() {}
      override fun notifyNetworkChanged(defaultIfName: String, defaultGateway: String) {}
      override fun getStatusJson(): String =
        """{"state":"Unavailable","running":false,"needsLogin":false,"peerCount":0,"onlinePeers":0,"bridgePort":0,"proxyPort":0,"networkEpoch":0}"""
      override fun getPeersJson(): String = "[]"
      override fun testDial(hostPort: String, timeoutMs: Int): String =
        """{"ok":false,"hostPort":"$hostPort","latencyMs":0,"error":"tsnetbridge.aar not bundled"}"""
    }
  }
}
