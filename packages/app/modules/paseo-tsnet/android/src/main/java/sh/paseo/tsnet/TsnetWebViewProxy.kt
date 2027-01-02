package sh.paseo.tsnet

import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Configures process-local Android WebView proxy routing via androidx.webkit.ProxyController
 * so intranet WebViews route Tailnet domains/IPs through our 127.0.0.1 smart proxy while
 * preserving real URLs, cookies, WebSockets, and public-CDN passthrough via active phone VPN.
 */
internal object TsnetWebViewProxy {
  @Volatile
  private var activePort: Int = 0

  fun isSupported(): Boolean {
    return try {
      WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
    } catch (_: Throwable) {
      false
    }
  }

  fun enable(proxyPort: Int): Boolean {
    if (proxyPort <= 0 || !isSupported()) return false
    if (activePort == proxyPort) return true
    val config = ProxyConfig.Builder()
      .addProxyRule("127.0.0.1:$proxyPort")
      .addBypassRule("localhost")
      .addBypassRule("127.0.0.1")
      .addBypassRule("[::1]")
      .build()
    val latch = CountDownLatch(1)
    ProxyController.getInstance().setProxyOverride(
      config,
      { runnable -> runnable.run() },
      { latch.countDown() },
    )
    latch.await(3, TimeUnit.SECONDS)
    activePort = proxyPort
    return true
  }

  fun disable(): Boolean {
    if (activePort == 0 || !isSupported()) return true
    val latch = CountDownLatch(1)
    try {
      ProxyController.getInstance().clearProxyOverride(
        { runnable -> runnable.run() },
        { latch.countDown() },
      )
      latch.await(3, TimeUnit.SECONDS)
    } catch (_: Throwable) {
      // Ignore if WebView provider wasn't initialized yet.
    } finally {
      activePort = 0
    }
    return true
  }
}
