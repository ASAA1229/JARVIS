package com.jarvis.companion

import java.net.URI

/**
 * Validation for the JARVIS server address (pure Kotlin, no Android types, so it is unit tested on the JVM).
 *
 * Only an HTTPS origin is accepted: `https://<host>` or `https://<host>:<port>`, where the host is an IPv4
 * address or a DNS name (for example the core's public `https://jarvis.1-2-3-4.sslip.io` or its LAN listener
 * `https://192.168.1.20:3443`). Plain HTTP, credentials, paths, queries and fragments are refused, so a
 * scanned enrollment link can only point the phone at an HTTPS origin and nothing else.
 */
object ServerAddress {
    private val IPV4 = Regex("""(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}""")
    private val DNS_LABEL = Regex("""[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?""")

    /** The canonical `https://host[:port]` form, or null when the value is not an acceptable server address. */
    fun normalize(raw: String?): String? {
        val value = raw?.trim()?.trimEnd('/') ?: return null
        if (value.isEmpty() || !value.startsWith("https://", ignoreCase = true)) return null
        val uri = try { URI(value) } catch (_: Exception) { return null }
        if (!"https".equals(uri.scheme, ignoreCase = true)) return null
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
        if (!uri.rawPath.isNullOrEmpty()) return null
        val host = uri.host?.lowercase() ?: return null
        if (!isValidHost(host)) return null
        val port = uri.port
        if (port != -1 && port !in 1..65535) return null
        // URI accepts "https://host:" with an empty port; refuse anything that does not round-trip exactly.
        val canonical = "https://" + host + if (port == -1) "" else ":$port"
        return if (canonical.equals(value, ignoreCase = true)) canonical else null
    }

    fun isValid(raw: String?): Boolean = normalize(raw) != null

    /** Host (and port) for display, or null when the address is not valid. */
    fun displayHost(raw: String?): String? = normalize(raw)?.removePrefix("https://")

    /**
     * Initial value for the server field: the saved address when it is a real one (a bare "https://" left by
     * older versions is ignored), else the build-time default, else empty so the hint shows.
     */
    fun initialValue(saved: String?, buildDefault: String?): String =
        normalize(saved) ?: normalize(buildDefault) ?: ""

    private fun isValidHost(host: String): Boolean {
        if (host.length > 253) return false
        if (host.all { it.isDigit() || it == '.' }) return IPV4.matches(host)
        val labels = host.split('.')
        // The last label of a DNS name is never all digits (that would be a malformed IPv4 address).
        if (labels.last().all { it.isDigit() }) return false
        return labels.all { DNS_LABEL.matches(it) }
    }
}

/** Where the phone is in the guided connection flow; decides which step's action is the primary one. */
enum class ConnectStep { SERVER, LINK, REQUEST, APPROVAL, CONNECTED }

object ConnectFlow {
    fun current(serverValid: Boolean, hasEnrollmentDetails: Boolean, requestPending: Boolean, enrolled: Boolean): ConnectStep = when {
        enrolled -> ConnectStep.CONNECTED
        !serverValid -> ConnectStep.SERVER
        requestPending && hasEnrollmentDetails -> ConnectStep.APPROVAL
        !hasEnrollmentDetails -> ConnectStep.LINK
        else -> ConnectStep.REQUEST
    }
}
