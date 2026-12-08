package com.jarvis.studio

import android.app.Activity
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JsResult
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebChromeClient
import android.webkit.WebViewClient
import android.app.AlertDialog
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView

class MainActivity : Activity() {
    private lateinit var address: EditText
    private lateinit var status: TextView
    private lateinit var webView: WebView
    private lateinit var startPanel: LinearLayout
    private var allowedOrigin: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val preferences = getSharedPreferences("studio_app", MODE_PRIVATE)
        startPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 32, 24, 24)
        }
        val title = TextView(this).apply {
            text = "JARVIS STUDIO"
            textSize = 25f
        }
        startPanel.addView(title, params())
        startPanel.addView(TextView(this).apply {
            text = "Connect to the separately authenticated text Studio. Use HTTPS on Wi-Fi. HTTP is allowed only for a debug APK connected to localhost through adb reverse."
        }, params())
        address = EditText(this).apply {
            hint = "https://your-pc-host:54403/standalone/"
            setSingleLine(true)
            setText(preferences.getString("server", ""))
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
        }
        startPanel.addView(address, params())
        status = TextView(this).apply { text = "Studio service is not connected." }
        startPanel.addView(status, params())
        startPanel.addView(Button(this).apply {
            text = "Connect to JARVIS Studio"
            setOnClickListener {
                val target = validateUrl(address.text.toString())
                if (target == null) {
                    status.text = "Enter a valid HTTPS Studio URL. For debug USB testing, use http://localhost:54403/standalone/ after adb reverse."
                    return@setOnClickListener
                }
                allowedOrigin = origin(target)
                preferences.edit().putString("server", target.toString()).apply()
                startPanel.visibility = View.GONE
                webView.visibility = View.VISIBLE
                status.text = "Connecting…"
                webView.loadUrl(target.toString())
            }
        }, params())

        webView = WebView(this).apply {
            visibility = View.GONE
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.allowFileAccessFromFileURLs = false
            settings.allowUniversalAccessFromFileURLs = false
            settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.saveFormData = false
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
            webChromeClient = object : WebChromeClient() {
                override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                    AlertDialog.Builder(this@MainActivity)
                        .setMessage(message.orEmpty())
                        .setPositiveButton("Confirm") { _, _ -> result?.confirm() }
                        .setNegativeButton("Cancel") { _, _ -> result?.cancel() }
                        .setOnCancelListener { result?.cancel() }
                        .show()
                    return true
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val requested = request?.url ?: return true
                    if (origin(requested) == allowedOrigin) return false
                    status.text = "Blocked navigation outside the configured Studio service."
                    return true
                }
            }
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(startPanel, params())
            addView(webView, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                1f
            ))
        })
    }

    override fun onBackPressed() {
        if (webView.visibility == View.VISIBLE && webView.canGoBack()) {
            webView.goBack()
        } else if (webView.visibility == View.VISIBLE) {
            webView.visibility = View.GONE
            startPanel.visibility = View.VISIBLE
        } else {
            super.onBackPressed()
        }
    }

    private fun validateUrl(value: String): Uri? {
        val parsed = try { Uri.parse(value.trim()) } catch (_: Exception) { return null }
        val scheme = parsed.scheme?.lowercase() ?: return null
        val host = parsed.host?.lowercase() ?: return null
        if (parsed.userInfo != null || parsed.query != null || parsed.fragment != null) return null
        val path = parsed.path.orEmpty()
        if (path.isNotEmpty() && path != "/" && path != "/standalone" && path != "/standalone/") return null
        val localHttp = scheme == "http" && BuildConfig.DEBUG &&
            host == "localhost"
        if (scheme != "https" && !localHttp) return null
        if (parsed.port != -1 && parsed.port !in 1..65535) return null
        return parsed.buildUpon().path("/standalone/").build()
    }

    private fun origin(uri: Uri): String =
        "${uri.scheme?.lowercase()}://${uri.host?.lowercase()}:${if (uri.port == -1) defaultPort(uri.scheme) else uri.port}"

    private fun defaultPort(scheme: String?): Int = if (scheme.equals("https", ignoreCase = true)) 443 else 80

    private fun params() = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT
    ).apply { bottomMargin = 12 }
}
