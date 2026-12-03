package com.furlpay.edge.data

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * On-device confirmation that the outbox insert is exactly-once under the
 * real SQLite engine (complements the Robolectric unit test).
 */
@RunWith(AndroidJUnit4::class)
class SyncDaoInstrumentedTest {

    private lateinit var db: FurlPayDatabase
    private lateinit var dao: SyncDao

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, FurlPayDatabase::class.java).build()
        dao = db.syncDao()
    }

    @After
    fun tearDown() {
        db.close()
    }

    @Test
    fun duplicateIdempotencyKeyIsStoredOnce() = runBlocking {
        val entity = OutboxMutationEntity(
            idempotencyKey = "invariant-key",
            kind = "PAYMENT_INTENT",
            payloadJson = """{"amount_cents":500}""",
            baseSeq = 0,
            syncState = SyncState.LOCAL_QUEUED
        )
        dao.enqueueMutation(entity)
        dao.enqueueMutation(entity)

        assertEquals(1, dao.getPendingMutations().size)
    }
}
