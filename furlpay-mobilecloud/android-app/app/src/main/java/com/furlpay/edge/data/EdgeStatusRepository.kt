package com.furlpay.edge.data

import kotlinx.coroutines.flow.Flow
import java.util.UUID

/**
 * Write-side of the device status SSOT.
 *
 * The foreground service is the only component that observes the real
 * connection / battery / thermal state, so it is also the only component that
 * *writes* the status snapshot. The UI then simply reads it back - which means
 * the status shown to the owner is exactly the state the node last observed,
 * even after the OS killed and restarted the process.
 */
class EdgeStatusRepository(private val database: FurlPayDatabase) {

    private val dao: NodeStatusDao = database.nodeStatusDao()

    fun observeStatus(): Flow<NodeStatusEntity?> = dao.observeStatus()

    fun observeRecoveryEvents(): Flow<List<NodeRecoveryEventEntity>> = dao.observeRecoveryEvents()

    suspend fun saveStatus(status: NodeStatusEntity) = dao.saveStatus(status)

    /**
     * Read-modify-write helper so callers never have to know the shape of the
     * single-row snapshot.
     */
    suspend fun updateStatus(transform: (NodeStatusEntity) -> NodeStatusEntity) {
        val current = dao.getStatus() ?: NodeStatusEntity()
        dao.saveStatus(transform(current).copy(updatedAtMs = System.currentTimeMillis()))
    }

    /**
     * Appends an entry to the rolling recovery log and prunes what fell out of
     * the retention window.
     */
    suspend fun recordRecoveryEvent(kind: String, detail: String) {
        val now = System.currentTimeMillis()
        dao.insertRecoveryEvent(
            NodeRecoveryEventEntity(
                id = UUID.randomUUID().toString(),
                occurredAtMs = now,
                kind = kind,
                detail = detail
            )
        )
        dao.pruneRecoveryEvents(now - EVENT_RETENTION_MS)
    }

    companion object {
        /** Recovery events older than seven days are dropped. */
        const val EVENT_RETENTION_MS: Long = 7L * 24L * 60L * 60L * 1_000L
    }
}
