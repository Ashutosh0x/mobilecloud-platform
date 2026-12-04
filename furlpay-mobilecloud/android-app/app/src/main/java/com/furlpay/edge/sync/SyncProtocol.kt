package com.furlpay.edge.sync

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject

/**
 * Wire protocol shared with the Cloudflare Durable Object Sync Coordinator
 * (`FurlPaySyncCoordinatorDO`) over the outbound mTLS WebSocket.
 *
 * Envelope contract (exact):
 *  Client -> DO : SYNC_HELLO, MUTATION_PUSH
 *  DO -> Client : SYNC_DELTAS, SYNC_CAUGHT_UP, MUTATION_ACK, SYNC_EVENT_LIVE, ERROR
 *
 * All frames are JSON objects discriminated by their `"type"` tag. Field names
 * on the wire are snake_case; Kotlin properties keep idiomatic camelCase and are
 * mapped with [SerialName].
 */
const val TYPE_SYNC_HELLO = "SYNC_HELLO"
const val TYPE_MUTATION_PUSH = "MUTATION_PUSH"
const val TYPE_SYNC_DELTAS = "SYNC_DELTAS"
const val TYPE_SYNC_CAUGHT_UP = "SYNC_CAUGHT_UP"
const val TYPE_MUTATION_ACK = "MUTATION_ACK"
const val TYPE_SYNC_EVENT_LIVE = "SYNC_EVENT_LIVE"
const val TYPE_ERROR = "ERROR"

const val ROLE_SECONDARY = "secondary"
const val PLATFORM_ANDROID = "android"

/**
 * A single entry in the Durable Object's monotonic delta log
 * (`seq INTEGER PRIMARY KEY AUTOINCREMENT`).
 */
@Serializable
data class SyncEvent(
    val seq: Long = 0L,
    @SerialName("event_id") val eventId: String = "",
    val kind: String = "",
    val payload: JsonElement = JsonNull,
    @SerialName("origin_node") val originNode: String = "",
    val authoritative: Boolean = false,
    @SerialName("created_at") val createdAt: Long = 0L
)

/** Client -> DO: join the delta stream and declare the highest applied seq. */
@Serializable
data class SyncHello(
    val type: String = TYPE_SYNC_HELLO,
    @SerialName("node_id") val nodeId: String,
    val role: String = ROLE_SECONDARY,
    @SerialName("last_seq") val lastSeq: Long
)

/** Client -> DO: idempotent mutation upload. */
@Serializable
data class MutationPush(
    val type: String = TYPE_MUTATION_PUSH,
    @SerialName("idempotency_key") val idempotencyKey: String,
    val kind: String,
    val payload: JsonElement = JsonNull,
    @SerialName("origin_node") val originNode: String,
    @SerialName("base_seq") val baseSeq: Long
)

/** DO -> Client: replay of missed events after a SYNC_HELLO. */
@Serializable
data class SyncDeltas(
    val type: String = TYPE_SYNC_DELTAS,
    val events: List<SyncEvent> = emptyList(),
    @SerialName("head_seq") val headSeq: Long = 0L
)

/** DO -> Client: the client has consumed up to the current head. */
@Serializable
data class SyncCaughtUp(
    val type: String = TYPE_SYNC_CAUGHT_UP,
    @SerialName("head_seq") val headSeq: Long = 0L
)

/** DO -> Client: acknowledgement (and dedup result) for a pushed mutation. */
@Serializable
data class MutationAck(
    val type: String = TYPE_MUTATION_ACK,
    @SerialName("idempotency_key") val idempotencyKey: String,
    val seq: Long = 0L,
    val authoritative: Boolean = false
)

/** DO -> Client: a newly appended event broadcast to live peers. */
@Serializable
data class SyncEventLive(
    val type: String = TYPE_SYNC_EVENT_LIVE,
    val event: SyncEvent
)

/**
 * DO -> Client: protocol, authorization or per-mutation rejection.
 *
 * `idempotency_key` is optional: when present the node transitions exactly that
 * outbox row to `CONFLICT_NEEDS_USER` instead of leaving it stuck in `SYNCING`
 * (AND-07).
 */
@Serializable
data class SyncError(
    val type: String = TYPE_ERROR,
    val code: String = "",
    val message: String = "",
    @SerialName("idempotency_key") val idempotencyKey: String? = null
)

