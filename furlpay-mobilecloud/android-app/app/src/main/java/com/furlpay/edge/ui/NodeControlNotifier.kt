package com.furlpay.edge.ui

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.furlpay.edge.R
import com.furlpay.edge.service.FurlPayEdgeService

/**
 * Notification shown while the edge node is **not** running.
 *
 * The persistent foreground notification only exists while the node serves, so
 * the *Start* control would otherwise be unreachable while the node is down.
 * This small, auto-cancelling notification keeps a one-tap **Start** action
 * available at all times - the owner is never locked out of their own node.
 */
object NodeControlNotifier {

    const val CONTROL_NOTIF_ID = 1003

    fun postStopped(context: Context, message: String) {
        if (!canPostNotifications(context)) return

        val startIntent = PendingIntent.getForegroundService(
            context,
            20,
            Intent(context, FurlPayEdgeService::class.java)
                .setAction(FurlPayEdgeService.ACTION_START_NODE),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val notification: Notification = NotificationCompat.Builder(
            context,
            FurlPayEdgeService.CHANNEL_ID
        )
            .setSmallIcon(R.drawable.ic_stat_node)
            .setContentTitle("FurlPay Edge Node Stopped")
            .setContentText(message)
            .setAutoCancel(true)
            .setContentIntent(startIntent)
            .addAction(android.R.drawable.ic_media_play, "Start node", startIntent)
            .build()

        runCatching { NotificationManagerCompat.from(context).notify(CONTROL_NOTIF_ID, notification) }
    }

    /** Called as soon as the node comes back up. */
    fun cancel(context: Context) {
        NotificationManagerCompat.from(context).cancel(CONTROL_NOTIF_ID)
    }

    private fun canPostNotifications(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
}
