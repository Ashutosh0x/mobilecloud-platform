package com.furlpay.edge.ui

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Verifies the *pure* derivation helpers behind the device status screen.
 *
 * These functions carry no Android dependency on purpose: the status screen
 * must stay testable without a device, emulator or Robolectric shadow.
 */
class NodeStatusDerivationTest {

    private val now = 1_700_000_000_000L

    // --- cloud connection ---------------------------------------------------

    @Test
    fun cloudIsDisconnectedWhenTheTunnelIsDown() {
        val status = NodeStatusDerivation.cloudConnectionStatus(
            cloudConnected = false,
            lastHeartbeatMs = now - 1_000L,
            nowMs = now
        )
        assertEquals(CloudConnectionStatus.DISCONNECTED, status)
    }

    @Test
    fun cloudIsConnectedWhileTheHeartbeatIsFresh() {
        val status = NodeStatusDerivation.cloudConnectionStatus(
            cloudConnected = true,
            lastHeartbeatMs = now - 5_000L,
            nowMs = now
        )
        assertEquals(CloudConnectionStatus.CONNECTED, status)
    }

    @Test
    fun cloudIsDegradedWhenTheHeartbeatGoesStale() {
        val status = NodeStatusDerivation.cloudConnectionStatus(
            cloudConnected = true,
            lastHeartbeatMs = now - NodeStatusDerivation.HEARTBEAT_STALE_AFTER_MS - 1L,
            nowMs = now
        )
        assertEquals(CloudConnectionStatus.DEGRADED, status)
    }

    @Test
    fun aFreshHeartbeatAfterAReconnectIsNotStale() {
        // A tunnel that just came up must not be reported as degraded even
        // though the *previous* heartbeat was old.
        val status = NodeStatusDerivation.cloudConnectionStatus(
            cloudConnected = true,
            lastHeartbeatMs = now,
            nowMs = now
        )
        assertEquals(CloudConnectionStatus.CONNECTED, status)
    }

    // --- background operation ----------------------------------------------

    @Test
    fun forceStopAlwaysWinsOverTheRunningFlag() {
        val status = NodeStatusDerivation.backgroundOperationStatus(
            serviceActive = true,
            nodeEnabled = true,
            forceStopped = true,
            batteryDegraded = false
        )
        assertEquals(BackgroundOperationStatus.SUSPENDED_FORCE_STOP, status)
    }

    @Test
    fun batteryProtectionDefersTheBackgroundOperation() {
        val status = NodeStatusDerivation.backgroundOperationStatus(
            serviceActive = false,
            nodeEnabled = true,
            forceStopped = false,
            batteryDegraded = true
        )
        assertEquals(BackgroundOperationStatus.DEFERRED_BATTERY, status)
    }

    @Test
    fun anActiveServiceIsReportedAsRunning() {
        val status = NodeStatusDerivation.backgroundOperationStatus(
            serviceActive = true,
            nodeEnabled = true,
            forceStopped = false,
            batteryDegraded = false
        )
        assertEquals(BackgroundOperationStatus.RUNNING, status)
    }

    @Test
    fun anEnabledButIdleNodeIsPausedRatherThanStopped() {
        val status = NodeStatusDerivation.backgroundOperationStatus(
            serviceActive = false,
            nodeEnabled = true,
            forceStopped = false,
            batteryDegraded = false
        )
        assertEquals(BackgroundOperationStatus.PAUSED, status)
    }

    @Test
    fun aDisabledNodeIsStopped() {
        val status = NodeStatusDerivation.backgroundOperationStatus(
            serviceActive = false,
            nodeEnabled = false,
            forceStopped = false,
            batteryDegraded = false
        )
        assertEquals(BackgroundOperationStatus.STOPPED, status)
    }

    // --- network ------------------------------------------------------------

    @Test
    fun networkIsOfflineWithoutValidatedInternet() {
        assertEquals(
            NetworkStatus.OFFLINE,
            NodeStatusDerivation.networkStatus(isOnline = false, isMetered = false)
        )
    }

    @Test
    fun meteredCellularIsReportedSeparately() {
        assertEquals(
            NetworkStatus.METERED,
            NodeStatusDerivation.networkStatus(isOnline = true, isMetered = true)
        )
    }

    @Test
    fun unmeteredInternetIsSimplyOnline() {
        assertEquals(
            NetworkStatus.ONLINE,
            NodeStatusDerivation.networkStatus(isOnline = true, isMetered = false)
        )
    }

    // --- battery ------------------------------------------------------------

    @Test
    fun batteryPercentIsRenderedWithTheChargingFlag() {
        assertEquals(
            "87% • Charging",
            NodeStatusDerivation.batteryLabel(batteryPercent = 87, isCharging = true)
        )
    }

    @Test
    fun anUnknownBatteryLevelIsNotGuessed() {
        assertEquals(
            "Unknown",
            NodeStatusDerivation.batteryLabel(batteryPercent = -1, isCharging = false)
        )
    }

    @Test
    fun aDischargingBatteryShowsOnlyThePercentage() {
        assertEquals(
            "42%",
            NodeStatusDerivation.batteryLabel(batteryPercent = 42, isCharging = false)
        )
    }

    // --- relative time ------------------------------------------------------

    @Test
    fun aMissingTimestampIsNever() {
        assertEquals("Never", NodeStatusDerivation.relativeTimeLabel(timestampMs = 0L, nowMs = now))
    }

    @Test
    fun recentTimestampsAreRenderedInSeconds() {
        assertEquals("12s ago", NodeStatusDerivation.relativeTimeLabel(now - 12_000L, now))
    }

    @Test
    fun minuteOldTimestampsAreRenderedInMinutes() {
        assertEquals("5m ago", NodeStatusDerivation.relativeTimeLabel(now - 5 * 60_000L, now))
    }

    @Test
    fun hourOldTimestampsAreRenderedInHours() {
        assertEquals("2h ago", NodeStatusDerivation.relativeTimeLabel(now - 2 * 3_600_000L, now))
    }

    @Test
    fun aFutureTimestampIsClampedToJustNow() {
        // Clock skew between the device and the cloud must not render "-4s ago".
        assertEquals("Just now", NodeStatusDerivation.relativeTimeLabel(now + 4_000L, now))
    }

    // --- jobs / registration ------------------------------------------------

    @Test
    fun noActiveJobsIsRenderedAsNone() {
        assertEquals("None", NodeStatusDerivation.activeJobsLabel(activeJobs = 0))
    }

    @Test
    fun activeJobsAreCounted() {
        assertEquals("3 in flight", NodeStatusDerivation.activeJobsLabel(activeJobs = 3))
    }

    @Test
    fun registrationStateCarriesTheNodeId() {
        assertEquals(
            "Registered • android-edge-1a2b3c4d",
            NodeStatusDerivation.deviceRegistrationLabel(
                registered = true,
                nodeId = "android-edge-1a2b3c4d"
            )
        )
    }

    @Test
    fun anUnregisteredNodeStillShowsItsId() {
        assertEquals(
            "Not registered • android-edge-1a2b3c4d",
            NodeStatusDerivation.deviceRegistrationLabel(
                registered = false,
                nodeId = "android-edge-1a2b3c4d"
            )
        )
    }
}
