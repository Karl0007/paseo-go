package sh.paseo.tsnet

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

/**
 * Provides SELinux-safe Android network interface enumeration (no NETLINK_ROUTE),
 * active VPN/Wi-Fi/Cellular change detection, and OS HTTP proxy discovery for the
 * embedded Go tsnet engine.
 */
internal class AndroidNetBridge(
  private val context: Context,
  private val onNetworkChanged: (defaultIfName: String, defaultGateway: String) -> Unit,
) {
  private val connectivityManager =
    context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  @Volatile
  private var callbackRegistered = false

  @Volatile
  private var lastTopologySnapshot = ""

  private val networkFingerprints = ConcurrentHashMap<Network, String>()

  private val networkCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      updateNetworkState(network)
    }

    override fun onLost(network: Network) {
      networkFingerprints.remove(network)
      dispatchIfTopologyChanged()
    }

    override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
      updateNetworkState(network, linkPropertiesOverride = linkProperties)
    }

    override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
      // Only react to structural transport/VPN/internet capability transitions,
      // ignoring 5G/Wi-Fi RSSI or bandwidth estimate jitter.
      updateNetworkState(network, capabilitiesOverride = capabilities)
    }
  }

  fun startMonitoring() {
    val cm = connectivityManager ?: return
    if (callbackRegistered) return
    try {
      // Remove NET_CAPABILITY_NOT_VPN so Android fires callbacks whenever any
      // third-party VPN app connects, disconnects, or swaps out.
      val request = NetworkRequest.Builder()
        .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        .build()
      cm.registerNetworkCallback(request, networkCallback)
      callbackRegistered = true
    } catch (_: Throwable) {
      // Fallback: if ACCESS_NETWORK_STATE is restricted, manual notifyNetworkChanged still works.
    }
  }

  fun stopMonitoring() {
    val cm = connectivityManager ?: return
    if (!callbackRegistered) return
    try {
      cm.unregisterNetworkCallback(networkCallback)
    } catch (_: Throwable) {
      // Ignore already-unregistered races on teardown.
    } finally {
      callbackRegistered = false
      networkFingerprints.clear()
      lastTopologySnapshot = ""
    }
  }

  fun currentDefaultRoute(): Pair<String, String> {
    val cm = connectivityManager ?: return "" to ""
    return try {
      val active: Network? = cm.activeNetwork
      val lp: LinkProperties? = if (active != null) cm.getLinkProperties(active) else null
      val ifName = lp?.interfaceName ?: ""
      val gw = lp?.routes
        ?.firstOrNull { route ->
          val isDefault = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            route.isDefaultRoute
          } else {
            route.destination.prefixLength == 0
          }
          isDefault && route.gateway is Inet4Address
        }
        ?.gateway
        ?.hostAddress ?: ""
      ifName to gw
    } catch (_: Throwable) {
      "" to ""
    }
  }

  fun getInterfacesJson(): String {
    val (defaultIfName, defaultGateway) = currentDefaultRoute()
    val arr = JSONArray()
    try {
      val enumIfs = NetworkInterface.getNetworkInterfaces() ?: return "[]"
      for (ni in Collections.list(enumIfs)) {
        val obj = JSONObject()
        val name = ni.name ?: continue
        obj.put("name", name)
        obj.put("index", ni.index)
        obj.put("mtu", runCatching { ni.mtu }.getOrDefault(1500))
        obj.put("up", runCatching { ni.isUp }.getOrDefault(false))
        obj.put("loopback", runCatching { ni.isLoopback }.getOrDefault(false))
        obj.put("pointToPoint", runCatching { ni.isPointToPoint }.getOrDefault(false))
        obj.put("multicast", runCatching { ni.supportsMulticast() }.getOrDefault(false))
        obj.put("broadcast", !runCatching { ni.isPointToPoint }.getOrDefault(false))

        val addrs = JSONArray()
        for (ifaceAddr in ni.interfaceAddresses) {
          val rawHost = ifaceAddr.address?.hostAddress ?: continue
          val cleanHost = rawHost.substringBefore('%')
          val prefix = ifaceAddr.networkPrefixLength.toInt()
          if (prefix > 0) {
            addrs.put("$cleanHost/$prefix")
          } else {
            addrs.put(cleanHost)
          }
        }
        obj.put("addrs", addrs)

        if (defaultIfName.isNotEmpty() && name == defaultIfName) {
          obj.put("defaultRoute", true)
          if (defaultGateway.isNotEmpty()) {
            obj.put("gateway", defaultGateway)
          }
        }
        arr.put(obj)
      }
    } catch (_: Throwable) {
      // Go core falls back safely to loopback if enumeration fails.
    }
    return arr.toString()
  }

  fun getSystemProxy(): String {
    val cm = connectivityManager ?: return ""
    return try {
      val proxy = cm.defaultProxy ?: return ""
      val host = proxy.host?.trim().orEmpty()
      val port = proxy.port
      if (host.isEmpty() || port <= 0) "" else "$host:$port"
    } catch (_: Throwable) {
      ""
    }
  }

  private fun updateNetworkState(
    network: Network,
    linkPropertiesOverride: LinkProperties? = null,
    capabilitiesOverride: NetworkCapabilities? = null,
  ) {
    val cm = connectivityManager ?: return
    val fp = runCatching {
      val lp = linkPropertiesOverride ?: cm.getLinkProperties(network)
      val caps = capabilitiesOverride ?: cm.getNetworkCapabilities(network)
      buildNetworkFingerprint(lp, caps)
    }.getOrDefault("")
    if (fp.isNotEmpty()) {
      networkFingerprints[network] = fp
    }
    dispatchIfTopologyChanged()
  }

  private fun buildNetworkFingerprint(lp: LinkProperties?, caps: NetworkCapabilities?): String {
    val transports = buildString {
      if (caps != null) {
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) append('V')
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) append('W')
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) append('C')
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) append('E')
        if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) append('I')
        if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) append('A')
        if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) append('N')
      }
    }
    val ifName = lp?.interfaceName.orEmpty()
    val addrs = lp?.linkAddresses
      ?.mapNotNull { it.address?.hostAddress?.substringBefore('%') }
      ?.sorted()
      ?.joinToString(",")
      .orEmpty()
    val gw = lp?.routes
      ?.firstOrNull { route ->
        val isDefault = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          route.isDefaultRoute
        } else {
          route.destination.prefixLength == 0
        }
        isDefault && route.gateway is Inet4Address
      }
      ?.gateway
      ?.hostAddress
      .orEmpty()
    return "$transports|$ifName|$addrs|$gw"
  }

  private fun dispatchIfTopologyChanged() {
    val cm = connectivityManager ?: return
    val activeKey = runCatching { cm.activeNetwork?.toString().orEmpty() }.getOrDefault("")
    val entries = networkFingerprints.entries
      .map { "${it.key}=${it.value}" }
      .sorted()
      .joinToString(";")
    val snapshot = "$activeKey::$entries"
    if (snapshot == lastTopologySnapshot) {
      return
    }
    lastTopologySnapshot = snapshot
    val (ifName, gw) = currentDefaultRoute()
    onNetworkChanged(ifName, gw)
  }
}
