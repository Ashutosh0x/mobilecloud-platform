package com.furlpay.edge.data

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.Executors

/**
 * Verifies the Room outbox SSOT contract: exactly-once dedup on the
 * idempotency primary key, and correct sync-state transitions.
 */
@RunWith(RobolectricTestRunner::class)
class SyncDaoTest {

    private lateinit var db: FurlPayDatabase
    private lateinit var dao: SyncDao

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val executor = Executors.newSingleThreadExecutor()
        db = Room.inMemoryDatabaseBuilder(context, FurlPayDatabase::class.java)
            .setQueryExecutor(executor)
            .setTransactionExecutor(executor)
            .allowMainThreadQueries()
            .build()
        dao = db.syncDao()
    }

    @After
    fun tearDown() {
        db.close()
    }

    private fun mutation(key: String) = OutboxMutationEntity(
        idempotencyKey = key,
        kind = "PAYMENT_INTENT",
        payloadJson = """{"amount_cents":1000}""",
        baseSeq = 0,
        syncState = SyncState.LOCAL_QUEUED
    )

    @Test
    fun enqueueDeduplicatesOnIdempotencyKey() = runTest {
        dao.enqueueMutation(mutation("key-1"))
        dao.enqueueMutation(mutation("key-1")) // OnConflictStrategy.IGNORE → no duplicate
        val pending = dao.getPendingMutations()
        assertEquals(1, pending.size)
        assertEquals("key-1", pending.first().idempotencyKey)
    }

    @Test
    fun pendingCountExcludesCloudConfirmed() = runTest {
        dao.enqueueMutation(mutation("key-1"))
        dao.enqueueMutation(mutation("key-2"))

        dao.updateMutationState("key-2", SyncState.CLOUD_CONFIRMED, null)

        assertEquals(1, dao.observePendingCount().first())
    }

    @Test
    fun nonFailureTransitionDoesNotInflateRetryCount() = runTest {
        dao.enqueueMutation(mutation("key-1"))
        // LOCAL_QUEUED -> SYNCING happens on every flush tick and must not be
        // counted as a retry (AND-14).
        dao.updateMutationState("key-1", SyncState.SYNCING, null)

        val item = dao.observeOutbox().first().first { it.idempotencyKey == "key-1" }
        assertEquals(SyncState.SYNCING, item.syncState)
        assertEquals(0, item.retryCount)
    }

    @Test
    fun failureTransitionIncrementsRetryAndRecordsError() = runTest {
        dao.enqueueMutation(mutation("key-1"))
        dao.recordMutationFailure("key-1", SyncState.CONFLICT_NEEDS_USER, "Insufficient funds")

        val item = dao.observeOutbox().first().first { it.idempotencyKey == "key-1" }
        assertEquals(SyncState.CONFLICT_NEEDS_USER, item.syncState)
        assertEquals("Insufficient funds", item.lastError)
        assertEquals(1, item.retryCount)
    }

    @Test
    fun confirmMutationRejectsUnsolicitedAck() = runTest {
        // An ACK for a key we never queued (or already settled) must not settle
        // anything (AND-03).
        assertEquals(0, dao.confirmMutation("never-queued"))

        dao.enqueueMutation(mutation("key-1"))
        assertEquals(1, dao.confirmMutation("key-1"))
        // Duplicate ACK for the now-CLOUD_CONFIRMED row is a no-op.
        assertEquals(0, dao.confirmMutation("key-1"))
    }

    @Test
    fun checkpointRoundTrips() = runTest {
        dao.saveCheckpoint(
            SyncCheckpointEntity(id = 1, lastAckSeq = 205L, pcNodeOnline = true, lastSyncTimeMs = 123L)
        )
        val checkpoint = dao.observeCheckpoint().first()
        assertEquals(205L, checkpoint?.lastAckSeq)
        assertTrue(checkpoint?.pcNodeOnline == true)
    }
}
