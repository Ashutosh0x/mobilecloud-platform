package com.furlpay.edge.data

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

/**
 * Local sync state machine for a queued mutation.
 *
 * Financial mutations must never be reported as settled on-device; only the
 * Cloud Control & Ledger Plane may move an intent to [CLOUD_CONFIRMED].
 */
enum class SyncState {
    LOCAL_QUEUED,       // Created offline on the device
    SYNCING,            // Actively uploading via WorkManager / WSS
    CLOUD_CONFIRMED,    // Authoritatively committed by Cloud / DO SQLite
    CONFLICT_NEEDS_USER // Server rejected or requires user review
}

@Entity(tableName = "outbox_mutations")
data class OutboxMutationEntity(
    @PrimaryKey val idempotencyKey: String,
    val kind: String, // e.g. "PAYMENT_INTENT", "DRAFT_NOTE", "PREF_UPDATE"
    val payloadJson: String,
    val baseSeq: Long,
    val syncState: SyncState,
    val retryCount: Int = 0,
    val lastError: String? = null,
    val createdAtMs: Long = System.currentTimeMillis()
)

@Entity(tableName = "cached_activity")
data class CachedActivityEntity(
    @PrimaryKey val id: String,
    val title: String,
    val amountCents: Long,
    val currency: String,
    val statusLabel: String, // "Pending Cloud Auth" | "Settled" | "Synced Edge Draft"
    val serverSeq: Long,
    val isAuthoritative: Boolean,
    val updatedAtMs: Long
)

@Entity(tableName = "sync_checkpoint")
data class SyncCheckpointEntity(
    @PrimaryKey val id: Int = 1,
    val lastAckSeq: Long = 0L,
    val pcNodeOnline: Boolean = false,
    val lastSyncTimeMs: Long = 0L
)

@Dao
interface SyncDao {
    @Query("SELECT * FROM outbox_mutations ORDER BY createdAtMs DESC")
    fun observeOutbox(): Flow<List<OutboxMutationEntity>>

    @Query("SELECT COUNT(*) FROM outbox_mutations WHERE syncState != 'CLOUD_CONFIRMED'")
    fun observePendingCount(): Flow<Int>

    @Query("SELECT * FROM outbox_mutations WHERE syncState IN ('LOCAL_QUEUED', 'SYNCING') ORDER BY createdAtMs ASC")
    suspend fun getPendingMutations(): List<OutboxMutationEntity>

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun enqueueMutation(item: OutboxMutationEntity)

    @Query("UPDATE outbox_mutations SET syncState = :state, lastError = :err, retryCount = retryCount + 1 WHERE idempotencyKey = :key")
    suspend fun updateMutationState(key: String, state: SyncState, err: String?)

    @Query("SELECT * FROM cached_activity ORDER BY updatedAtMs DESC")
    fun observeActivity(): Flow<List<CachedActivityEntity>>

    @Upsert
    suspend fun upsertActivities(items: List<CachedActivityEntity>)

    @Query("SELECT * FROM sync_checkpoint WHERE id = 1")
    fun observeCheckpoint(): Flow<SyncCheckpointEntity?>

    @Upsert
    suspend fun saveCheckpoint(cp: SyncCheckpointEntity)
}

@Database(
    entities = [OutboxMutationEntity::class, CachedActivityEntity::class, SyncCheckpointEntity::class],
    version = 1,
    exportSchema = false
)
abstract class FurlPayDatabase : RoomDatabase() {
    abstract fun syncDao(): SyncDao

    companion object {
        @Volatile
        private var instance: FurlPayDatabase? = null

        fun get(context: Context): FurlPayDatabase =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    FurlPayDatabase::class.java,
                    "furlpay_edge.db"
                ).fallbackToDestructiveMigration().build().also { instance = it }
            }
    }
}
