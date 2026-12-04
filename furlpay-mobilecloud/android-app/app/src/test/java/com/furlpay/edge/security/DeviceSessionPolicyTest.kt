package com.furlpay.edge.security

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Verifies the pure session state machine: when the node has to register,
 * refresh, log out or stop serving.
 */
class DeviceSessionPolicyTest {

    private val now = 1_700_000_000_000L

    @Test
    fun anUnregisteredDeviceHasToRegister() {
        val session = DeviceSession("android-edge-1", DeviceSessionState.UNREGISTERED)
        assertEquals(
            SessionAction.REGISTER,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    @Test
    fun aRemovedDeviceHasToRegisterAgain() {
        val session = DeviceSession("android-edge-1", DeviceSessionState.REMOVED)
        assertEquals(
            SessionAction.REGISTER,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    @Test
    fun aRevokedDeviceIsNeverRefreshed() {
        val session = DeviceSession(
            "android-edge-1",
            DeviceSessionState.REVOKED,
            expiresAtMs = now + 3_600_000L
        )
        assertEquals(
            SessionAction.REVOKED,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    @Test
    fun anActiveSessionIsLeftAlone() {
        val session = DeviceSession(
            "android-edge-1",
            DeviceSessionState.ACTIVE,
            expiresAtMs = now + 3_600_000L
        )
        assertEquals(
            SessionAction.NONE,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    @Test
    fun anExpiredSessionHasToRefresh() {
        val session = DeviceSession(
            "android-edge-1",
            DeviceSessionState.EXPIRED,
            expiresAtMs = now - 1_000L
        )
        assertEquals(
            SessionAction.REFRESH,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    @Test
    fun aSessionIsRefreshedBeforeItActuallyExpires() {
        // The token is renewed a little early so a request never races the
        // expiry and comes back as HTTP 401.
        val session = DeviceSession(
            "android-edge-1",
            DeviceSessionState.ACTIVE,
            expiresAtMs = now + DeviceSessionPolicy.REFRESH_SKEW_MS - 1L
        )
        assertEquals(
            SessionAction.REFRESH,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    @Test
    fun aRegistrationInFlightIsNotRestarted() {
        val session = DeviceSession("android-edge-1", DeviceSessionState.REGISTERING)
        assertEquals(
            SessionAction.NONE,
            DeviceSessionPolicy.nextAction(session, now)
        )
    }

    // --- HTTP mapping ------------------------------------------------------

    @Test
    fun unauthorizedTriggersARefresh() {
        assertEquals(
            SessionAction.REFRESH,
            DeviceSessionPolicy.fromHttpStatus(401, null)
        )
    }

    @Test
    fun aRevokedBodyTriggersARevocation() {
        assertEquals(
            SessionAction.REVOKED,
            DeviceSessionPolicy.fromHttpStatus(403, "{\"error\":\"device_revoked\"}")
        )
    }

    @Test
    fun aPlainForbiddenOnlyEndsTheSession() {
        // A missing scope must not be mistaken for a revocation - the node
        // would stop serving for the wrong reason.
        assertEquals(
            SessionAction.LOGOUT,
            DeviceSessionPolicy.fromHttpStatus(403, "{\"error\":\"insufficient_scope\"}")
        )
    }

    @Test
    fun aMissingNodeHasToRegisterAgain() {
        assertEquals(
            SessionAction.REGISTER,
            DeviceSessionPolicy.fromHttpStatus(404, null)
        )
    }

    @Test
    fun aGoneNodeIsRevoked() {
        assertEquals(
            SessionAction.REVOKED,
            DeviceSessionPolicy.fromHttpStatus(410, null)
        )
    }

    @Test
    fun aServerErrorChangesNothing() {
        assertEquals(
            SessionAction.NONE,
            DeviceSessionPolicy.fromHttpStatus(503, "unavailable")
        )
    }
}
