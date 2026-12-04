package com.furlpay.edge.net

import com.furlpay.edge.BuildConfig
import java.net.URI

/**
 * Centralised, build-configurable endpoint and certificate-pinning configuration
 * for the secondary edge node.
 *
 * Production builds inject real values through Gradle build-config fields
 * (`EDGE_SYNC_WSS_URL`, `EDGE_HEARTBEAT_URL`, `EDGE_CERT_PINS`); a build with no
 * overrides falls back to the documented placeholders so the protocol code still
 * compiles and links. This removes the previously hard-coded, scattered
 * `.example` URLs from the service body.
 */
object EdgeEndpoints {

    const val DEFAULT_SYNC_WSS_URL = "wss://edge.furlpay.example/api/v1/sync"
    const val DEFAULT_HEARTBEAT_URL = "https://control.furlpay.example/v1/nodes/heartbeat"

    // Placeholder pins replaced by build-time configuration before release:
    //   primary = SHA-256 of the Control-Plane / Durable-Object SPKI
    //   backup  = SHA-256 of the planned rotation SPKI
    private val DEFAULT_CERT_PINS = listOf(
        "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "sha256/AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="
    )

    val syncWssUrl: String = BuildConfig.EDGE_SYNC_WSS_URL.ifBlank { DEFAULT_SYNC_WSS_URL }

    val heartbeatUrl: String = BuildConfig.EDGE_HEARTBEAT_URL.ifBlank { DEFAULT_HEARTBEAT_URL }

    /**
     * SPKI certificate pins (`sha256/<base64>`), sourced from BuildConfig.
     *
     * Two entries are expected for every deploy: the **primary** leaf/CA SPKI pin
     * and a **backup** pin for the planned key rotation (kept offline until the
     * rollover). When no build-time pins are supplied the documented placeholders
     * below keep pinning structurally active (fail-closed) rather than silently
     * disabled; replace them before shipping a production release.
     */
    val certificatePins: List<String> = BuildConfig.EDGE_CERT_PINS
        .split(',')
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .ifEmpty { DEFAULT_CERT_PINS }

    /** Distinct hosts covered by [certificatePins], derived from the endpoint URLs. */
    val pinnedHosts: List<String> = listOf(syncWssUrl, heartbeatUrl)
        .mapNotNull { url -> runCatching { URI(url).host }.getOrNull() }
        .filter { it.isNotBlank() }
        .distinct()
}
