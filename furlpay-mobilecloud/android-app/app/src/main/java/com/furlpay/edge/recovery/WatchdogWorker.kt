package com.furlpay.edge.recovery

import android.Manifest
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.furlpay.edge.FurlPayApp
import com.furlpay.edge.MainActivity
import com.furlpay.edge.service.FurlPayEdgeService
import java.util.concurrent.TimeUnit

/**
 * Recovery watchdog. Re-arms the edge node after a reboot, package update, or
 * OEM background kill — but only when the user has explicitly opted in.
 *
 * Crucially it never *defeats* the Android Force Stop contract: if the OS
 * refuses a background foreground-service launch it posts a tap-to-resume
 * notification and asks WorkManager to retry, leaving the final decision to the
 * user.
 */
class WatchdogWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val ctx = applicationContext
        val prefs = FurlPayApp.nodePrefs(ctx)
        if (!prefs.getBoolean(FurlPayApp.KEY_USER_OPTED_IN, false)) {
            return Result.success()
        }

        logDiagnostics(ctx)

        return try {
            val intent = Intent(ctx, FurlPayEdgeService::class.java)
            ContextCompat.startForegroundService(ctx, intent)
            Result.success()
        } catch (ex: Exception) {
            // Android 12–17 restricts background FGS launches without an active
            // exemption. Fall back cleanly with a tap-to-resume prompt rather
            // than trying to bypass the OS policy.
            Log.w(TAG, "OS restricted background FGS start: ${ex.message}")
            postResumePromptNotification(ctx)
            Result.retry()
        }
    }

    private fun postResumePromptNotification(ctx: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val launchIntent = PendingIntent.getActivity(
            ctx, 10, Intent(ctx, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification = NotificationCompat.Builder(ctx, FurlPayEdgeService.CHANNEL_ID)
            .setSmallIcon(com.furlpay.edge.R.drawable.ic_stat_node)
            .setContentTitle("FurlPay Edge Node Paused by OS")
            .setContentText("Tap to resume the background edge compute node.")
            .setAutoCancel(true)
            .setContentIntent(launchIntent)
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(RESUME_NOTIF_ID, notification)
    }

    private fun logDiagnostics(ctx: Context) {
        for (exit in NodeProtectionHelper.recentExitReasons(ctx)) {
            Log.i(TAG, "Previous exit: reason=${exit.reason}, desc=${exit.description}")
        }
        if (NodeProtectionHelper.wasKilledByMemoryLimiter(ctx)) {
            Log.i(TAG, "A recent exit matched the Android 17 MemoryLimiter:AnonSwap path.")
        }
        Log.i(TAG, "Standby bucket=${NodeProtectionHelper.appStandbyBucket(ctx)}")
    }

    companion object {
        private const val TAG = "FurlPayWatchdog"
        private const val PERIODIC_NAME = "furlpay_watchdog_periodic"
        private const val RESUME_NOTIF_ID = 1002

        /** Idempotent (KEEP) 15-minute periodic health sweep. */
        fun schedulePeriodic(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = PeriodicWorkRequestBuilder<WatchdogWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()

            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
        }

        /** Expedited best-effort recovery immediately after boot / update. */
        fun scheduleImmediateRecovery(context: Context) {
            val request = OneTimeWorkRequestBuilder<WatchdogWorker>()
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .build()
            WorkManager.getInstance(context).enqueue(request)
        }
    }
}
