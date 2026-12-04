package com.furlpay.edge.data

import android.app.Application
import androidx.room.Room
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Verifies the v1 -> v2 migration of the edge database.
 *
 * The migration is hand written SQL, so it has to produce *exactly* the schema
 * Room expects - a mismatch would only blow up at runtime, on a real device,
 * long after the build reported success. This test therefore
 *  1. creates a genuine v1 database (including a sync cursor row),
 *  2. opens it through Room, which forces the migration to run, and
 *  3. asserts that the durable cursor survived and that the new tables exist.
 */
@RunWith(RobolectricTestRunner::class)
class NodeStatusMigrationTest {

    private lateinit var app: Application
    private lateinit var dbFile: java.io.File

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        dbFile = app.getDatabasePath(MIGRATION_TEST_DB)
        dbFile.parentFile?.mkdirs()
        dbFile.delete()
    }

    @After
    fun tearDown() {
        dbFile.delete()
    }

    @Test
    fun migrationKeepsTheSyncCursorAndAddsTheStatusTables() {
        createVersionOneDatabase()

        val room = Room.databaseBuilder(app, FurlPayDatabase::class.java, dbFile.absolutePath)
            .addMigrations(FurlPayDatabase.MIGRATION_1_2)
            .allowMainThreadQueries()
            .build()

        try {
            val db = room.openHelper.writableDatabase

            // 1) The durable sync cursor of a v1 install must survive.
            db.query("SELECT lastAckSeq FROM sync_checkpoint WHERE id = 1").use { cursor ->
                assertTrue("the v1 sync cursor is gone", cursor.moveToFirst())
                assertEquals(77L, cursor.getLong(0))
            }

            // 2) The new tables must exist exactly as Room expects them.
            val tables = mutableSetOf<String>()
            db.query("SELECT name FROM sqlite_master WHERE type = 'table'").use { cursor ->
                while (cursor.moveToNext()) tables.add(cursor.getString(0))
            }
            assertTrue("node_status is missing", tables.contains("node_status"))
            assertTrue("node_recovery_events is missing", tables.contains("node_recovery_events"))
            assertTrue("node_session is missing", tables.contains("node_session"))

            // 3) The migrated tables must be usable.
            runTest {
                room.nodeStatusDao().saveStatus(
                    NodeStatusEntity(deviceRegistered = true, cloudConnected = true)
                )
                room.nodeSessionDao().saveSession(
                    NodeSessionEntity(nodeId = "android-edge-test", state = "ACTIVE")
                )
                assertEquals(
                    true,
                    room.nodeStatusDao().getStatus()?.deviceRegistered
                )
                assertEquals(
                    "android-edge-test",
                    room.nodeSessionDao().getSession()?.nodeId
                )
            }
        } finally {
            room.close()
        }
    }

    /**
     * Builds a genuine v1 database with the exact schema Room produced for
     * version 1.
     */
    private fun createVersionOneDatabase() {
        val helper = FrameworkSQLiteOpenHelperFactory().create(
            SupportSQLiteOpenHelper.Configuration.builder(app)
                .name(dbFile.absolutePath)
                .callback(object : SupportSQLiteOpenHelper.Callback(1) {
                    override fun onCreate(db: SupportSQLiteDatabase) {
                        db.execSQL(
                            "CREATE TABLE IF NOT EXISTS `outbox_mutations` (" +
                                "`idempotencyKey` TEXT NOT NULL, `kind` TEXT NOT NULL, " +
                                "`payloadJson` TEXT NOT NULL, `baseSeq` INTEGER NOT NULL, " +
                                "`syncState` TEXT NOT NULL, `retryCount` INTEGER NOT NULL, " +
                                "`lastError` TEXT, `createdAtMs` INTEGER NOT NULL, " +
                                "PRIMARY KEY(`idempotencyKey`))"
                        )
                        db.execSQL(
                            "CREATE TABLE IF NOT EXISTS `cached_activity` (" +
                                "`id` TEXT NOT NULL, `title` TEXT NOT NULL, " +
                                "`amountCents` INTEGER NOT NULL, `currency` TEXT NOT NULL, " +
                                "`statusLabel` TEXT NOT NULL, `serverSeq` INTEGER NOT NULL, " +
                                "`isAuthoritative` INTEGER NOT NULL, `updatedAtMs` INTEGER NOT NULL, " +
                                "PRIMARY KEY(`id`))"
                        )
                        db.execSQL(
                            "CREATE TABLE IF NOT EXISTS `sync_checkpoint` (" +
                                "`id` INTEGER NOT NULL, `lastAckSeq` INTEGER NOT NULL, " +
                                "`pcNodeOnline` INTEGER NOT NULL, `lastSyncTimeMs` INTEGER NOT NULL, " +
                                "PRIMARY KEY(`id`))"
                        )
                        db.execSQL(
                            "INSERT INTO sync_checkpoint " +
                                "(id, lastAckSeq, pcNodeOnline, lastSyncTimeMs) VALUES (1, 77, 1, 1000)"
                        )
                    }

                    override fun onUpgrade(
                        db: SupportSQLiteDatabase,
                        oldVersion: Int,
                        newVersion: Int
                    ) = Unit
                })
                .build()
        )
        helper.writableDatabase.use { /* forces the creation */ }
        helper.close()
    }

    companion object {
        private const val MIGRATION_TEST_DB = "furlpay_edge_migration_test.db"
    }
}
