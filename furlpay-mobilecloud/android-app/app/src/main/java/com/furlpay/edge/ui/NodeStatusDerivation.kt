package com.furlpay.edge.ui

/**
 * Pure derivation helpers behind the **Device Status** screen.
 *
 * Everything in this file is deliberately free of Android dependencies: the
 * status screen must be verifiable with a plain JVM unit test, without an
 * emulator, a Robolectric shadow or a running foreground service. The ViewModel
 * feeds the raw facts in, the functions here turn them into the exact strings
 * and states the UI renders.
 */

/** How the edge node currently talks to the Cloud Control Plane. */
enum class CloudConnectionStatus(val label: String) {
    DISCONNECTED("Disconnected"),
    CONNECTING("Connecting"),
    CONNECTED("Connected"),
    DEGRADED("Connected • heartbeat stale")
}

/** What the OS is currently allowed to do with the node in the background. */
enum class BackgroundOperationStatus(val label: String) {
    STOPPED("Stopped"),
    RUNNING("Running"),
    PAUSED("Paused"),
    SUSPENDED_FORCE_STOP("Suspended • app was force stopped"),
    DEFERRED_BATTERY("Deferred • battery protection")
}

/** Radio state of the device, as reported by ConnectivityManager. */
enum class NetworkStatus(val label: String) {
    OFFLINE("Offline"),
    ONLINE("Online"),
    METERED("Online • metered")
}

/**
 * One row of the rolling service recovery log. The age is pre-rendered by the
 * ViewModel so the Compose layer stays a pure renderer.
 */
data class RecoveryEventRow(
    val id: String,
    val kind: String,
    val detail: String,
    val ageLabel: String
)

object NodeStatusDerivation {

    /**
     * A heartbeat older than this means the tunnel is *up* but the cloud has
     * stopped hearing from us - reported as DEGRADED rather than CONNECTED so
     * the owner is not told a false story.
     */
    const val HEARTBEAT_STALE_AFTER_MS: Long = 60_000L

    fun cloudConnectionStatus(
        cloudConnected: Boolean,
        lastHeartbeatMs: Long,
        nowMs: Long
    ): CloudConnectionStatus = when {
        !cloudConnected -> CloudConnectionStatus.DISCONNECTED
        lastHeartbeatMs <= 0L -> CloudConnectionStatus.CONNECTED
        nowMs - lastHeartbeatMs > HEARTBEAT_STALE_AFTER_MS -> CloudConnectionStatus.DEGRADED
        else -> CloudConnectionStatus.CONNECTED
    }

    /**
     * The force-stop flag always wins: after a user Force Stop the OS keeps
     * the app frozen until the user launches it again, so nothing else may be
     * reported as "running" in the background.
     */
    fun backgroundOperationStatus(
        serviceActive: Boolean,
        nodeEnabled: Boolean,
        forceStopped: Boolean,
        batteryDegraded: Boolean
    ): BackgroundOperationStatus = when {
        forceStopped -> BackgroundOperationStatus.SUSPENDED_FORCE_STOP
        batteryDegraded -> BackgroundOperationStatus.DEFERRED_BATTERY
        serviceActive -> BackgroundOperationStatus.RUNNING
        nodeEnabled -> BackgroundOperationStatus.PAUSED
        else -> BackgroundOperationStatus.STOPPED
    }

    fun networkStatus(isOnline: Boolean, isMetered: Boolean): NetworkStatus = when {
        !isOnline -> NetworkStatus.OFFLINE
        isMetered -> NetworkStatus.METERED
        else -> NetworkStatus.ONLINE
    }

    fun batteryLabel(batteryPercent: Int, isCharging: Boolean): String = when {
        batteryPercent !in 0..100 -> "Unknown"
        isCharging -> "$batteryPercent% • Charging"
        else -> "$batteryPercent%"
    }

    /** Renders a wall-clock timestamp as an age ("12s ago", "5m ago", …). */
    fun relativeTimeLabel(timestampMs: Long, nowMs: Long): String {
        if (timestampMs <= 0L) return "Never"
        val delta = nowMs - timestampMs
        return when {
            delta < 0L -> "Just now"
            delta < 60_000L -> "${delta / 1_000L}s ago"
            delta < 3_600_000L -> "${delta / 60_000L}m ago"
            delta < 86_400_000L -> "${delta / 3_600_000L}h ago"
            else -> "${delta / 86_400_000L}d ago"
        }
    }

    fun activeJobsLabel(activeJobs: Int): String =
        if (activeJobs <= 0) "None" else "$activeJobs in flight"

    fun deviceRegistrationLabel(registered: Boolean, nodeId: String): String =
        if (registered) "Registered • $nodeId" else "Not registered • $nodeId"
}
