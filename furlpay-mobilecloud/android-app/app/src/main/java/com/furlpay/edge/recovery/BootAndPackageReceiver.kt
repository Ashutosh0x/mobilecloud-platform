package com.furlpay.edge.recovery

import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import com.furlpay.edge.FurlPayApp

/**
 * Re-arms the edge node after BOOT_COMPLETED / MY_PACKAGE_REPLACED.
 *
 * The receiver respects explicit user consent (`user_opted_in`) and never
 * blindly launches a prohibited foreground-service type from boot — it only
 * schedules WorkManager recovery, which the OS arbitrates.
 */
class BootAndPackageReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            return
        }

        val prefs = FurlPayApp.nodePrefs(context)
        if (!prefs.getBoolean(FurlPayApp.KEY_USER_OPTED_IN, false)) return

        // Android 15+ (API 35+): detect a prior user Force Stop so the UI can be
        // honest about why background work was suspended.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            val am = context.getSystemService(ActivityManager::class.java)
            val latest = am?.getHistoricalProcessStartReasons(1)?.firstOrNull()
            if (latest?.wasForceStopped() == true) {
                Log.i(TAG, "Recovered from user Force Stop; re-arming WorkManager.")
                prefs.edit().putBoolean(FurlPayApp.KEY_WAS_FORCE_STOPPED, true).apply()
            }
        }

        WatchdogWorker.scheduleImmediateRecovery(context)
        WatchdogWorker.schedulePeriodic(context)
    }

    companion object {
        private const val TAG = "FurlPayBoot"
    }
}
