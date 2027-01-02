package sh.paseo.tsnet

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Build
import android.webkit.CookieManager
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

private const val TRUSTED_CERTS_PREFS = "paseo_tsnet_trusted_certs"
private const val DESKTOP_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/**
 * Shared Tailnet hostname matcher on Android so the native WebView only allows
 * user-approved self-signed certificate pinning on Tailnet destinations and
 * NEVER relaxes TLS verification for public websites.
 */
internal object TsnetTailnetHostMatcher {
  @Volatile
  private var magicDnsSuffix: String = ""

  private val peerHostnames = ConcurrentHashMap.newKeySet<String>()

  fun updateFromStatusJson(statusJson: String) {
    runCatching {
      val obj = JSONObject(statusJson)
      val suffix = obj.optString("magicDnsSuffix", "").trim().lowercase().trim('.')
      if (suffix.isNotEmpty()) {
        magicDnsSuffix = suffix
      }
    }
  }

  fun updateFromPeersJson(peersJson: String) {
    runCatching {
      val arr = JSONArray(peersJson)
      val next = HashSet<String>(arr.length() * 2)
      for (i in 0 until arr.length()) {
        val obj = arr.optJSONObject(i) ?: continue
        val host = obj.optString("hostName", "").trim().lowercase().trim('.')
        if (host.isNotEmpty()) next.add(host)
        val dns = obj.optString("dnsName", "").trim().lowercase().trim('.')
        if (dns.isNotEmpty()) {
          next.add(dns)
          val shortName = dns.substringBefore('.')
          if (shortName.isNotEmpty()) next.add(shortName)
        }
      }
      peerHostnames.clear()
      peerHostnames.addAll(next)
    }
  }

  fun isTailnetHost(rawHost: String?): Boolean {
    val host = rawHost?.trim()?.lowercase()?.removePrefix("[")?.removeSuffix("]")?.trimEnd('.').orEmpty()
    if (host.isEmpty()) return false
    if (isTailscaleIpv4(host) || host.startsWith("fd7a:115c:a1e0:")) return true
    if (host == "ts.net" || host.endsWith(".ts.net")) return true
    val suffix = magicDnsSuffix
    if (suffix.isNotEmpty() && (host == suffix || host.endsWith(".$suffix"))) return true
    return peerHostnames.contains(host)
  }

  private fun isTailscaleIpv4(host: String): Boolean {
    val parts = host.split('.')
    if (parts.size != 4) return false
    val nums = IntArray(4)
    for (i in 0..3) {
      val n = parts[i].toIntOrNull() ?: return false
      if (n < 0 || n > 255) return false
      nums[i] = n
    }
    return nums[0] == 100 && nums[1] in 64..127
  }
}

/** Coordinates Android `<input type="file">` activity results for PaseoTsnetWebView. */
internal object PaseoTsnetFileChooserBridge {
  const val REQUEST_CODE = 41701

  @Volatile
  private var pendingCallback: ValueCallback<Array<Uri>>? = null

  fun launch(activity: Activity?, callback: ValueCallback<Array<Uri>>, intent: Intent): Boolean {
    cancelPending()
    if (activity == null) {
      callback.onReceiveValue(null)
      return false
    }
    pendingCallback = callback
    return try {
      activity.startActivityForResult(intent, REQUEST_CODE)
      true
    } catch (_: Throwable) {
      pendingCallback = null
      callback.onReceiveValue(null)
      false
    }
  }

  fun handleActivityResult(resultCode: Int, data: Intent?) {
    val cb = pendingCallback ?: return
    pendingCallback = null
    if (resultCode != Activity.RESULT_OK) {
      cb.onReceiveValue(null)
      return
    }
    val parsed = WebChromeClient.FileChooserParams.parseResult(resultCode, data)
    if (parsed != null && parsed.isNotEmpty()) {
      cb.onReceiveValue(parsed)
      return
    }
    val clipData = data?.clipData
    if (clipData != null && clipData.itemCount > 0) {
      val uris = ArrayList<Uri>(clipData.itemCount)
      for (i in 0 until clipData.itemCount) {
        clipData.getItemAt(i)?.uri?.let { uris.add(it) }
      }
      cb.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
      return
    }
    val single = data?.data
    cb.onReceiveValue(if (single != null) arrayOf(single) else null)
  }

  fun cancelPending() {
    val cb = pendingCallback
    pendingCallback = null
    cb?.onReceiveValue(null)
  }
}