/**
 * Control-plane heartbeat body, POSTed to
 * `https://control.furlpay.example/v1/nodes/heartbeat`.
 * Optional fields are omitted on the wire (`explicitNulls = false`).
 */
@Serializable
data class HeartbeatPayload(
    @SerialName("node_id") val nodeId: String,
    val platform: String = PLATFORM_ANDROID,
    val role: String = ROLE_SECONDARY,
    val healthy: Boolean,
    @SerialName("cf_tunnel_up") val cfTunnelUp: Boolean,
    @SerialName("battery_pct") val batteryPct: Int? = null,
    @SerialName("thermal_state") val thermalState: String? = null,
    @SerialName("tunnel_rtt_ms") val tunnelRttMs: Long? = null,
    val timestamp: Long
)

/**
 * Control-plane response to a heartbeat: the short-lived scoped lease the node
 * presents on the sync socket and on subsequent heartbeats (AND-08).
 */
@Serializable
data class LeaseResponse(
    @SerialName("lease_token") val leaseToken: String = "",
    @SerialName("expires_at") val expiresAt: Long = 0L
)

/** Typed inbound frame produced by [SyncFrames.parseInbound]. */
sealed interface InboundFrame {
    data class Deltas(val frame: SyncDeltas) : InboundFrame
    data class CaughtUp(val frame: SyncCaughtUp) : InboundFrame
    data class Ack(val frame: MutationAck) : InboundFrame
    data class Live(val frame: SyncEventLive) : InboundFrame
    data class Failure(val frame: SyncError) : InboundFrame
    data object Unknown : InboundFrame
}

/**
 * Encode/decode helper for the sync envelope. A single strict [Json] instance is
 * reused across the app (also passed into `EdgeRepository`).
 */
object SyncFrames {

    /**
     * Hard cap on an inbound frame. A misbehaving or compromised peer must not
     * force the node to materialise an arbitrarily large JSON tree on a
     * battery/thermal-constrained device (AND-10).
     */
    const val MAX_INBOUND_FRAME_CHARS = 262_144

    /**
     * Strict wire decoder: unquoted/malformed JSON is rejected rather than
     * silently coerced (`isLenient = false`). Unknown keys are still tolerated so
     * the protocol can evolve additively.
     */
    val json: Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
        isLenient = false
    }

    fun encodeHello(frame: SyncHello): String =
        json.encodeToString(SyncHello.serializer(), frame)

    fun encodeMutationPush(frame: MutationPush): String =
        json.encodeToString(MutationPush.serializer(), frame)

    fun encodeHeartbeat(frame: HeartbeatPayload): String =
        json.encodeToString(HeartbeatPayload.serializer(), frame)

    /** Decodes a heartbeat lease response; `null` when it is not a lease body. */
    fun decodeLease(text: String): LeaseResponse? =
        runCatching {
            json.decodeFromJsonElement(LeaseResponse.serializer(), json.parseToJsonElement(text))
        }.getOrNull()

    /**
     * Decodes a DO -> Client frame by peeking at its `"type"` discriminator.
     * Never throws: oversized or malformed frames resolve to [InboundFrame.Unknown].
     */
    fun parseInbound(text: String): InboundFrame {
        if (text.length > MAX_INBOUND_FRAME_CHARS) return InboundFrame.Unknown
        val root = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
            ?: return InboundFrame.Unknown
        val type = (root["type"] as? JsonPrimitive)?.content ?: return InboundFrame.Unknown
        return runCatching {
            when (type) {
                TYPE_SYNC_DELTAS ->
                    InboundFrame.Deltas(json.decodeFromJsonElement(SyncDeltas.serializer(), root))
                TYPE_SYNC_CAUGHT_UP ->
                    InboundFrame.CaughtUp(json.decodeFromJsonElement(SyncCaughtUp.serializer(), root))
                TYPE_MUTATION_ACK ->
                    InboundFrame.Ack(json.decodeFromJsonElement(MutationAck.serializer(), root))
                TYPE_SYNC_EVENT_LIVE ->
                    InboundFrame.Live(json.decodeFromJsonElement(SyncEventLive.serializer(), root))
                TYPE_ERROR ->
                    InboundFrame.Failure(json.decodeFromJsonElement(SyncError.serializer(), root))
                else -> InboundFrame.Unknown
            }
        }.getOrDefault(InboundFrame.Unknown)
    }
}
