package com.furlpay.edge

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.SharedPreferences
import com.furlpay.edge.recovery.WatchdogWorker
import com.furlpay.edge.service.FurlPayEdgeService
import com.furlpay.edge.ui.LiveSyncNotifier
import java.util.UUID

/**
 * Process-wide setup for the FurlPay MobileCloud secondary edge node.
 *
 * Responsibilities:
 *  - Declare the two notification channels (steady-state node status + live sync progress).
 *  - Re-arm the recovery watchdog on cold start when the user has already opted in.
 *
 * WorkManager is used with its default on-demand initializer; no custom
 * [Configuration] is required, so the default provider is left in place.
 */
class FurlPayApp : Application() {

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()

        val prefs = nodePrefs(this)
        if (prefs.getBoolean(KEY_USER_OPTED_IN, false)) {
            // Unique-kept work: a no-op when the periodic watchdog is already scheduled.
            WatchdogWorker.schedulePeriodic(this)
        }
    }

    private fun createNotificationChannels() {
        val nm = getSystemService(NotificationManager::class.java) ?: return

        val edgeChannel = NotificationChannel(
            FurlPayEdgeService.CHANNEL_ID,
            getString(R.string.edge_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(R.string.edge_channel_desc)
            setShowBadge(false)
        }

        val syncChannel = NotificationChannel(
            LiveSyncNotifier.SYNC_CHANNEL_ID,
            getString(R.string.sync_channel_name),
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = getString(R.string.sync_channel_desc)
        }

        nm.createNotificationChannels(listOf(edgeChannel, syncChannel))
    }

    companion object {
        const val PREFS_NAME = "furlpay_node"
        const val KEY_USER_OPTED_IN = "user_opted_in"
        const val KEY_NODE_ID = "node_id"
        const val KEY_LAST_ACK_SEQ = "last_ack_seq"
        const val KEY_WAS_FORCE_STOPPED = "was_force_stopped"
        const val KEY_EDGE_ACTIVE = "edge_service_active"

        fun nodePrefs(context: Context): SharedPreferences =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        /**
         * Stable, device-persisted node id (e.g. `android-edge-1a2b3c4d`).
         * Generated once and reused across cold starts so the Control Plane
         * registry and Durable Object see a single logical node.
         */
        fun nodeId(context: Context): String {
            val prefs = nodePrefs(context)
            prefs.getString(KEY_NODE_ID, null)?.let { return it }
            val generated = "android-edge-" + UUID.randomUUID().toString().replace("-", "").take(8)
            prefs.edit().putString(KEY_NODE_ID, generated).apply()
            return generated
        }
    }
}
