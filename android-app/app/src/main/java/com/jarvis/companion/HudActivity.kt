package com.jarvis.companion

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import org.json.JSONObject

/**
 * The laptop's JARVIS HUD (wake word, voice, chat, panels) in a built-in browser view.
 *
 * The page signs its API calls with this phone's enrolled key through [NativeSigner]; no second
 * browser enrollment is needed. Only pages from the configured JARVIS server are loaded, and the
 * signer only signs session requests and API request canonicals, never arbitrary text.
 */
class HudActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var origin: Uri
    private var pendingPermission: PermissionRequest? = null

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val session = CompanionSession(this)
        origin = Uri.parse(session.serverUrl.trim().trimEnd('/'))
        if (origin.scheme != "https" || origin.host.isNullOrBlank() || !session.enrolled || !session.keys.hasIdentity()) {
            Toast.makeText(this, "Connect this phone to JARVIS first.", Toast.LENGTH_LONG).show()
            finish(); return
        }
        web = WebView(this)
        setContentView(web)
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
        }
        web.addJavascriptInterface(NativeSigner(session.keys, android.os.Build.MODEL ?: "Android phone"), "JarvisNative")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (sameOrigin(request.url)) return false
                // Anything off the JARVIS server opens outside the app, never with the signer attached.
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (!sameOrigin(request.origin)) { request.deny(); return@runOnUiThread }
                    val needed = mutableListOf<String>()
                    if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) needed += Manifest.permission.RECORD_AUDIO
                    if (request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) needed += Manifest.permission.CAMERA
                    val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
                    if (missing.isEmpty()) request.grant(request.resources)
                    else { pendingPermission = request; requestPermissions(missing.toTypedArray(), REQUEST_MEDIA) }
                }
            }
        }
        // "/" is the HUD; "/studio/" is the owner Studio (needs the device-management permission).
        val page = if (intent.getStringExtra(EXTRA_PAGE) == PAGE_STUDIO) "/studio/" else "/"
        web.loadUrl(origin.toString() + page)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val request = pendingPermission ?: return
        pendingPermission = null
        val granted = request.resources.filter { resource ->
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
                else -> false
            }
        }
        if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
    }

    @Deprecated("Activity back handling")
    override fun onBackPressed() {
        if (::web.isInitialized && web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        if (::web.isInitialized) { web.removeJavascriptInterface("JarvisNative"); web.destroy() }
        super.onDestroy()
    }

    private fun sameOrigin(url: Uri?): Boolean = url != null && url.scheme == origin.scheme &&
        url.host.equals(origin.host, ignoreCase = true) && effectivePort(url) == effectivePort(origin)

    private fun effectivePort(url: Uri): Int = if (url.port != -1) url.port else 443

    companion object {
        const val EXTRA_PAGE = "page"
        const val PAGE_STUDIO = "studio"
        private const val REQUEST_MEDIA = 41
    }
}

/** The only signing the HUD page may ask for: a session request or one API request canonical. */
class NativeSigner(private val keys: DeviceKeyStore, private val deviceName: String) {
    @JavascriptInterface
    fun deviceInfo(): String = JSONObject().put("deviceId", keys.deviceId()).put("deviceName", deviceName).toString()

    @JavascriptInterface
    fun sign(payload: String): String {
        val now = System.currentTimeMillis()
        SESSION.matchEntire(payload)?.let { match ->
            return if (fresh(match.groupValues[1], now)) keys.sign(payload) else ""
        }
        REQUEST.matchEntire(payload)?.let { match ->
            return if (fresh(match.groupValues[4], now)) keys.sign(payload) else ""
        }
        return ""
    }

    private fun fresh(timestamp: String, now: Long): Boolean =
        timestamp.toLongOrNull()?.let { kotlin.math.abs(now - it) <= 5 * 60_000L } ?: false

    private companion object {
        val SESSION = Regex("SESSION_REQUEST:(\\d{13}):([0-9a-f]{32,128})")
        val REQUEST = Regex("(GET|POST|PUT|PATCH|DELETE):(/api/[A-Za-z0-9/_.~%-]*):([A-Za-z0-9_.-]{8,200}):(\\d{13}):([0-9a-f]{32,128}):([0-9a-f]{64})")
    }
}
