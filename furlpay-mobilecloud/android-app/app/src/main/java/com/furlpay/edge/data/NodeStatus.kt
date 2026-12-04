package com.furlpay.edge.data

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

/**
 * Durable snapshot of the edge node's *own* health.
 *
 * The Device Status screen must survive process death (the OS kills the edge
 * process routinely), therefore every fact the screen shows is mirrored into
 * Room instead of being kept in a volatile in-memory object.
 */
@Entity(tableName = "node_status")
data class NodeStatusEntity(
    @PrimaryKey val id: Int = 1,
    /** True once the Control Plane has accepted this device registration. */
    val deviceRegistered: Boolean = false,
    /** True while the outbound mTLS WebSocket tunnel is established. */
    val cloudConnected: Boolean = false,
    /** Wall-clock time of the last *successful* heartbeat POST. */
    val lastHeartbeatMs: Long = 0L,
    /** Wall-clock time of the last successful (re)connect to the cloud. */
    val lastReconnectMs: Long = 0L,
    /** Battery percentage in 0..100, or -1 when it cannot be determined. */
    val batteryPercent: Int = -1,
    val isBatteryCharging: Boolean = false,
    /** True when the active network is a metered (cellular) transport. */
    val isNetworkMetered: Boolean = false,
    /** Number of sync jobs currently in flight (queued + uploading). */
    val activeJobs: Int = 0,
    val updatedAtMs: Long = 0L
)

/**
 * A single entry of the rolling *service recovery* log shown on the Device
 * Status screen ("node restarted", "tunnel reconnected", "force stop
 * detected", …). The list is pruned by age so it can never grow without
 * bound inside the on-device database.
 */
@Entity(tableName = "node_recovery_events")
data class NodeRecoveryEventEntity(
    @PrimaryKey val id: String,
    val occurredAtMs: Long,
    /** Machine readable kind, e.g. `SERVICE_STARTED` or `TUNNEL_RECONNECTED`. */
    val kind: String,
    /** Human readable detail rendered under the kind. */
    val detail: String
)

@Dao
interface NodeStatusDao {

    @Query("SELECT * FROM node_status WHERE id = 1")
    fun observeStatus(): Flow<NodeStatusEntity?>

    @Query("SELECT * FROM node_status WHERE id = 1")
    suspend fun getStatus(): NodeStatusEntity?

    @Upsert
    suspend fun saveStatus(status: NodeStatusEntity)

    /** Rolling window - the newest events first. */
    @Query("SELECT * FROM node_recovery_events ORDER BY occurredAtMs DESC LIMIT 25")
    fun observeRecoveryEvents(): Flow<List<NodeRecoveryEventEntity>>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertRecoveryEvent(event: NodeRecoveryEventEntity)

    /** Drops events that fell out of the retention window. */
    @Query("DELETE FROM node_recovery_events WHERE occurredAtMs < :cutoffMs")
    suspend fun pruneRecoveryEvents(cutoffMs: Long)
}
