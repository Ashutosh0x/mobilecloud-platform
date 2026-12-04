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
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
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

    /**
     * Non-failure transition (e.g. `LOCAL_QUEUED -> SYNCING`) that must NOT
     * inflate the user-visible retry counter (AND-14).
     */
    @Query("UPDATE outbox_mutations SET syncState = :state, lastError = :err WHERE idempotencyKey = :key")
    suspend fun updateMutationState(key: String, state: SyncState, err: String?)

    /**
     * Failure transition (rejection / conflict) that records the error text and
     * increments the retry counter exactly once.
     */
    @Query(
        "UPDATE outbox_mutations SET syncState = :state, lastError = :err, retryCount = retryCount + 1 " +
            "WHERE idempotencyKey = :key"
    )
    suspend fun recordMutationFailure(key: String, state: SyncState, err: String?)

    /**
     * Confirms a mutation only when it is actually awaiting acknowledgement.
     *
     * Returns the number of rows updated (0 = unsolicited / duplicate ACK, which
     * the caller must reject so a stray frame cannot forge local settlement).
     */
    @Query(
        "UPDATE outbox_mutations SET syncState = 'CLOUD_CONFIRMED', lastError = NULL " +
            "WHERE idempotencyKey = :key AND syncState IN ('LOCAL_QUEUED', 'SYNCING')"
    )
    suspend fun confirmMutation(key: String): Int

    @Query("SELECT * FROM cached_activity ORDER BY updatedAtMs DESC")
    fun observeActivity(): Flow<List<CachedActivityEntity>>

    @Query("SELECT * FROM cached_activity WHERE id IN (:ids)")
    suspend fun getActivitiesByIds(ids: List<String>): List<CachedActivityEntity>

    @Upsert
    suspend fun upsertActivities(items: List<CachedActivityEntity>)

    @Query("SELECT * FROM sync_checkpoint WHERE id = 1")
    fun observeCheckpoint(): Flow<SyncCheckpointEntity?>

    @Upsert
    suspend fun saveCheckpoint(cp: SyncCheckpointEntity)
}

@Database(
    entities = [
        OutboxMutationEntity::class,
        CachedActivityEntity::class,
        SyncCheckpointEntity::class,
        NodeStatusEntity::class,
        NodeRecoveryEventEntity::class,
        NodeSessionEntity::class
    ],
    version = 2,
    exportSchema = true
)
abstract class FurlPayDatabase : RoomDatabase() {
    abstract fun syncDao(): SyncDao

    abstract fun nodeStatusDao(): NodeStatusDao

    abstract fun nodeSessionDao(): NodeSessionDao

    companion object {
        @Volatile
        private var instance: FurlPayDatabase? = null

        /**
         * v1 -> v2 adds the device status snapshot and the rolling service
         * recovery log.
         *
         * The migration is *additive on purpose*: the durable payment outbox
         * and the sync cursor of a v1 install must survive the upgrade, so the
         * destructive fallback is deliberately NOT used for this step. With
         * `exportSchema = true` Room writes the schema JSON under `app/schemas`
         * so migrations stay CI-testable.
         */
        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `node_status` (
                        `id` INTEGER NOT NULL,
                        `deviceRegistered` INTEGER NOT NULL,
                        `cloudConnected` INTEGER NOT NULL,
                        `lastHeartbeatMs` INTEGER NOT NULL,
                        `lastReconnectMs` INTEGER NOT NULL,
                        `batteryPercent` INTEGER NOT NULL,
                        `isBatteryCharging` INTEGER NOT NULL,
                        `isNetworkMetered` INTEGER NOT NULL,
                        `activeJobs` INTEGER NOT NULL,
                        `updatedAtMs` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `node_recovery_events` (
                        `id` TEXT NOT NULL,
                        `occurredAtMs` INTEGER NOT NULL,
                        `kind` TEXT NOT NULL,
                        `detail` TEXT NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS `node_session` (
                        `id` INTEGER NOT NULL,
                        `nodeId` TEXT NOT NULL,
                        `state` TEXT NOT NULL,
                        `expiresAtMs` INTEGER NOT NULL,
                        `lastRefreshMs` INTEGER NOT NULL,
                        `registeredAtMs` INTEGER NOT NULL,
                        PRIMARY KEY(`id`)
                    )
                    """.trimIndent()
                )
            }
        }

        fun get(context: Context): FurlPayDatabase =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    FurlPayDatabase::class.java,
                    "furlpay_edge.db"
                )
                    .addMigrations(MIGRATION_1_2)
                    .build()
                    .also { instance = it }
            }
    }
}
