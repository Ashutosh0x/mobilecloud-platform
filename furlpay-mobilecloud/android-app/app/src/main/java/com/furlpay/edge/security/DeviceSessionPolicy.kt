package com.furlpay.edge.security

/**
 * Lifecycle of the device's cloud session.
 *
 * The state machine is deliberately *pure* - it carries no Android dependency
 * so the rules (when to refresh, when to re-register, what a 403 means) can be
 * unit tested without a device or a reachable control plane.
 */
enum class DeviceSessionState {
    /** No registration has ever succeeded. */
    UNREGISTERED,

    /** A registration request is in flight. */
    REGISTERING,

    /** Registered and the access token is still valid. */
    ACTIVE,

    /** The access token expired - a refresh is due. */
    EXPIRED,

    /** The cloud revoked this device - the node must stop. */
    REVOKED,

    /** The device was removed from the fleet. */
    REMOVED
}

/** What the session layer has to do next. */
enum class SessionAction {
    /** Nothing to do - the session is healthy. */
    NONE,

    /** (Re)register the device with the control plane. */
    REGISTER,

    /** Refresh the access token. */
    REFRESH,

    /** Drop the local session material without touching the cloud. */
    LOGOUT,

    /** The cloud revoked the device - stop the node and tell the owner. */
    REVOKED
}

/** Immutable snapshot of the device session. */
data class DeviceSession(
    val nodeId: String,
    val state: DeviceSessionState,
    val expiresAtMs: Long = 0L,
    val lastRefreshMs: Long = 0L
)

object DeviceSessionPolicy {

    /**
     * The token is refreshed a little early so a request never races the
     * expiry - the control plane would answer 401 for an otherwise valid
     * token.
     */
    const val REFRESH_SKEW_MS: Long = 30_000L

    fun needsRefresh(session: DeviceSession, nowMs: Long): Boolean =
        session.expiresAtMs > 0L && session.expiresAtMs - REFRESH_SKEW_MS <= nowMs

    /** The single decision point of the session layer. */
    fun nextAction(session: DeviceSession, nowMs: Long): SessionAction = when (session.state) {
        DeviceSessionState.UNREGISTERED -> SessionAction.REGISTER
        DeviceSessionState.REGISTERING -> SessionAction.NONE
        DeviceSessionState.REVOKED -> SessionAction.REVOKED
        DeviceSessionState.REMOVED -> SessionAction.REGISTER
        DeviceSessionState.EXPIRED -> SessionAction.REFRESH
        DeviceSessionState.ACTIVE ->
            if (needsRefresh(session, nowMs)) SessionAction.REFRESH else SessionAction.NONE
    }

    /**
     * Maps a control-plane HTTP status onto the next action.
     *
     * `403` is only treated as a revocation when the body says so - a plain
     * authorisation error must not destroy a healthy session.
     */
    fun fromHttpStatus(statusCode: Int, body: String? = null): SessionAction = when {
        statusCode == 401 -> SessionAction.REFRESH
        statusCode == 403 ->
            if (body?.contains("revoked", ignoreCase = true) == true) {
                SessionAction.REVOKED
            } else {
                SessionAction.LOGOUT
            }
        statusCode == 404 -> SessionAction.REGISTER
        statusCode == 410 -> SessionAction.REVOKED
        else -> SessionAction.NONE
    }
}
