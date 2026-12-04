package com.furlpay.edge.push

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * A **cloud-originated** event, independent of the transport that delivered it.
 *
 * The whole point of this abstraction is that the edge node behaves the same
 * whether the event arrived over Firebase Cloud Messaging or over the
 * outbound mTLS WebSocket tunnel. When no Firebase project is configured the
 * FCM path simply never fires and the WebSocket path keeps working.
 */
data class CloudEvent(
    val type: String,
    val payload: JsonObject = JsonObject(emptyMap())
)

/** What the edge node has to do when a cloud event arrives. */
sealed interface CloudEventAction {
    /** Pull the missing deltas over the existing sync tunnel. */
    data object RefreshDeltas : CloudEventAction

    /** Nothing to do - the event was informational. */
    data class Notice(val text: String) : CloudEventAction

    /** The event is not understood and is ignored on purpose. */
    data object Ignore : CloudEventAction
}

/**
 * Maps a [CloudEvent] onto the action the node takes.
 *
 * Deliberately pure: the routing rules are unit tested without Firebase.
 */
object CloudEventRouter {

    const val TYPE_SYNC_NOW = "SYNC_NOW"
    const val TYPE_DELTA_AVAILABLE = "DELTA_AVAILABLE"
    const val TYPE_NODE_REVOKED = "NODE_REVOKED"
    const val TYPE_PING = "PING"

    fun route(event: CloudEvent): CloudEventAction = when (event.type.uppercase()) {
        TYPE_SYNC_NOW, TYPE_DELTA_AVAILABLE, "SYNC", TYPE_PING ->
            CloudEventAction.RefreshDeltas

        TYPE_NODE_REVOKED ->
            CloudEventAction.Notice("The cloud revoked this device")

        else ->
            CloudEventAction.Ignore
    }

    /** Builds a [CloudEvent] from a flat `Map<String, String>` push payload. */
    fun fromDataMap(data: Map<String, String>): CloudEvent {
        val payload = JsonObject(data.mapValues { JsonPrimitive(it.value) })
        return CloudEvent(
            type = data["type"] ?: TYPE_SYNC_NOW,
            payload = payload
        )
    }
}