/**
 * Native Android WebView ExpoView for Paseo Go's built-in Tailnet intranet browser.
 * Pairs with TsnetWebViewProxy (androidx.webkit.ProxyController) and adds:
 * - Persistent cookies, DOM storage, zoom, and Desktop UA toggle
 * - Tailnet-only fingerprint-pinned self-signed HTTPS certificate approval
 * - HTML `<input type="file">` chooser and download request forwarding
 */
@SuppressLint("SetJavaScriptEnabled")
class PaseoTsnetWebView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {

  private val onNavigationStateChange by EventDispatcher()
  private val onProgress by EventDispatcher()
  private val onLoadError by EventDispatcher()
  private val onSslError by EventDispatcher()
  private val onDownloadRequest by EventDispatcher()

  private val trustedCertsPrefs =
    context.applicationContext.getSharedPreferences(TRUSTED_CERTS_PREFS, Context.MODE_PRIVATE)

  private val webView: WebView = WebView(context)
  private val defaultUserAgent: String

  private var desktopMode: Boolean = false
  private var initialUrlLoaded: Boolean = false
  private var pendingInitialUrl: String = ""
  private var isPageLoading: Boolean = false

  private var pendingSslHandler: SslErrorHandler? = null
  private var pendingSslHost: String = ""
  private var pendingSslFingerprint: String = ""

  init {
    orientation = VERTICAL
    webView.layoutParams = LinearLayout.LayoutParams(
      LinearLayout.LayoutParams.MATCH_PARENT,
      LinearLayout.LayoutParams.MATCH_PARENT,
    )

    val settings = webView.settings
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = true
    settings.databaseEnabled = true
    settings.allowFileAccess = false
    settings.allowContentAccess = true
    settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
    settings.setSupportZoom(true)
    settings.builtInZoomControls = true
    settings.displayZoomControls = false
    settings.useWideViewPort = true
    settings.loadWithOverviewMode = true
    settings.mediaPlaybackRequiresUserGesture = false
    settings.setSupportMultipleWindows(false)
    defaultUserAgent = settings.userAgentString.orEmpty()

    CookieManager.getInstance().setAcceptCookie(true)
    CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

    webView.webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        isPageLoading = true
        emitNavState(loading = true, urlOverride = url)
      }

      override fun onPageFinished(view: WebView, url: String?) {
        isPageLoading = false
        emitNavState(loading = false, urlOverride = url)
      }

