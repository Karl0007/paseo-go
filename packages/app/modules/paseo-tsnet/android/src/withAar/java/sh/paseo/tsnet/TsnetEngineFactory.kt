package sh.paseo.tsnet

import android.content.Context
import go.Seq
import tsnetbridge.Engine
import tsnetbridge.PlatformBridge
import tsnetbridge.Tsnetbridge

internal object TsnetEngineFactory {
  fun create(
    context: Context,
    stateDir: String,
    netBridge: AndroidNetBridge,
    onStatusChange: (String) -> Unit,
  ): TsnetEngineAdapter {
    Seq.setContext(context.applicationContext)
    val bridge = object : PlatformBridge {
      override fun getInterfacesJSON(): String = netBridge.getInterfacesJson()
      override fun getSystemProxy(): String = netBridge.getSystemProxy()
      override fun onStatusChange(statusJSON: String?) {
        if (!statusJSON.isNullOrEmpty()) {
          onStatusChange(statusJSON)
        }
      }
    }
    val engine: Engine = Tsnetbridge.newEngine(stateDir, bridge)
    return object : TsnetEngineAdapter {
      override val isAvailable: Boolean = true
      override fun start(configJson: String): String = engine.start(configJson)
      override fun stop() {
        engine.stop()
      }
      override fun logout() {
        engine.logout()
      }
      override fun startInteractiveLogin() {
        engine.startInteractiveLogin()
      }
      override fun notifyNetworkChanged(defaultIfName: String, defaultGateway: String) {
        engine.notifyNetworkChanged(defaultIfName, defaultGateway)
      }
      override fun getStatusJson(): String = engine.getStatusJSON()
      override fun getPeersJson(): String = engine.getPeersJSON()
      override fun testDial(hostPort: String, timeoutMs: Int): String =
        engine.testDial(hostPort, timeoutMs.toLong())
    }
  }
}
