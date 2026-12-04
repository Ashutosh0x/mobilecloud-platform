package com.furlpay.edge.recovery

import android.Manifest
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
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
 * user. The same is true for an explicit **Stop** - the watchdog simply does
 * nothing while the owner has the node disabled.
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
        // The owner pressed *Stop*: the node stays off until *Start* is
        // pressed again. This is never overridden - not even by the OS.
        if (!FurlPayApp.isNodeEnabled(ctx)) {
            Log.i(TAG, "Node disabled by the owner - watchdog stays idle.")
            return Result.success()
        }

        logDiagnostics(ctx)

        return try {
            val intent = Intent(ctx, FurlPayEdgeService::class.java)
            ContextCompat.startForegroundService(ctx, intent)
            // Node resumed: clear the prompt latch so a future OS-initiated pause
            // can surface the tap-to-resume prompt again.
            prefs.edit().putBoolean(KEY_RESUME_PROMPT_POSTED, false).apply()
            Result.success()
        } catch (ex: Exception) {
            // Android 12–17 restricts background FGS launches without an active
            // exemption. Fall back cleanly with a tap-to-resume prompt rather
            // than trying to bypass the OS policy.
            Log.w(TAG, "OS restricted background FGS start (attempt=$runAttemptCount): ${ex.message}")
            postResumePromptNotificationThrottled(ctx, prefs)
            // AND-05: bound the retry loop. On devices that persistently block
            // background FGS starts, an unbounded `retry()` would re-attempt (and
            // re-notify) forever. Give up after a few attempts and let the user
            // tap the prompt to resume; the periodic sweep will pick the node back
            // up once the OS policy allows it again.
            if (runAttemptCount >= MAX_RECOVERY_ATTEMPTS) Result.failure() else Result.retry()
        }
    }

    /**
     * AND-05: post the resume prompt at most once per device state change. The
     * latch is cleared as soon as the service starts, so a genuinely new pause
     * still notifies — but a retry storm does not spam the shade.
     */
    private fun postResumePromptNotificationThrottled(ctx: Context, prefs: SharedPreferences) {
        if (prefs.getBoolean(KEY_RESUME_PROMPT_POSTED, false)) return
        postResumePromptNotification(ctx)
        prefs.edit().putBoolean(KEY_RESUME_PROMPT_POSTED, true).apply()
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
        private const val RECOVERY_NAME = "furlpay_watchdog_recovery"
        private const val RESUME_NOTIF_ID = 1002

        /** AND-05: stop retrying (and notifying) after this many failed attempts. */
        private const val MAX_RECOVERY_ATTEMPTS = 3

        /** Latch so the tap-to-resume prompt is posted at most once per pause. */
        private const val KEY_RESUME_PROMPT_POSTED = "watchdog_resume_prompt_posted"

        /**
         * Idempotent (KEEP) 15-minute periodic health sweep.
         *
         * Battery aware: the sweep is not scheduled while the device reports a
         * low battery, because the edge service itself refuses to serve below
         * 15 % unless the device is charging. Waking the app up in that state
         * would only burn energy without doing useful work.
         */
        fun schedulePeriodic(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .setRequiresBatteryNotLow(true)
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
            WorkManager.getInstance(context).enqueueUniqueWork(
                RECOVERY_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }

        /**
         * Cancels every scheduled recovery job.
         *
         * Called by the owner-visible **Stop** control: after this the node
         * stays down until the owner presses **Start** again.
         */
        fun cancelScheduledWork(context: Context) {
            val wm = WorkManager.getInstance(context)
            wm.cancelUniqueWork(PERIODIC_NAME)
            wm.cancelUniqueWork(RECOVERY_NAME)
            Log.i(TAG, "Scheduled recovery work cancelled by the owner.")
        }
    }
}
