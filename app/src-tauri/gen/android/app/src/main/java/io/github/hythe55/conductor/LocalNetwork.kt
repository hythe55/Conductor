package io.github.hythe55.conductor

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.webkit.JavascriptInterface
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import org.json.JSONArray
import org.json.JSONObject

/**
 * Finds PCs on the phone's local network and sends Wake-on-LAN packets over
 * Wi-Fi (or Ethernet). Tailscale cannot carry LAN broadcast packets.
 * Exposed to the page as window.ConductorNetwork, which hears how sending
 * went through [tell] as JSON.
 */
class LocalNetwork(private val activity: Activity, private val tell: (String) -> Unit) {
  private val connectivity by lazy {
    activity.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
  }

  /** Whether Android lets the app reach the local network now. */
  @JavascriptInterface
  fun allowed(): Boolean =
    Build.VERSION.SDK_INT < 37 || activity.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED

  /** Asks the person for local network access, when Android requires it. */
  @JavascriptInterface
  fun ask() {
    activity.runOnUiThread { activity.requestPermissions(arrayOf(PERMISSION), REQUEST) }
  }

  /** True when the phone is on one of the target's LANs. No packets are sent. */
  @JavascriptInterface
  fun canWake(adapters: String): Boolean =
    runCatching { routes(adapters).isNotEmpty() }.getOrDefault(false)

  /**
   * Sends magic packets directly on the matching physical network, on a thread
   * of its own: the page stands still until a call into the app returns. The
   * page hears {"id", "error"}, `error` being empty when they were sent.
   */
  @JavascriptInterface
  fun wake(id: Int, adapters: String) {
    Thread { tell(JSONObject().put("id", id).put("error", send(adapters)).toString()) }.start()
  }

  private fun send(adapters: String): String {
    if (!allowed()) return "Allow Nearby devices access for Conductor in Android settings to send wake packets."
    return try {
      val matches = routes(adapters)
      if (matches.isEmpty()) {
        return "Android found no Wi-Fi/Ethernet interface on the sleeping PC's subnet."
      }

      var sent = false
      var firstFailure: String? = null
      var vpnBlockedBinding = false
      for (route in matches) {
        try {
          var chosen = DatagramSocket()
          try {
            // Prefer the physical Wi-Fi/Ethernet network instead of the VPN.
            route.network.bindSocket(chosen)
          } catch (e: java.net.SocketException) {
            chosen.close()
            if (!isBypassDenied(e)) throw e
            // VPNs may disallow selecting the underlying network even when
            // ordinary sockets can still send packets to the local subnet.
            vpnBlockedBinding = true
            chosen = DatagramSocket()
          }
          chosen.use { socket ->
            socket.broadcast = true
            val packet = ByteArray(102) { i ->
              if (i < 6) 0xff.toByte() else route.target.mac[(i - 6) % 6]
            }
            val destinations = listOf(-1, route.localBroadcast, route.target.address or route.target.mask.inv(), route.target.address).distinct()
            for (round in 0 until 3) {
              if (round > 0) Thread.sleep(300)
              for (address in destinations) {
                val destination = InetAddress.getByAddress(bytes(address))
                for (port in listOf(9, 7)) {
                  try {
                    socket.send(DatagramPacket(packet, packet.size, destination, port))
                    sent = true
                  } catch (e: Exception) {
                    if (firstFailure == null) firstFailure = "${e.javaClass.simpleName}: ${e.message ?: "unknown error"}"
                  }
                }
              }
            }
          }
        } catch (e: Exception) {
          if (firstFailure == null) firstFailure = "${e.javaClass.simpleName}: ${e.message ?: "unknown error"}"
        }
      }

      if (sent) "" else if (vpnBlockedBinding) {
        "Android's VPN restricted direct Wi-Fi access, and the fallback could not send wake packets. " +
          "Check 'Block connections without VPN' in Android's VPN settings. " +
          "If using a Tailscale exit node, enable 'Allow LAN access'. " +
          "${firstFailure ?: "No packets were sent"}"
      } else "Android could not send wake packets: ${firstFailure ?: "no packets were sent"}"
    } catch (e: Exception) {
      "Android could not prepare Wake-on-LAN: ${e.javaClass.simpleName}: ${e.message ?: "unknown error"}"
    }
  }

  /** True when [requestCode] was this permission's, so the page should be told. */
  fun onResult(requestCode: Int): Boolean = requestCode == REQUEST

  private data class Target(val mac: ByteArray, val address: Int, val mask: Int, val prefix: Int)
  private data class Route(val network: Network, val target: Target, val localBroadcast: Int)

  private fun routes(json: String): List<Route> {
    val items = JSONArray(json)
    val targets = buildList {
      for (i in 0 until items.length()) {
        val item = items.optJSONObject(i) ?: continue
        val address = parseIp(item.optString("address")) ?: continue
        val mac = parseMac(item.optString("mac")) ?: continue
        val prefix = item.optInt("prefix", -1)
        if (prefix !in 1..32) continue
        val mask = -1 shl (32 - prefix)
        add(Target(mac, address, mask, prefix))
      }
    }
    if (targets.isEmpty()) return emptyList()

    val result = mutableListOf<Route>()
    for (network in connectivity.allNetworks) {
      val caps = connectivity.getNetworkCapabilities(network) ?: continue
      if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
      if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
          !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) continue
      val properties = connectivity.getLinkProperties(network) ?: continue
      for (link in properties.linkAddresses) {
        val address = link.address as? Inet4Address ?: continue
        if (address.isLoopbackAddress || address.isLinkLocalAddress) continue
        val local = ipInt(address.address)
        if (link.prefixLength !in 1..32) continue
        val localMask = -1 shl (32 - link.prefixLength)
        for (target in targets) {
          // The phone and PC can advertise different prefix lengths while
          // still sharing the same physical LAN. Use Android's actual route.
          if ((local and localMask) == (target.address and localMask)) {
            result.add(Route(network, target, local or localMask.inv()))
          }
        }
      }
    }
    return result
  }

  private fun isBypassDenied(error: java.net.SocketException): Boolean {
    val message = error.message.orEmpty()
    return message.contains("EPERM") || message.contains("Operation not permitted", ignoreCase = true)
  }

  private fun parseIp(value: String): Int? {
    val parts = value.split('.')
    if (parts.size != 4) return null
    var address = 0
    for (part in parts) {
      if (part.isEmpty() || part.length > 3 || part.any { !it.isDigit() }) return null
      val octet = part.toIntOrNull() ?: return null
      if (octet !in 0..255) return null
      address = (address shl 8) or octet
    }
    return address
  }

  private fun parseMac(value: String): ByteArray? {
    val parts = value.replace('-', ':').split(':')
    if (parts.size != 6) return null
    val bytes = ByteArray(6)
    for ((i, part) in parts.withIndex()) {
      if (part.length != 2) return null
      val octet = part.toIntOrNull(16) ?: return null
      bytes[i] = octet.toByte()
    }
    return bytes
  }

  private fun ipInt(address: ByteArray): Int =
    address.fold(0) { value, octet -> (value shl 8) or (octet.toInt() and 0xff) }

  private fun bytes(address: Int): ByteArray =
    byteArrayOf((address ushr 24).toByte(), (address ushr 16).toByte(),
      (address ushr 8).toByte(), address.toByte())

  companion object {
    const val PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"
    private const val REQUEST = 4280
  }
}
