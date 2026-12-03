package com.furlpay.edge.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.room.withTransaction
import com.furlpay.edge.sync.SyncEvent
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.UUID

/**
 * Single source of truth for the edge node's offline-first state.
 *
 * All reads are exposed as Room [Flow]s so the Compose UI recomposes the moment
 * the outbox, activity cache or sync cursor changes. Writes funnel through here
 * so the outbox transition rules stay in one place.
 */
class EdgeRepository(
    private val database: FurlPayDatabase,
    private val json: Json
) {
    private val dao: SyncDao = database.syncDao()

    fun observeOutbox(): Flow<List<OutboxMutationEntity>> = dao.observeOutbox()

    fun observePendingCount(): Flow<Int> = dao.observePendingCount()

    fun observeActivity(): Flow<List<CachedActivityEntity>> = dao.observeActivity()

    fun observeCheckpoint(): Flow<SyncCheckpointEntity?> = dao.observeCheckpoint()

    suspend fun pendingMutations(): List<OutboxMutationEntity> = dao.getPendingMutations()

    /**
     * Persists the sync cursor / peer-health snapshot.
     */
    suspend fun saveCheckpoint(checkpoint: SyncCheckpointEntity) = dao.saveCheckpoint(checkpoint)

    /**
     * Queues a financial payment *intent*. The intent is only ever marked
     * [SyncState.CLOUD_CONFIRMED] after the Cloud Ledger acknowledges it; the
     * device never claims settlement on its own.
     */
    suspend fun enqueuePaymentIntent(
        amountCents: Long,
        recipient: String,
        baseSeq: Long,
        originNode: String
    ): OutboxMutationEntity {
        val payload = buildJsonObject {
            put("amount_cents", JsonPrimitive(amountCents))
            put("recipient", JsonPrimitive(recipient))
            put("currency", JsonPrimitive("USD"))
            put("origin_node", JsonPrimitive(originNode))
        }
        return enqueue(KIND_PAYMENT_INTENT, payload, baseSeq)
    }

    /**
     * Adds a mutation to the durable outbox. The primary key is a freshly
     * generated idempotency key and the insert uses `OnConflictStrategy.IGNORE`,
     * which makes the operation exactly-once even under a retry storm.
     */
    suspend fun enqueue(
        kind: String,
        payload: JsonElement,
        baseSeq: Long
    ): OutboxMutationEntity {
        val entity = OutboxMutationEntity(
            idempotencyKey = UUID.randomUUID().toString(),
            kind = kind,
            payloadJson = json.encodeToString(JsonElement.serializer(), payload),
            baseSeq = baseSeq,
            syncState = SyncState.LOCAL_QUEUED
        )
        dao.enqueueMutation(entity)
        return entity
    }

    suspend fun markMutationState(key: String, state: SyncState, error: String?) =
        dao.updateMutationState(key, state, error)

    /**
     * Applies an inbound delta batch to the local cache. Any event that carries a
     * financial amount is projected into [CachedActivityEntity]; the sync cursor
     * itself is advanced separately by the caller via [saveCheckpoint].
     */
    suspend fun applyInboundEvents(events: List<SyncEvent>) {
        if (events.isEmpty()) return
        val activities = events.mapNotNull { it.toCachedActivity() }
        database.withTransaction {
            if (activities.isNotEmpty()) dao.upsertActivities(activities)
        }
    }

    private fun SyncEvent.toCachedActivity(): CachedActivityEntity? {
        val obj = (payload as? kotlinx.serialization.json.JsonObject) ?: return null
        val amount = obj["amount_cents"]?.jsonPrimitive?.longOrNull ?: return null
        val recipient = obj["recipient"]?.jsonPrimitive?.contentOrNullSafe() ?: "FurlPay"
        val currency = obj["currency"]?.jsonPrimitive?.contentOrNullSafe() ?: "USD"
        val status = if (authoritative) "Settled" else "Pending Cloud Auth"
        val entityId = obj["entity_id"]?.jsonPrimitive?.contentOrNullSafe() ?: eventId
        return CachedActivityEntity(
            id = entityId.ifBlank { "evt-$seq" },
            title = if (kind == KIND_PAYMENT_INTENT) "Payment to $recipient" else kind,
            amountCents = amount,
            currency = currency,
            statusLabel = status,
            serverSeq = seq,
            isAuthoritative = authoritative,
            updatedAtMs = if (createdAt > 0) createdAt else System.currentTimeMillis()
        )
    }

    private fun JsonPrimitive.contentOrNullSafe(): String? = if (isString) content else content

    companion object {
        const val KIND_PAYMENT_INTENT = "PAYMENT_INTENT"
        const val KIND_DRAFT_NOTE = "DRAFT_NOTE"
        const val KIND_PREF_UPDATE = "PREF_UPDATE"
    }
}

/**
 * Observe-and-react wrapper around [ConnectivityManager.NetworkCallback].
 *
 * Exposes a cold [Flow] that emits the current "internet validated" state and
 * then every subsequent change, so the edge service can re-establish its
 * outbound tunnel the instant the radio reconnects (Wi-Fi <-> cellular handoff,
 * tunnel exit, etc.).
 */
class NetworkMonitor(context: Context) {

    private val connectivityManager =
        context.applicationContext.getSystemService(ConnectivityManager::class.java)

    val isOnline: Flow<Boolean> = callbackFlow {
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                trySend(true)
            }

            override fun onCapabilitiesChanged(
                network: Network,
                networkCapabilities: NetworkCapabilities
            ) {
                trySend(networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED))
            }

            override fun onLost(network: Network) {
                trySend(false)
            }
        }

        val manager = connectivityManager
        if (manager == null) {
            trySend(false)
        } else {
            manager.registerDefaultNetworkCallback(callback)
            trySend(currentlyValidated(manager))
        }

        awaitClose {
            runCatching { connectivityManager?.unregisterNetworkCallback(callback) }
        }
    }.distinctUntilChanged()

    private fun currentlyValidated(manager: ConnectivityManager): Boolean {
        val active = manager.activeNetwork ?: return false
        val caps = manager.getNetworkCapabilities(active) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }
}
