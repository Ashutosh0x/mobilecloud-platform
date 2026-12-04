package com.furlpay.edge.security

import android.content.Context
import android.util.Log
import com.furlpay.edge.BuildConfig
import com.furlpay.edge.data.EdgeStatusRepository
import com.furlpay.edge.data.NodeSessionDao
import com.furlpay.edge.data.NodeSessionEntity
import com.furlpay.edge.sync.SyncFrames
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.security.MessageDigest

/**
 * Owns the device's identity and its cloud session.
 *
 * The mTLS identity itself lives in [MtlsKeyStoreManager] - this class never
 * duplicates it, it only *uses* it to build the PKCS#10 request the control
 * plane signs into a client certificate.
 *
 * Responsibilities:
 *  - **Device registration** - enrol the hardware key, ship the CSR, receive
 *    the session token.
 *  - **Session restoration** - after a process death the durable session row
 *    tells us who we are; the token is only usable again once the owner
 *    unlocked the device (see [SecureTokenStore]).
 *  - **Token refresh** - renew the access token before it expires.
 *  - **Revocation handling** - a revoked device stops the node instead of
 *    hammering the control plane.
 *  - **Device removal** - drop the device from the fleet.
 *  - **Secure logout** - wipe every local secret.
 */
class DeviceSessionManager(
    context: Context,
    private val sessionDao: NodeSessionDao,
    private val statusRepository: EdgeStatusRepository,
    /**
     * The mTLS client is built lazily so constructing the manager never
     * touches the hardware Keystore (which would fail on a device without an
     * enrolled key pair - and in unit tests).
     */
    private val clientProvider: () -> OkHttpClient = {
        MtlsKeyStoreManager.buildMtlsOkHttpClient(context)
    },
    private val tokenStore: SecureTokenStore = SecureTokenStore(context),
    private val controlPlaneUrl: String = BuildConfig.CONTROL_PLANE_URL
) {

    // ---------------------------------------------------------------------
    // Registration
    // ---------------------------------------------------------------------

    /**
     * Enrols the device with the control plane.
     *
     * The hardware key pair is generated (StrongBox/TEE) by
     * [MtlsKeyStoreManager] and the PKCS#10 request is signed with it, so the
     * control plane can issue the client certificate chain used by the mTLS
     * tunnel afterwards.
     */
    suspend fun registerDevice(nodeId: String): Result<DeviceSession> {
        saveSessionState(nodeId, DeviceSessionState.REGISTERING)

        return runCatching {
            // Ensures the hardware-backed key pair + self signed certificate.
            MtlsKeyStoreManager.ensureDeviceKeyPair(nodeId)
            val csr = MtlsKeyStoreManager.buildCertificateSigningRequest(nodeId)

            val request = DeviceRegistrationRequest(
                nodeId = nodeId,
                platform = PLATFORM_ANDROID,
                certificateCsr = csr,
                publicKeyFingerprint = fingerprintOf(MtlsKeyStoreManager.ensureDeviceKeyPair(nodeId))
            )
            val response = postJson(
                path = "/v1/nodes/register",
                body = SyncFrames.json.encodeToString(DeviceRegistrationRequest.serializer(), request)
            )
            if (response.code !in 200..299) {
                throw IllegalStateException("Device registration rejected (HTTP ${response.code})")
            }

            val parsed = SyncFrames.json.decodeFromString(
                DeviceRegistrationResponse.serializer(),
                response.body
            )
            if (parsed.accessToken.isBlank()) {
                throw IllegalStateException("Control plane returned no access token")
            }

            tokenStore.store(parsed.accessToken)
            val expiresAt = if (parsed.expiresAtMs > 0L) {
                parsed.expiresAtMs
            } else {
                System.currentTimeMillis() + DEFAULT_SESSION_TTL_MS
            }
            sessionDao.saveSession(
                NodeSessionEntity(
                    nodeId = nodeId,
                    state = DeviceSessionState.ACTIVE.name,
                    expiresAtMs = expiresAt,
                    lastRefreshMs = System.currentTimeMillis(),
                    registeredAtMs = System.currentTimeMillis()
                )
            )
            statusRepository.updateStatus { it.copy(deviceRegistered = true) }
            statusRepository.recordRecoveryEvent(
                kind = "DEVICE_REGISTERED",
                detail = "Device $nodeId was accepted by the control plane"
            )

            DeviceSession(
                nodeId = nodeId,
                state = DeviceSessionState.ACTIVE,
                expiresAtMs = expiresAt,
                lastRefreshMs = System.currentTimeMillis()
            )
        }.onFailure { error ->
            Log.w(TAG, "Device registration failed: ${error.message}")
            saveSessionState(nodeId, DeviceSessionState.UNREGISTERED)
            statusRepository.updateStatus { it.copy(deviceRegistered = false) }
        }
    }

    // ---------------------------------------------------------------------
    // Session restoration / refresh
    // ---------------------------------------------------------------------

    /**
     * Restores the session after a process death.
     *
     * @return the restored session, or `null` when this device was never
     *         registered (or the session was wiped by a logout).
     */
    suspend fun restoreSession(nowMs: Long = System.currentTimeMillis()): DeviceSession? {
        val row = sessionDao.getSession() ?: return null
        val session = DeviceSession(
            nodeId = row.nodeId,
            state = stateOf(row.state),
            expiresAtMs = row.expiresAtMs,
            lastRefreshMs = row.lastRefreshMs
        )
        // The state row survives process death, but the *token* only becomes
        // readable again once the owner unlocked the device. Without it the
        // session is still known, it just cannot be used yet.
        return when (DeviceSessionPolicy.nextAction(session, nowMs)) {
            SessionAction.REGISTER -> session
            SessionAction.REFRESH -> refreshSession(session).getOrDefault(session)
            SessionAction.REVOKED -> session
            else -> session
        }
    }

    /** Renews the access token. */
    suspend fun refreshSession(session: DeviceSession): Result<DeviceSession> {
        val token = tokenStore.read()
            ?: return Result.failure(IllegalStateException("Session token unavailable (device locked?)"))

        return runCatching {
            val response = postJson(
                path = "/v1/nodes/session/refresh",
                body = SyncFrames.json.encodeToString(
                    SessionRefreshRequest.serializer(),
                    SessionRefreshRequest(nodeId = session.nodeId)
                ),
                bearerToken = token
            )
            if (response.code !in 200..299) {
                val action = DeviceSessionPolicy.fromHttpStatus(response.code, response.body)
                throw IllegalStateException("Session refresh rejected (HTTP ${response.code})")
            }
            val parsed = SyncFrames.json.decodeFromString(
                DeviceRegistrationResponse.serializer(),
                response.body
            )
            if (parsed.accessToken.isNotBlank()) tokenStore.store(parsed.accessToken)

            val expiresAt = if (parsed.expiresAtMs > 0L) {
                parsed.expiresAtMs
            } else {
                System.currentTimeMillis() + DEFAULT_SESSION_TTL_MS
            }
            sessionDao.saveSession(
                NodeSessionEntity(
                    nodeId = session.nodeId,
                    state = DeviceSessionState.ACTIVE.name,
                    expiresAtMs = expiresAt,
                    lastRefreshMs = System.currentTimeMillis(),
                    registeredAtMs = sessionDao.getSession()?.registeredAtMs ?: 0L
                )
            )
            statusRepository.updateStatus { it.copy(deviceRegistered = true) }

            DeviceSession(
                nodeId = session.nodeId,
                state = DeviceSessionState.ACTIVE,
                expiresAtMs = expiresAt,
                lastRefreshMs = System.currentTimeMillis()
            )
        }.onFailure { error ->
            Log.w(TAG, "Session refresh failed: ${error.message}")
        }
    }

    /**
     * Handles a rejected request.
     *
     * A revoked device is remembered as revoked so the node stops serving
     * instead of retrying forever.
     */
    suspend fun handleRejection(statusCode: Int, body: String?, nodeId: String) {
        when (DeviceSessionPolicy.fromHttpStatus(statusCode, body)) {
            SessionAction.REVOKED -> {
                saveSessionState(nodeId, DeviceSessionState.REVOKED)
                tokenStore.clear()
                statusRepository.updateStatus { it.copy(deviceRegistered = false) }
                statusRepository.recordRecoveryEvent(
                    kind = "DEVICE_REVOKED",
                    detail = "The control plane revoked this device ($statusCode)"
                )
            }

            SessionAction.LOGOUT -> logout()
            SessionAction.REGISTER -> saveSessionState(nodeId, DeviceSessionState.UNREGISTERED)
            else -> Unit
        }
    }

    // ---------------------------------------------------------------------
    // Removal / logout
    // ---------------------------------------------------------------------

    /**
     * Removes the device from the fleet.
     *
     * The hardware key pair is deliberately *kept*: it is the device's
     * identity, not a secret that the cloud holds. Only the session material
     * is destroyed.
     */
    suspend fun removeDevice(session: DeviceSession): Result<Unit> = runCatching {
        val token = tokenStore.read()
        val request = Request.Builder()
            .url("$controlPlaneUrl/v1/nodes/${session.nodeId}")
            .apply {
                if (!token.isNullOrBlank()) header("Authorization", "Bearer $token")
            }
            .delete()
            .build()
        clientProvider().newCall(request).execute().use { /* best effort */ }
        wipeLocalSession()
        statusRepository.recordRecoveryEvent(
            kind = "DEVICE_REMOVED",
            detail = "Device ${session.nodeId} was removed from the fleet"
        )
    }

    /**
     * Secure logout - every local secret is destroyed. The token ciphertext is
     * removed from the device and the durable session row is wiped.
     */
    suspend fun logout() {
        wipeLocalSession()
        statusRepository.recordRecoveryEvent(
            kind = "SESSION_LOGOUT",
            detail = "The session was closed and all local tokens were destroyed"
        )
    }

    private suspend fun wipeLocalSession() {
        tokenStore.clear()
        sessionDao.clearSession()
        statusRepository.updateStatus { it.copy(deviceRegistered = false) }
    }

    // ---------------------------------------------------------------------
    // Plumbing
    // ---------------------------------------------------------------------

    private suspend fun saveSessionState(nodeId: String, state: DeviceSessionState) {
        val existing = sessionDao.getSession()
        sessionDao.saveSession(
            NodeSessionEntity(
                nodeId = nodeId,
                state = state.name,
                expiresAtMs = existing?.expiresAtMs ?: 0L,
                lastRefreshMs = existing?.lastRefreshMs ?: 0L,
                registeredAtMs = existing?.registeredAtMs ?: 0L
            )
        )
    }

    private fun stateOf(raw: String): DeviceSessionState =
        runCatching { DeviceSessionState.valueOf(raw) }
            .getOrDefault(DeviceSessionState.UNREGISTERED)

    private fun postJson(
        path: String,
        body: String,
        bearerToken: String? = null
    ): HttpResult {
        val request = Request.Builder()
            .url("$controlPlaneUrl$path")
            .apply {
                if (!bearerToken.isNullOrBlank()) header("Authorization", "Bearer $bearerToken")
            }
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        clientProvider().newCall(request).execute().use { response ->
            return HttpResult(response.code, response.body?.string().orEmpty())
        }
    }

    private fun fingerprintOf(certificate: java.security.cert.X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(certificate.publicKey.encoded)
        return digest.joinToString(":") { "%02X".format(it) }
    }

    private data class HttpResult(val code: Int, val body: String)

    companion object {
        private const val TAG = "FurlPaySession"
        private const val PLATFORM_ANDROID = "android"
        private const val DEFAULT_SESSION_TTL_MS = 60L * 60L * 1_000L
        private val JSON_MEDIA_TYPE = "application/json".toMediaType()
    }
}

/** Registration request sent to `POST /v1/nodes/register`. */
@Serializable
data class DeviceRegistrationRequest(
    @SerialName("node_id") val nodeId: String,
    @SerialName("platform") val platform: String,
    /** PKCS#10 certificate signing request, PEM encoded. */
    @SerialName("certificate_csr") val certificateCsr: String,
    @SerialName("public_key_fingerprint") val publicKeyFingerprint: String
)

/** Response of the registration / refresh endpoints. */
@Serializable
data class DeviceRegistrationResponse(
    @SerialName("node_id") val nodeId: String = "",
    @SerialName("access_token") val accessToken: String = "",
    @SerialName("refresh_token") val refreshToken: String = "",
    @SerialName("expires_at_ms") val expiresAtMs: Long = 0L
)

/** Body of `POST /v1/nodes/session/refresh`. */
@Serializable
data class SessionRefreshRequest(
    @SerialName("node_id") val nodeId: String
)

/** Convenience for reading a JSON field as a plain string. */
internal fun JsonObject.stringOrNull(key: String): String? =
    (this[key] as? JsonPrimitive)?.content
