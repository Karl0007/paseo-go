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
      TsnetTailnetHostMatcher.updateFromStatusJson(statusJson)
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
      appContext.reactContext?.let { PaseoTsnetWebView.clearTrustedCerts(it) }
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
      val statusJson = ioExecutor.submit<String> { ensureEngine().getStatusJson() }.get()
      TsnetTailnetHostMatcher.updateFromStatusJson(statusJson)
      statusJson
    }

    AsyncFunction("getPeers") {
      val peersJson = ioExecutor.submit<String> { ensureEngine().getPeersJson() }.get()
      TsnetTailnetHostMatcher.updateFromPeersJson(peersJson)
      peersJson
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
      TsnetTailnetHostMatcher.updateFromStatusJson(statusJson)
      val proxyPort = runCatching { JSONObject(statusJson).optInt("proxyPort", 0) }.getOrDefault(0)
      if (proxyPort <= 0) {
        return@AsyncFunction false
      }
      TsnetWebViewProxy.enable(proxyPort)
    }

    AsyncFunction("clearTrustedCerts") {
      appContext.reactContext?.let { PaseoTsnetWebView.clearTrustedCerts(it) }
      true
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode == PaseoTsnetFileChooserBridge.REQUEST_CODE) {
        PaseoTsnetFileChooserBridge.handleActivityResult(payload.resultCode, payload.data)
      }
    }

    View(PaseoTsnetWebView::class) {
      Events(
        "onNavigationStateChange",
        "onProgress",
        "onLoadError",
        "onSslError",
        "onDownloadRequest",
      )

      Prop("initialUrl") { view: PaseoTsnetWebView, url: String ->
        view.setInitialUrl(url)
      }

      Prop("desktopMode") { view: PaseoTsnetWebView, enabled: Boolean ->
        view.setDesktopMode(enabled)
      }

      AsyncFunction("loadUrl") { view: PaseoTsnetWebView, url: String ->
        view.loadUrl(url)
      }

      AsyncFunction("goBack") { view: PaseoTsnetWebView ->
        view.goBack()
      }

      AsyncFunction("goForward") { view: PaseoTsnetWebView ->
        view.goForward()
      }

      AsyncFunction("reload") { view: PaseoTsnetWebView ->
        view.reload()
      }

      AsyncFunction("stopLoading") { view: PaseoTsnetWebView ->
        view.stopLoading()
      }

      AsyncFunction("respondSslError") { view: PaseoTsnetWebView, proceed: Boolean, remember: Boolean ->
        view.respondSslError(proceed, remember)
      }

      OnViewDestroys { view: PaseoTsnetWebView ->
        view.dispose()
      }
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
