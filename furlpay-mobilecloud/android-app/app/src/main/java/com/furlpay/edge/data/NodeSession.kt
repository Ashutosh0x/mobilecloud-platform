package com.furlpay.edge.data

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

/**
 * Durable state of the device's cloud session.
 *
 * The *token itself* never lives here - it is kept encrypted by
 * `SecureTokenStore`. This row only carries the non-secret metadata that the
 * UI and the recovery logic need after a process death.
 */
@Entity(tableName = "node_session")
data class NodeSessionEntity(
    @PrimaryKey val id: Int = 1,
    val nodeId: String = "",
    /** Name of a `DeviceSessionState` constant. */
    val state: String = "UNREGISTERED",
    val expiresAtMs: Long = 0L,
    val lastRefreshMs: Long = 0L,
    val registeredAtMs: Long = 0L
)

@Dao
interface NodeSessionDao {

    @Query("SELECT * FROM node_session WHERE id = 1")
    fun observeSession(): Flow<NodeSessionEntity?>

    @Query("SELECT * FROM node_session WHERE id = 1")
    suspend fun getSession(): NodeSessionEntity?

    @Upsert
    suspend fun saveSession(session: NodeSessionEntity)

    /** Secure logout / device removal - the row is wiped completely. */
    @Query("DELETE FROM node_session")
    suspend fun clearSession()
}
