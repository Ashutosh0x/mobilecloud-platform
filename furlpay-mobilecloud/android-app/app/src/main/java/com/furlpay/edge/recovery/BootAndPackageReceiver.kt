package com.furlpay.edge.recovery

import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import com.furlpay.edge.FurlPayApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Re-arms the edge node after BOOT_COMPLETED / MY_PACKAGE_REPLACED.
 *
 * The receiver respects explicit user consent (`user_opted_in`) and never
 * blindly launches a prohibited foreground-service type from boot - it only
 * schedules WorkManager recovery, which the OS arbitrates.
 *
 * The actual restore work runs on a background dispatcher and the receiver
 * stays alive with `goAsync()` until it finished.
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
        var forceStopped = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            val am = context.getSystemService(ActivityManager::class.java)
            val latest = am?.getHistoricalProcessStartReasons(1)?.firstOrNull()
            if (latest?.wasForceStopped() == true) {
                Log.i(TAG, "Recovered from user Force Stop; re-arming WorkManager.")
                prefs.edit().putBoolean(FurlPayApp.KEY_WAS_FORCE_STOPPED, true).apply()
                forceStopped = true
            }
        }

        val pendingResult = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                if (forceStopped) {
                    // The OS keeps a force-stopped app frozen: no alarms, no
                    // jobs, no service. The node is only re-armed once the
                    // owner launches the app again - this is never circumvented.
                    RecoveryCoordinator.recordForceStop(context)
                }
                RecoveryCoordinator.restoreAfterBootOrUpdate(
                    context = context,
                    trigger = if (action == Intent.ACTION_BOOT_COMPLETED) {
                        "a device reboot"
                    } else {
                        "a package update"
                    }
                )
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        private const val TAG = "FurlPayBoot"
    }
}
