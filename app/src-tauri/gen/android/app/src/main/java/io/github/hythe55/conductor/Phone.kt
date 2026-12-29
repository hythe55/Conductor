package io.github.hythe55.conductor

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.WindowManager
import android.webkit.JavascriptInterface
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject

/**
 * What the page can't do by itself on a phone: use the clipboard, fill the
 * screen while controlling a PC, and tell whether Tailscale is on. Exposed to
 * the page as window.ConductorPhone. [networkChanged] is called when the phone
 * joins or leaves a network, Tailscale's included.
 */
class Phone(private val activity: Activity, private val networkChanged: () -> Unit) {
  // Made on the main thread, which old versions of Android need.
  private val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
  private val connectivity = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

  private val watcher = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) = networkChanged()
    override fun onLost(network: Network) = networkChanged()
  }

  init {
    // Requests leave VPNs out unless told not to.
    val any = NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
    runCatching { connectivity.registerNetworkCallback(any, watcher) }
  }

  fun stop() {
    runCatching { connectivity.unregisterNetworkCallback(watcher) }
  }

  /**
   * The text on the clipboard as {"text", "at"}, `at` being when it was copied
   * in milliseconds since 1970, or 0 when Android doesn't say. Empty when
   * there's no text. Android tells the person each time an app reads it, so
   * the page only asks when they paste.
   */
  @JavascriptInterface
  fun readClipboard(): String = runCatching {
    val clip = clipboard.primaryClip ?: return ""
    if (clip.itemCount == 0) return ""
    val item = clip.getItemAt(0)
    val text = (item.text ?: item.htmlText?.let { item.coerceToText(activity) })?.toString()
    if (text.isNullOrEmpty()) return ""
    val at = if (Build.VERSION.SDK_INT >= 26) clip.description.timestamp else 0L
    JSONObject().put("text", text).put("at", at).toString()
  }.getOrDefault("")

  @JavascriptInterface
  fun writeClipboard(text: String): Boolean =
    runCatching { clipboard.setPrimaryClip(ClipData.newPlainText("Conductor", text)) }.isSuccess

  /** Hides the system bars and keeps the screen on while a PC is being controlled. */
  @JavascriptInterface
  fun session(active: Boolean) {
    activity.runOnUiThread {
      val window = activity.window
      val bars = WindowCompat.getInsetsController(window, window.decorView)
      if (active) {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // A swipe from the edge shows them for a moment.
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.hide(WindowInsetsCompat.Type.systemBars())
      } else {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        bars.show(WindowInsetsCompat.Type.systemBars())
      }
    }
  }

  /** The tap felt when a touch is held long enough to count. */
  @JavascriptInterface
  fun tick() {
    activity.runOnUiThread { activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS) }
  }

  /** Whether a VPN with one of Tailscale's addresses is on, and this app uses it. */
  @JavascriptInterface
  fun tailscale(): Boolean = runCatching {
    @Suppress("DEPRECATION")
    connectivity.allNetworks.any { network ->
      val vpn = connectivity.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
      vpn && connectivity.getLinkProperties(network)?.linkAddresses.orEmpty().any { isTailnet(it.address.address) }
    }
  }.getOrDefault(true)

  /** Opens the Tailscale app. False when it isn't installed. */
  @JavascriptInterface
  fun openTailscale(): Boolean {
    val intent = activity.packageManager.getLaunchIntentForPackage("com.tailscale.ipn") ?: return false
    return runCatching { activity.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.isSuccess
  }

  /** 100.64.0.0/10 or fd7a:115c:a1e0::/48. */
  private fun isTailnet(address: ByteArray): Boolean = when (address.size) {
    4 -> address[0] == 100.toByte() && (address[1].toInt() and 0xc0) == 0x40
    16 -> TAILNET_V6.indices.all { address[it] == TAILNET_V6[it].toByte() }
    else -> false
  }

  companion object {
    private val TAILNET_V6 = intArrayOf(0xfd, 0x7a, 0x11, 0x5c, 0xa1, 0xe0)
  }
}
