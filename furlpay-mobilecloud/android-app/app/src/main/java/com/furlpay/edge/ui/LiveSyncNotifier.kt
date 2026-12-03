package com.furlpay.edge.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.furlpay.edge.R

/**
 * Android 16+ progress-centric **Live Update** notification used while the
 * device reconciles a large batch of missed deltas (or queued outbox items) on
 * reconnect. Uses [NotificationCompat.ProgressStyle] with coloured `Segment`s
 * (pull deltas | push outbox) and a milestone `Point`, plus
 * `POST_PROMOTED_NOTIFICATIONS` in the manifest so the pill can be promoted to
 * the status bar / lock screen.
 */
object LiveSyncNotifier {

    const val SYNC_CHANNEL_ID = "furlpay_live_sync"
    const val SYNC_NOTIF_ID = 2001

    fun showCatchUpProgress(context: Context, completedPct: Int, stageLabel: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        val segments = listOf(
            NotificationCompat.ProgressStyle.Segment(50).setColor(COLOR_PULL_DELTAS),
            NotificationCompat.ProgressStyle.Segment(50).setColor(COLOR_PUSH_OUTBOX)
        )
        val milestone = listOf(
            NotificationCompat.ProgressStyle.Point(50).setColor(COLOR_MILESTONE)
        )

        val progressStyle = NotificationCompat.ProgressStyle()
            .setProgressSegments(segments)
            .setProgressPoints(milestone)
            .setProgress(completedPct.coerceIn(0, 100))

        val notification = NotificationCompat.Builder(context, SYNC_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_node)
            .setContentTitle("FurlPay Multi-Device Sync")
            .setContentText(stageLabel)
            .setStyle(progressStyle)
            .setOngoing(completedPct < 100)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()

        NotificationManagerCompat.from(context).notify(SYNC_NOTIF_ID, notification)
    }

    fun cancel(context: Context) {
        NotificationManagerCompat.from(context).cancel(SYNC_NOTIF_ID)
    }

    private const val COLOR_PULL_DELTAS = 0xFF006D3B.toInt()
    private const val COLOR_PUSH_OUTBOX = 0xFF0B57D0.toInt()
    private const val COLOR_MILESTONE = 0xFF6750A4.toInt()
}
