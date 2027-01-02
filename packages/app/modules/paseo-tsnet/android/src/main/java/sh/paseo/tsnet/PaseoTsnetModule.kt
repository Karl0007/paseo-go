package sh.paseo.tsnet

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class PaseoTsnetModule : Module() {
  private val ioExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "paseo-tsnet-io").apply { isDaemon = true }
  }
  private val mainHandler = Handler(Looper.getMainLooper())

  private var netBridge: AndroidNetBridge? = null
  private var engineAdapter: TsnetEngineAdapter? = null

  @Synchronized
  private fun ensureEngine(): TsnetEngineAdapter {
    engineAdapter?.let { return it }
    val ctx = appContext.reactContext
      ?: throw IllegalStateException("Android ReactContext is unavailable")
    val stateDir = File(ctx.filesDir, "paseo-tsnet").absolutePath
    val bridge = AndroidNetBridge(ctx) { ifName, gw ->
      ioExecutor.execute {
        runCatching { engineAdapter?.notifyNetworkChanged(ifName, gw) }
      }
    }
    val adapter = TsnetEngineFactory.create(ctx, stateDir, bridge) { statusJson ->
      mainHandler.post {
        runCatching { sendEvent("onStatusChange", mapOf("statusJson" to statusJson)) }
      }
    }
    netBridge = bridge
    engineAdapter = adapter
    return adapter
  }

  override fun definition() = ModuleDefinition {
    Name("PaseoTsnet")

    Events("onStatusChange")

    Function("isAvailable") {
      runCatching { ensureEngine().isAvailable }.getOrDefault(false)
    }

    Function("isWebViewProxySupported") {
      TsnetWebViewProxy.isSupported()
    }

    AsyncFunction("start") { configJson: String ->
      val adapter = ensureEngine()
      netBridge?.startMonitoring()
      val statusJson = ioExecutor.submit<String> { adapter.start(configJson) }.get()
      statusJson
    }

    AsyncFunction("stop") {
      netBridge?.stopMonitoring()
      TsnetWebViewProxy.disable()
      ioExecutor.submit {
        runCatching { engineAdapter?.stop() }
      }.get()
      true
    }

    AsyncFunction("logout") {
      netBridge?.stopMonitoring()
      TsnetWebViewProxy.disable()
      ioExecutor.submit {
        ensureEngine().logout()
      }.get()
      true
    }

    AsyncFunction("startInteractiveLogin") {
      ioExecutor.submit {
        ensureEngine().startInteractiveLogin()
      }.get()
      true
    }

    AsyncFunction("notifyNetworkChanged") {
      val (ifName, gw) = netBridge?.currentDefaultRoute() ?: ("" to "")
      ioExecutor.submit {
        runCatching { ensureEngine().notifyNetworkChanged(ifName, gw) }
      }.get()
      true
    }

    AsyncFunction("getStatus") {
      ioExecutor.submit<String> { ensureEngine().getStatusJson() }.get()
    }

    AsyncFunction("getPeers") {
      ioExecutor.submit<String> { ensureEngine().getPeersJson() }.get()
    }

    AsyncFunction("testDial") { hostPort: String, timeoutMs: Int? ->
      ioExecutor.submit<String> {
        ensureEngine().testDial(hostPort, timeoutMs ?: 8000)
      }.get()
    }

    AsyncFunction("setWebViewProxyEnabled") { enabled: Boolean ->
      if (!enabled) {
        return@AsyncFunction TsnetWebViewProxy.disable()
      }
      val statusJson = ioExecutor.submit<String> { ensureEngine().getStatusJson() }.get()
      val proxyPort = runCatching { JSONObject(statusJson).optInt("proxyPort", 0) }.getOrDefault(0)
      if (proxyPort <= 0) {
        return@AsyncFunction false
      }
      TsnetWebViewProxy.enable(proxyPort)
    }

    OnDestroy {
      netBridge?.stopMonitoring()
      TsnetWebViewProxy.disable()
      ioExecutor.execute {
        runCatching { engineAdapter?.stop() }
      }
      ioExecutor.shutdown()
    }
  }
}
