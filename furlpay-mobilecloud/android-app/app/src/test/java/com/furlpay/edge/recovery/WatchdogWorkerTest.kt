package com.furlpay.edge.recovery

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkManager
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import com.furlpay.edge.FurlPayApp
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/**
 * Verifies watchdog scheduling is unique/idempotent and that the worker is a
 * no-op when the user has not opted in (never resurrects work without consent).
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class WatchdogWorkerTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setMinimumLoggingLevel(android.util.Log.DEBUG).build()
        )
        FurlPayApp.nodePrefs(context).edit()
            .clear()
            .putBoolean(FurlPayApp.KEY_USER_OPTED_IN, false)
            .apply()
    }

    @Test
    fun returnsSuccessWhenUserHasNotOptedIn() = runTest {
        val worker = TestListenableWorkerBuilder<WatchdogWorker>(context).build()
        assertEquals(ListenableWorker.Result.success(), worker.doWork())
    }

    @Test
    fun periodicWorkIsScheduledExactlyOnce() {
        WatchdogWorker.schedulePeriodic(context)
        WatchdogWorker.schedulePeriodic(context)

        val infos = WorkManager.getInstance(context)
            .getWorkInfosForUniqueWork(PERIODIC_NAME)
            .get()

        assertEquals(1, infos.size)
    }

    private companion object {
        const val PERIODIC_NAME = "furlpay_watchdog_periodic"
    }
}
