package com.furlpay.edge

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.SharedPreferences
import com.furlpay.edge.push.FirebaseBootstrap
import com.furlpay.edge.recovery.RecoveryCoordinator
import com.furlpay.edge.recovery.WatchdogWorker
import com.furlpay.edge.service.FurlPayEdgeService
import com.furlpay.edge.ui.LiveSyncNotifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * Process-wide setup for the FurlPay MobileCloud secondary edge node.
 *
 * Responsibilities:
 *  - Declare the two notification channels (steady-state node status + live sync progress).
 *  - Re-arm the recovery watchdog on cold start when the user has already opted in.
 *  - Restore the hardware device identity after a process death.
 *  - Initialise Firebase Cloud Messaging **conditionally** - only when a real
 *    Firebase project is configured. Without one the node keeps using its
 *    outbound WebSocket channel and nothing is initialised at all.
 *
 * WorkManager is used with its default on-demand initializer; no custom
 * [Configuration] is required, so the default provider is left in place.
 */
class FurlPayApp : Application() {

    /** Application scoped background work - outlives a single Activity. */
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()

        // Cloud push is optional. Without real Firebase options this is a
        // no-op and the outbound WebSocket channel stays the only transport.
        FirebaseBootstrap.initialize(this)

        val prefs = nodePrefs(this)
        if (prefs.getBoolean(KEY_USER_OPTED_IN, false)) {
            // Unique-kept work: a no-op when the periodic watchdog is already scheduled.
            WatchdogWorker.schedulePeriodic(this)
            // Restore the hardware device identity in the background so a lost
            // Keystore key pair is re-enrolled before the first sync attempt.
            appScope.launch { RecoveryCoordinator.restoreDeviceIdentity(this@FurlPayApp) }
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

        /**
         * The owner's *current* wish for the node to run.
         *
         * `KEY_USER_OPTED_IN` records the one-off consent, `KEY_NODE_ENABLED`
         * records the live intent that the Start / Pause / Stop controls flip.
         * A user Force Stop is never defeated by this flag - the OS keeps the
         * app frozen either way.
         */
        const val KEY_NODE_ENABLED = "node_enabled"

        /** Short-lived scoped lease credential issued by the Control Plane (AND-08). */
        const val KEY_LEASE_TOKEN = "lease_token"

        /** PEM PKCS#10 CSR staged for Control-Plane CA enrollment (no longer discarded). */
        const val KEY_PENDING_CSR = "pending_csr"

        fun nodePrefs(context: Context): SharedPreferences =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        /**
         * True when the node is allowed to run.
         *
         * Installations that predate the Start / Pause / Stop controls have no
         * `KEY_NODE_ENABLED` entry yet - for them the previous behaviour is
         * preserved by falling back to the one-off consent flag. Once the flag
         * exists it is authoritative, which is what makes an explicit *Stop*
         * stick until the owner presses *Start* again.
         */
        fun isNodeEnabled(context: Context): Boolean {
            val prefs = nodePrefs(context)
            return if (prefs.contains(KEY_NODE_ENABLED)) {
                prefs.getBoolean(KEY_NODE_ENABLED, true)
            } else {
                prefs.getBoolean(KEY_USER_OPTED_IN, false)
            }
        }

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
