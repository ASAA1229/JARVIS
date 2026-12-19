package com.jarvis.companion

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject

/**
 * First screen of the companion: HUD-styled cards with a guided, owner-approved connection flow.
 *
 * Security is unchanged: the server must be an HTTPS origin (ServerAddress + JarvisApiClient), enrollment
 * needs a one-time transaction created on an owner device and the owner's explicit approval there, and the
 * phone's key never leaves DeviceKeyStore. A revoked phone wipes its identity (CompanionSession.wipe).
 */
class MainActivity : Activity() {
    private lateinit var server: EditText
    private lateinit var transactionId: EditText
    private lateinit var enrollmentLink: EditText
    private lateinit var enrollmentCode: EditText
    private lateinit var phoneName: EditText
    private lateinit var request: EditText
    private lateinit var targetDeviceId: EditText
    private lateinit var status: TextView
    private lateinit var chip: TextView
    private lateinit var chipHost: TextView
    private lateinit var appList: LinearLayout
    private lateinit var keys: DeviceKeyStore
    private lateinit var session: CompanionSession
    private lateinit var prefs: android.content.SharedPreferences

    private lateinit var stepsBox: LinearLayout
    private lateinit var connectedBox: LinearLayout
    private lateinit var manualBox: LinearLayout
    private lateinit var useLinkButton: Button
    private lateinit var requestButton: Button
    private lateinit var checkButton: Button
    private lateinit var hudButton: Button
    private lateinit var studioButton: Button
    private val stepBadges = mutableMapOf<ConnectStep, TextView>()
    private var showStepsWhileConnected = false
    private var client: JarvisApiClient? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        session = CompanionSession(this)
        keys = session.keys
        prefs = getSharedPreferences("jarvis_ui", MODE_PRIVATE)
        window.decorView.setBackgroundColor(HudStyle.BG)
        @Suppress("DEPRECATION")
        run { window.statusBarColor = HudStyle.BG; window.navigationBarColor = HudStyle.BG }

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = dp(16)
            setPadding(pad, dp(20), pad, dp(24))
        }
        val scroll = ScrollView(this).apply { setBackgroundColor(HudStyle.BG); isFillViewport = true; addView(column) }

        buildHeader(column)
        buildConnectCard(column)
        buildLaunchCard(column)
        buildAskCard(column)
        buildNotificationsCard(column)
        buildPhoneAppsCard(column)
        val ownerCard = HudStyle.card(this, column, "Owner panels",
            "Signed requests to the JARVIS core. The core's policy decides what this phone may see and do.")
        OwnerPanels(this, session, { activeClient() }) { _, action -> background(action) }.attach(ownerCard)
        column.addView(HudStyle.body(this, "JARVIS Companion ${BuildConfig.VERSION_NAME} \u2022 HTTPS only \u2022 owner-approved enrollment",
            HudStyle.TEXT_FAINT, 11f).apply { gravity = Gravity.CENTER }, HudStyle.matchWidth(this, 0))

        setContentView(scroll)
        handleEnrollmentIntent(intent)
        if (session.enrolled && session.notificationsEnabled) ApprovalPollWorker.schedule(this)
        refreshUi()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleEnrollmentIntent(intent)
    }

    // ---- layout ----

    private fun buildHeader(column: LinearLayout) {
        column.addView(TextView(this).apply {
            text = "JARVIS"
            setTextColor(HudStyle.CYAN)
            textSize = 30f
            letterSpacing = 0.35f
            typeface = android.graphics.Typeface.create(android.graphics.Typeface.SANS_SERIF, android.graphics.Typeface.BOLD)
        }, HudStyle.matchWidth(this, 0))
        column.addView(HudStyle.body(this, "COMPANION", HudStyle.TEXT_DIM, 12f).apply { letterSpacing = 0.4f }, HudStyle.matchWidth(this, 12))
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        chip = HudStyle.chip(this)
        row.addView(chip, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        chipHost = HudStyle.body(this, "", HudStyle.TEXT_DIM, 12f).apply { setPadding(dp(10), 0, 0, 0); isSingleLine = true }
        row.addView(chipHost, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        column.addView(row, HudStyle.matchWidth(this, 12))
        status = HudStyle.body(this, "Not connected. Enrollment codes expire quickly and need explicit approval on an owner device.", HudStyle.TEXT, 13f).apply {
            background = HudStyle.rounded(this@MainActivity, HudStyle.FIELD, HudStyle.CYAN_FAINT, radiusDp = 10)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        column.addView(status, HudStyle.matchWidth(this, 16))
    }

    private fun buildConnectCard(column: LinearLayout) {
        val card = HudStyle.card(this, column, "Connect this phone",
            "Pair this phone with your JARVIS core. An owner device creates the enrollment and must approve this phone.")
        connectedBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        card.addView(connectedBox, HudStyle.matchWidth(this, 0))
        connectedBox.addView(HudStyle.body(this, "This phone is enrolled. If the session expired, reconnect; the core decides what it may do.", HudStyle.TEXT_DIM), HudStyle.matchWidth(this, 8))
        HudStyle.button(this, connectedBox, "Reconnect session") {
            background {
                session.serverUrl = requireServer()
                client = session.connect()
                "Authenticated session established for " + keys.deviceId()
            }
        }
        HudStyle.button(this, connectedBox, "Show enrollment steps") {
            showStepsWhileConnected = !showStepsWhileConnected
            refreshUi()
        }

        stepsBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        card.addView(stepsBox, HudStyle.matchWidth(this, 0))

        val savedServer = prefs.getString("server", null)
        val step1 = step(stepsBox, ConnectStep.SERVER, "1", "Server address", "The HTTPS address of your JARVIS core (public address or the laptop's LAN listener). Filled in automatically when you scan the QR code.")
        server = HudStyle.field(this, step1, "Server", "https://jarvis.example.com", ServerAddress.initialValue(savedServer, BuildConfig.JARVIS_DEFAULT_SERVER)).apply {
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
        }

        val step2 = step(stepsBox, ConnectStep.LINK, "2", "Enrollment link", "On an owner device open JARVIS \u2192 Devices \u2192 Add device. Scan its QR code with the phone camera, or copy its jarvis://enroll link and paste it here.")
        enrollmentLink = HudStyle.field(this, step2, "Enrollment link", "jarvis://enroll?transaction=\u2026 (empty = use clipboard)", "")
        useLinkButton = HudStyle.button(this, step2, "Use pasted link") { usePastedLink() }
        manualBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        HudStyle.button(this, step2, "Enter the code manually") {
            manualBox.visibility = if (manualBox.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }
        step2.addView(manualBox, HudStyle.matchWidth(this, 0))
        transactionId = HudStyle.field(this, manualBox, "Transaction ID", "enr-\u2026", "")
        enrollmentCode = HudStyle.field(this, manualBox, "One-time code", "Code shown on the owner device", "")

        val step3 = step(stepsBox, ConnectStep.REQUEST, "3", "Request enrollment", "Sends this phone's new public key. Nothing is granted until the owner approves.")
        phoneName = HudStyle.field(this, step3, "Phone name", "Shown to the owner when approving", android.os.Build.MODEL ?: "Android phone")
        requestButton = HudStyle.button(this, step3, "Request enrollment") {
            background {
                val address = requireServer()
                val api = JarvisApiClient(address, keys)
                val result = api.enroll(transactionId.text.toString().trim(),
                    enrollmentCode.text.toString().trim(), phoneName.text.toString().trim())
                prefs.edit().putString("server", address).putBoolean(PENDING_KEY, true).apply()
                client = api
                result
            }
        }

        step(stepsBox, ConnectStep.APPROVAL, "4", "Owner approval", "Approve this phone on your owner device (pending enrollment requests) with a fresh authenticator code. Check the phone name before approving.")

        val step5 = step(stepsBox, ConnectStep.CONNECTED, "5", "Check approval & connect", "Opens a signed session once the owner approved this exact request.")
        checkButton = HudStyle.button(this, step5, "Check approval & connect") {
            background {
                val address = requireServer()
                val api = JarvisApiClient(address, keys)
                session.serverUrl = address
                val result = session.guard { api.checkEnrollment(transactionId.text.toString().trim(),
                    enrollmentCode.text.toString().trim()) }
                client = api
                if (api.hasSession()) {
                    session.enrolled = true
                    prefs.edit().putBoolean(PENDING_KEY, false).apply()
                    showStepsWhileConnected = false
                    "Phone enrolled. Approval notifications stay off until you enable them below."
                } else result
            }
        }

        val watcher = object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) = refreshUi()
        }
        server.addTextChangedListener(watcher)
        transactionId.addTextChangedListener(watcher)
        enrollmentCode.addTextChangedListener(watcher)
    }

    /** One numbered step: badge, title, explanation, and a container for its inputs and action. */
    private fun step(parent: LinearLayout, key: ConnectStep, number: String, title: String, detail: String): LinearLayout {
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val badge = TextView(this).apply {
            text = number
            gravity = Gravity.CENTER
            textSize = 13f
            typeface = android.graphics.Typeface.create(android.graphics.Typeface.SANS_SERIF, android.graphics.Typeface.BOLD)
        }
        stepBadges[key] = badge
        row.addView(badge, LinearLayout.LayoutParams(dp(28), dp(28)).apply { marginEnd = dp(12) })
        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        content.addView(HudStyle.body(this, title, HudStyle.TEXT, 15f).apply {
            typeface = android.graphics.Typeface.create(android.graphics.Typeface.SANS_SERIF, android.graphics.Typeface.BOLD)
        }, HudStyle.matchWidth(this, 2))
        content.addView(HudStyle.body(this, detail, HudStyle.TEXT_DIM, 13f), HudStyle.matchWidth(this, 8))
        row.addView(content, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        parent.addView(row, HudStyle.matchWidth(this, 12))
        return content
    }

    private fun buildLaunchCard(column: LinearLayout) {
        val card = HudStyle.card(this, column, "JARVIS", "The full HUD (wake word, voice, chat, panels) and the owner Studio, signed with this phone's key.")
        hudButton = HudStyle.button(this, card, "Open JARVIS HUD") {
            if (!session.enrolled) status.text = NOT_CONNECTED
            else startActivity(Intent(this@MainActivity, HudActivity::class.java))
        }
        studioButton = HudStyle.button(this, card, "Open JARVIS Studio (owner)") {
            if (!session.enrolled) status.text = NOT_CONNECTED
            else startActivity(Intent(this@MainActivity, HudActivity::class.java).putExtra(HudActivity.EXTRA_PAGE, HudActivity.PAGE_STUDIO))
        }
    }

    private fun buildAskCard(column: LinearLayout) {
        val card = HudStyle.card(this, column, "Ask JARVIS")
        request = HudStyle.field(this, card, "Request", "What can you help me with?", "What can you help me with?", singleLine = false)
        HudStyle.button(this, card, "Send request") {
            background {
                val api = connectedClient()
                val reply = session.guard { api.sendRequest(request.text.toString()) }
                reply.state + ": " + reply.message
            }
        }
        HudStyle.button(this, card, "Sync live events") {
            background {
                val api = connectedClient()
                val batch = api.events(session.eventCursor)
                // Advance only past events actually delivered; a gap means the core's buffer rolled over.
                session.eventCursor = batch.events.lastOrNull()?.seq ?: batch.latestSeq
                val missed = if (batch.gap) "Some events were missed; refresh task lists.\n" else ""
                missed + if (batch.events.isEmpty()) "No new events." else batch.events.joinToString("\n") { it.type + " " + it.summary }
            }
        }
        HudStyle.button(this, card, "Stop all activity from this phone") {
            background {
                val api = connectedClient()
                api.stopAll()
            }
        }
    }

    private fun buildNotificationsCard(column: LinearLayout) {
        val card = HudStyle.card(this, column, "Approval notifications",
            "Optional background polling for pending approvals at Android's minimum interval (about 15 minutes). Notification text never includes the directive.")
        HudStyle.button(this, card, "Enable approval notifications") { requestApprovalAlerts() }
        HudStyle.button(this, card, "Disable approval notifications") { disableApprovalAlerts() }
    }

    private fun buildPhoneAppsCard(column: LinearLayout) {
        val card = HudStyle.card(this, column, "Phone apps",
            "Local discovery only. Tap an app to open it; JARVIS does not silently control other apps.")
        HudStyle.button(this, card, "Discover launchable phone apps") { discoverPhoneApps() }
        targetDeviceId = HudStyle.field(this, card, "Target Android device ID (owner phone only)", "Device ID", "")
        HudStyle.button(this, card, "Request app inventory from target phone") {
            background {
                val api = connectedClient()
                api.requestAndroidInventory(targetDeviceId.text.toString().trim())
            }
        }
        HudStyle.button(this, card, "Check for a core command (this phone)") {
            background {
                val api = connectedClient()
                api.pollAndroidInventory { buildAppInventory() }
            }
        }
        HudStyle.button(this, card, "View recent remote inventory results") {
            background {
                val api = connectedClient()
                api.androidInventoryResults()
            }
        }
        appList = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        card.addView(appList, HudStyle.matchWidth(this, 0))
    }

    // ---- state ----

    private fun hasEnrollmentDetails() =
        transactionId.text.isNotBlank() && enrollmentCode.text.isNotBlank()

    private fun currentStep(): ConnectStep = ConnectFlow.current(
        serverValid = ServerAddress.isValid(server.text.toString()),
        hasEnrollmentDetails = hasEnrollmentDetails(),
        requestPending = prefs.getBoolean(PENDING_KEY, false),
        enrolled = session.enrolled,
    )

    /** Status chip, which step is current, and which single button is the primary action. */
    private fun refreshUi() {
        if (!::studioButton.isInitialized) return
        val step = currentStep()
        val host = ServerAddress.displayHost(server.text.toString())
        when {
            session.enrolled -> HudStyle.setChip(chip, "Connected", HudStyle.GREEN)
            prefs.getBoolean(PENDING_KEY, false) -> HudStyle.setChip(chip, "Waiting for approval", HudStyle.AMBER)
            else -> HudStyle.setChip(chip, "Not connected", HudStyle.TEXT_DIM)
        }
        chipHost.text = host ?: "No server set"

        connectedBox.visibility = if (session.enrolled) View.VISIBLE else View.GONE
        stepsBox.visibility = if (!session.enrolled || showStepsWhileConnected) View.VISIBLE else View.GONE

        for ((key, badge) in stepBadges) {
            val active = key == step || (step == ConnectStep.APPROVAL && key == ConnectStep.CONNECTED)
            val done = step.ordinal > key.ordinal && step != ConnectStep.CONNECTED
            val color = when { active -> HudStyle.CYAN; done -> HudStyle.GREEN; else -> HudStyle.TEXT_FAINT }
            badge.setTextColor(if (active) HudStyle.BG else color)
            badge.background = HudStyle.rounded(this, if (active) HudStyle.CYAN else android.graphics.Color.TRANSPARENT, color, radiusDp = 14)
        }
        HudStyle.setPrimary(useLinkButton, step == ConnectStep.LINK)
        HudStyle.setPrimary(requestButton, step == ConnectStep.REQUEST)
        HudStyle.setPrimary(checkButton, step == ConnectStep.APPROVAL)
        HudStyle.setPrimary(hudButton, session.enrolled)
        HudStyle.setPrimary(studioButton, false)
    }

    /** The server address as a canonical HTTPS origin, or a clear error before any request is made. */
    private fun requireServer(): String =
        ServerAddress.normalize(server.text.toString())
            ?: throw IllegalArgumentException("Enter the JARVIS server as an HTTPS address, for example https://jarvis.example.com (HTTPS only, no path).")

    /** Reuse the open session, or open one (wiping local state if the core reports revocation). */
    private fun activeClient(): JarvisApiClient {
        val existing = client
        if (existing != null && existing.hasSession()) return existing
        return session.connect().also { client = it }
    }

    /** The open session, reopened automatically for an enrolled phone; a clear next step otherwise. */
    private fun connectedClient(): JarvisApiClient {
        if (!session.enrolled) error(NOT_CONNECTED)
        session.serverUrl = requireServer()
        return activeClient()
    }

    // ---- enrollment link ----

    /** Takes the link from the paste field, or from the clipboard when that field is empty. */
    private fun usePastedLink() {
        var link = enrollmentLink.text.toString().trim()
        if (link.isEmpty()) {
            val clipboard = getSystemService(android.content.ClipboardManager::class.java)
            link = clipboard?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()?.trim().orEmpty()
        }
        if (link.isEmpty()) {
            status.text = if (hasEnrollmentDetails())
                "Enrollment details are already filled in. Tap Request enrollment."
            else "Copy the jarvis://enroll\u2026 link shown under the QR code on the owner device, paste it in the field, then tap Use pasted link."
            return
        }
        enrollmentLink.setText(link)
        applyEnrollmentLink(link)
    }

    /** A phone camera scanning the owner device's enrollment QR opens jarvis://enroll?transaction=..&code=.. */
    private fun handleEnrollmentIntent(intent: Intent?) {
        val data = intent?.data ?: return
        applyEnrollmentLink(data.toString())
    }

    private fun applyEnrollmentLink(link: String) {
        val uri = try { android.net.Uri.parse(link) } catch (_: Exception) { null }
        if (uri == null || uri.scheme != "jarvis" || uri.host != "enroll") {
            status.text = "That is not a jarvis://enroll\u2026 link. Copy the full link shown under the QR code on the owner device."
            return
        }
        val transaction = uri.getQueryParameter("transaction").orEmpty()
        val code = uri.getQueryParameter("code").orEmpty()
        if (!transaction.matches(Regex("enr-[a-fA-F0-9]{32}")) || code.length !in 40..50) {
            status.text = "That enrollment link is not valid."
            return
        }
        transactionId.setText(transaction)
        enrollmentCode.setText(code)
        // A new link is a new request: it has not been sent yet.
        prefs.edit().putBoolean(PENDING_KEY, false).apply()
        val serverParam = ServerAddress.normalize(uri.getQueryParameter("server"))
        if (serverParam != null) {
            server.setText(serverParam)
            status.text = "Enrollment details and server address filled from the QR link. Tap Request enrollment."
        } else {
            status.text = "Enrollment details filled from the QR link. Enter the server address, then tap Request enrollment."
        }
        refreshUi()
    }

    // ---- notifications ----

    private fun requestApprovalAlerts() {
        if (!session.enrolled || !keys.hasIdentity()) {
            status.text = "Enroll this phone with owner approval before enabling notifications."
            return
        }
        if (android.os.Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 41)
            return
        }
        session.notificationsEnabled = true
        ApprovalPollWorker.schedule(this)
        status.text = "Approval notifications enabled. Android checks periodically; delivery is not real-time."
    }

    private fun disableApprovalAlerts() {
        session.notificationsEnabled = false
        ApprovalPollWorker.cancel(this)
        status.text = "Approval notifications disabled. No background approval polling will run."
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != 41) return
        val granted = grantResults.isNotEmpty() &&
            grantResults[0] == android.content.pm.PackageManager.PERMISSION_GRANTED
        if (granted && session.enrolled && keys.hasIdentity()) {
            session.notificationsEnabled = true
            ApprovalPollWorker.schedule(this)
            status.text = "Approval notifications enabled. Android checks periodically; delivery is not real-time."
        } else {
            session.notificationsEnabled = false
            ApprovalPollWorker.cancel(this)
            status.text = "Notification permission was not granted. Background approval polling remains disabled."
        }
    }

    // ---- phone apps ----

    private fun launchableApps() = packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
        .filter { it.activityInfo.packageName != packageName }
        .filterNot { PaymentExclusion.isExcluded(it.loadLabel(packageManager).toString(), it.activityInfo.packageName) }
        .distinctBy { it.activityInfo.packageName }
        .sortedBy { it.loadLabel(packageManager).toString().lowercase() }

    private fun discoverPhoneApps() {
        appList.removeAllViews()
        val apps = launchableApps()
        if (apps.isEmpty()) {
            appList.addView(HudStyle.body(this, "No launchable apps were returned by Android."), HudStyle.matchWidth(this))
            return
        }
        appList.addView(HudStyle.body(this, "Found ${apps.size} launchable apps on this phone.", HudStyle.TEXT_DIM), HudStyle.matchWidth(this))
        for (app in apps) {
            val label = app.loadLabel(packageManager).toString()
            val packageName = app.activityInfo.packageName
            HudStyle.button(this, appList, label) {
                val launch = packageManager.getLaunchIntentForPackage(packageName)
                if (launch == null) {
                    status.text = "Android did not provide a launch intent for $label."
                } else {
                    try {
                        startActivity(launch)
                        status.text = "Opened $label at your request."
                    } catch (_: Exception) {
                        status.text = "Android blocked launching $label."
                    }
                }
            }.contentDescription = "Open $label"
        }
    }

    private fun buildAppInventory(): JSONArray {
        val result = JSONArray()
        for (app in launchableApps().take(300)) {
            result.put(JSONObject()
                .put("label", app.loadLabel(packageManager).toString().take(120))
                .put("packageName", app.activityInfo.packageName.take(240)))
        }
        return result
    }

    // ---- helpers ----

    private fun dp(value: Int) = HudStyle.dp(this, value)

    private fun background(action: () -> String) {
        status.text = "Working securely\u2026"
        Thread {
            val result = try { action() } catch (revoked: SessionRevokedException) {
                client = null
                // Covers calls made outside CompanionSession.guard (wipe is idempotent).
                session.wipe()
                "This phone is no longer authorized (" + (revoked.message ?: "revoked") +
                    "). Its local identity and offline queue were wiped; enroll it again from an owner device."
            } catch (error: Exception) {
                "Not completed: " + (error.message ?: "unexpected error")
            }
            runOnUiThread {
                status.text = result
                refreshUi()
            }
        }.start()
    }

    private companion object {
        const val PENDING_KEY = "enrollment_pending"
        const val NOT_CONNECTED = "This phone is not connected yet. 1) Enter the server. 2) Scan or paste the enrollment link from an owner device. 3) Request enrollment. 4) Approve it on the owner device. 5) Check approval & connect."
    }
}
