package com.furlpay.edge.ui

import android.app.Application
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.furlpay.edge.FurlPayApp
import com.furlpay.edge.data.EdgeRepository
import com.furlpay.edge.data.EdgeStatusRepository
import com.furlpay.edge.data.FurlPayDatabase
import com.furlpay.edge.data.NetworkMonitor
import com.furlpay.edge.data.SyncCheckpointEntity
import com.furlpay.edge.security.DeviceSessionManager
import com.furlpay.edge.sync.SyncFrames
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.Executors

/**
 * Verifies the Room SSOT + prefs â†’ [MobileCloudUiState] mapping.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class FurlPayViewModelTest {

    private lateinit var app: Application
    private lateinit var db: FurlPayDatabase
    private lateinit var repository: EdgeRepository
    private lateinit var statusRepository: EdgeStatusRepository
    private lateinit var sessionManager: DeviceSessionManager

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        FurlPayApp.nodePrefs(app).edit().clear().apply()
        val executor = Executors.newSingleThreadExecutor()
        db = Room.inMemoryDatabaseBuilder(app, FurlPayDatabase::class.java)
            .setQueryExecutor(executor)
            .setTransactionExecutor(executor)
            .allowMainThreadQueries()
            .build()
        repository = EdgeRepository(db, SyncFrames.json)
        statusRepository = EdgeStatusRepository(db)
        // The mTLS client is built lazily, so constructing the manager never
        // touches the hardware Keystore inside a unit test.
        sessionManager = DeviceSessionManager(
            context = app,
            sessionDao = db.nodeSessionDao(),
            statusRepository = statusRepository
        )
    }

    @After
    fun tearDown() {
        db.close()
        Dispatchers.resetMain()
    }

    @Test
    fun mapsRepositorySnapshotIntoUiState() = runTest {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val viewModel = FurlPayViewModel(app, repository, NetworkMonitor(app), statusRepository, sessionManager)

        repository.enqueuePaymentIntent(
            amountCents = 2_500,
            recipient = "alice",
            baseSeq = 0,
            originNode = "android-edge-01"
        )
        repository.saveCheckpoint(
            SyncCheckpointEntity(id = 1, lastAckSeq = 99L, pcNodeOnline = true)
        )

        val state = viewModel.uiState.first { it.pendingSyncCount == 1 && it.lastAckSeq == 99L }

        assertEquals(1, state.pendingSyncCount)
        assertEquals(1, state.outbox.size)
        assertEquals(99L, state.lastAckSeq)
        assertTrue(state.isPcNodeOnline)
    }

    @Test
    fun reflectsEdgeActiveFlagFromPrefs() = runTest {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val viewModel = FurlPayViewModel(app, repository, NetworkMonitor(app), statusRepository, sessionManager)

        FurlPayApp.nodePrefs(app).edit()
            .putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, true)
            .apply()
        viewModel.refreshLocalFlags()

        val state = viewModel.uiState.first { it.isEdgeServiceActive }
        assertTrue(state.isEdgeServiceActive)
    }
}