      override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
        emitNavState(loading = isPageLoading, urlOverride = url)
      }

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError,
      ) {
        if (!request.isForMainFrame) return
        onLoadError(
          mapOf(
            "url" to request.url.toString(),
            "code" to error.errorCode,
            "description" to (error.description?.toString() ?: "Load error"),
          ),
        )
      }

      @SuppressLint("WebViewClientOnReceivedSslError")
      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        val rawUrl = error.url.orEmpty()
        val host = runCatching { Uri.parse(rawUrl).host?.lowercase().orEmpty() }.getOrDefault("")
        val isTailnet = TsnetTailnetHostMatcher.isTailnetHost(host)
        val (fingerprint, subject, issuer) = extractCertInfo(error.certificate)

        if (!isTailnet) {
          handler.cancel()
          onSslError(
            mapOf(
              "host" to host,
              "url" to rawUrl,
              "fingerprintSha256" to fingerprint,
              "subject" to subject,
              "issuer" to issuer,
              "isTailnetHost" to false,
            ),
          )
          return
        }

        val pinned = if (host.isNotEmpty()) trustedCertsPrefs.getString(host, null) else null
        if (pinned != null && fingerprint.isNotEmpty() && pinned == fingerprint) {
          handler.proceed()
          return
        }

        cancelPendingSsl()
        pendingSslHandler = handler
        pendingSslHost = host
        pendingSslFingerprint = fingerprint
        onSslError(
          mapOf(
            "host" to host,
            "url" to rawUrl,
            "fingerprintSha256" to fingerprint,
            "subject" to subject,
            "issuer" to issuer,
            "isTailnetHost" to true,
          ),
        )
      }
    }

    webView.webChromeClient = object : WebChromeClient() {
      override fun onProgressChanged(view: WebView, newProgress: Int) {
        onProgress(mapOf("progress" to newProgress))
      }

      override fun onReceivedTitle(view: WebView, title: String?) {
        emitNavState(loading = isPageLoading, titleOverride = title)
      }

      override fun onShowFileChooser(
        webView: WebView,
        filePathCallback: ValueCallback<Array<Uri>>,
        fileChooserParams: FileChooserParams,
      ): Boolean {
        val intent = runCatching { fileChooserParams.createIntent() }.getOrNull()
          ?: Intent(Intent.ACTION_GET_CONTENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
          }
        return PaseoTsnetFileChooserBridge.launch(
          appContext.currentActivity,
          filePathCallback,
          intent,
        )
      }
    }

    webView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
      val guessed = runCatching {
        android.webkit.URLUtil.guessFileName(url, contentDisposition, mimeType)
      }.getOrDefault("download")
      onDownloadRequest(
        mapOf(
          "url" to url.orEmpty(),
          "filename" to guessed,
          "mimeType" to mimeType.orEmpty(),
        ),
      )
    }

    addView(webView)
  }

  fun setInitialUrl(url: String) {
    val trimmed = url.trim()
    if (trimmed.isEmpty()) return
    pendingInitialUrl = trimmed
    if (!initialUrlLoaded) {
      initialUrlLoaded = true
      webView.loadUrl(trimmed)
    }
  }

  fun setDesktopMode(enabled: Boolean) {
    if (desktopMode == enabled) return
    desktopMode = enabled
    webView.settings.userAgentString = if (enabled) DESKTOP_USER_AGENT else defaultUserAgent
    if (!webView.url.isNullOrEmpty()) {
      webView.reload()
    }
  }

  fun loadUrl(url: String) {
    val trimmed = url.trim()
    if (trimmed.isEmpty()) return
    cancelPendingSsl()
    initialUrlLoaded = true
    webView.loadUrl(trimmed)
  }

  fun goBack(): Boolean {
    if (!webView.canGoBack()) return false
    webView.goBack()
    return true
  }

  fun goForward(): Boolean {
    if (!webView.canGoForward()) return false
    webView.goForward()
    return true
  }

  fun reload() {
    if (webView.url.isNullOrEmpty() && pendingInitialUrl.isNotEmpty()) {
      webView.loadUrl(pendingInitialUrl)
    } else {
      webView.reload()
    }
  }

  fun stopLoading() {
    webView.stopLoading()
  }

  fun respondSslError(proceed: Boolean, remember: Boolean) {
    val handler = pendingSslHandler ?: return
    val host = pendingSslHost
    val fp = pendingSslFingerprint
    pendingSslHandler = null
    pendingSslHost = ""
    pendingSslFingerprint = ""
    if (proceed) {
      if (remember && host.isNotEmpty() && fp.isNotEmpty()) {
        trustedCertsPrefs.edit().putString(host, fp).apply()
      }
      handler.proceed()
    } else {
      handler.cancel()
    }
  }

  fun dispose() {
    cancelPendingSsl()
    PaseoTsnetFileChooserBridge.cancelPending()
    runCatching {
      webView.stopLoading()
      webView.webChromeClient = null
      webView.loadUrl("about:blank")
      removeView(webView)
      webView.destroy()
    }
  }

  private fun cancelPendingSsl() {
    val old = pendingSslHandler
    pendingSslHandler = null
    pendingSslHost = ""
    pendingSslFingerprint = ""
    old?.cancel()
  }

  private fun emitNavState(
    loading: Boolean,
    urlOverride: String? = null,
    titleOverride: String? = null,
  ) {
    onNavigationStateChange(
      mapOf(
        "url" to (urlOverride ?: webView.url.orEmpty()),
        "title" to (titleOverride ?: webView.title.orEmpty()),
        "canGoBack" to webView.canGoBack(),
        "canGoForward" to webView.canGoForward(),
        "loading" to loading,
      ),
    )
  }

  companion object {
    fun clearTrustedCerts(context: Context) {
      context.applicationContext
        .getSharedPreferences(TRUSTED_CERTS_PREFS, Context.MODE_PRIVATE)
        .edit()
        .clear()
        .apply()
    }

    private fun extractCertInfo(cert: SslCertificate?): Triple<String, String, String> {
      if (cert == null) return Triple("", "", "")
      val subject = cert.issuedTo?.cName.orEmpty().ifEmpty { cert.issuedTo?.dName.orEmpty() }
      val issuer = cert.issuedBy?.cName.orEmpty().ifEmpty { cert.issuedBy?.dName.orEmpty() }
      val derBytes: ByteArray? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          cert.x509Certificate?.encoded
        } else {
          @Suppress("DEPRECATION")
          SslCertificate.saveState(cert)?.getByteArray("x509-certificate")
        }
      }.getOrNull()
      val fp = if (derBytes != null && derBytes.isNotEmpty()) {
        val digest = MessageDigest.getInstance("SHA-256").digest(derBytes)
        digest.joinToString(":") { b -> "%02X".format(b) }
      } else {
        ""
      }
      return Triple(fp, subject, issuer)
    }
  }
}
