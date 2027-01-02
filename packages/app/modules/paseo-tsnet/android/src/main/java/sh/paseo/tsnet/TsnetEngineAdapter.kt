package sh.paseo.tsnet

/**
 * Abstraction over the gomobile-bound Go tsnet engine.
 * Compiled against real `tsnetbridge.aar` in `src/withAar` or a no-op stub in `src/noAar`.
 */
internal interface TsnetEngineAdapter {
  val isAvailable: Boolean
  fun start(configJson: String): String
  fun stop()
  fun logout()
  fun startInteractiveLogin()
  fun notifyNetworkChanged(defaultIfName: String, defaultGateway: String)
  fun getStatusJson(): String
  fun getPeersJson(): String
  fun testDial(hostPort: String, timeoutMs: Int): String
}
