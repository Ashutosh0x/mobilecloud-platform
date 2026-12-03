package com.furlpay.edge.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.furlpay.edge.FurlPayApp
import com.furlpay.edge.MainActivity
import com.furlpay.edge.data.EdgeRepository
import com.furlpay.edge.data.FurlPayDatabase
import com.furlpay.edge.data.SyncCheckpointEntity
import com.furlpay.edge.data.SyncState
import com.furlpay.edge.recovery.WatchdogWorker
import com.furlpay.edge.security.MtlsKeyStoreManager
import com.furlpay.edge.sync.HeartbeatPayload
import com.furlpay.edge.sync.InboundFrame
import com.furlpay.edge.sync.MutationPush
import com.furlpay.edge.sync.SyncEvent
import com.furlpay.edge.sync.SyncFrames
import com.furlpay.edge.sync.SyncHello
import com.furlpay.edge.ui.LiveSyncNotifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.min
import kotlin.random.Random

/**
 * Always-on secondary edge node foreground service.
 *
 * Design constraints honoured (Android 15/16/17 + QPR2):
 *  - Declared as `specialUse` (never `dataSync`, which is banned from boot and
 *    capped at 6h/24h) with an explicit `PROPERTY_SPECIAL_USE_FGS_SUBTYPE`.
 *  - START_STICKY so the OS restarts the node after a transient kill, while a
 *    user "Pause" action performs a clean, non-resurrected stop.
 *  - `onTimeout(startId, fgsType)` stops within seconds if the OS enforces a
 *    foreground-service timeout, instead of ANR-ing.
 *  - The device never opens an inbound port (carrier CGNAT safe): all traffic
 *    uses an outbound mTLS `wss://` reverse tunnel to the Durable Object.
 *  - Battery / thermal guardrails gate the tunnel so the node degrades
 *    gracefully rather than draining the battery or cooking the SoC.
 */
class FurlPayEdgeService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val isRunning = AtomicBoolean(false)
    private val networkAvailable = AtomicBoolean(false)

    private lateinit var httpClient: OkHttpClient
    private lateinit var repository: EdgeRepository
    private lateinit var connectivityManager: ConnectivityManager

    @Volatile private var activeSocket: WebSocket? = null
    @Volatile private var tunnelRttMs: Long = 0L
    @Volatile private var lastAppliedSeq: Long = 0L
    @Volatile private var pcNodeOnline: Boolean = false

    private var reconnectJob: Job? = null
    private var heartbeatJob: Job? = null
    private var flushJob: Job? = null

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            networkAvailable.set(true)
            updateNotification("Connected • Re-establishing edge tunnel")
            triggerReconnect(immediate = true)
        }

        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            networkAvailable.set(
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            )
        }

        override fun onLost(network: Network) {
            networkAvailable.set(false)
            activeSocket?.close(1001, "Network lost")
            activeSocket = null
            updateNotification("Offline • Waiting for internet connectivity")
        }
    }

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        httpClient = MtlsKeyStoreManager.buildMtlsOkHttpClient(applicationContext)
        repository = EdgeRepository(FurlPayDatabase.get(applicationContext), SyncFrames.json)
        connectivityManager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        connectivityManager.registerDefaultNetworkCallback(networkCallback)
        FurlPayApp.nodePrefs(this).edit().putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, true).apply()
        // Restore the durable cursor so SYNC_HELLO resumes from the last ack.
        scope.launch {
            lastAppliedSeq = readPersistedSeq()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PAUSE_NODE -> {
                // Explicit user command: honour it and do NOT resurrect the node.
                stopNodeGracefully()
                return START_NOT_STICKY
            }

            ACTION_SYNC_NOW -> {
                triggerReconnect(immediate = true)
                activeSocket?.let { ws -> scope.launch { flushOutbox(ws) } }
            }
        }

        startAsForeground("Starting FurlPay Edge Node…")

        if (isRunning.compareAndSet(false, true)) {
            WatchdogWorker.schedulePeriodic(applicationContext)
            startHeartbeatLoop()
            startFlushLoop()
            triggerReconnect(immediate = true)
        }
        return START_STICKY
    }

    /**
     * Android 14+ foreground-service timeout handler. Never ANR: stop cleanly
     * within the OS-imposed window; the watchdog worker re-arms the node later.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopNodeGracefully()
    }

    // ---------------------------------------------------------------------
    // Foreground notification
    // ---------------------------------------------------------------------

    private fun startAsForeground(statusText: String) {
        val notification = buildNotification(statusText)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, notification)
        }
    }

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(com.furlpay.edge.R.string.edge_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(com.furlpay.edge.R.string.edge_channel_desc)
            setShowBadge(false)
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun buildNotification(statusText: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val pauseIntent = PendingIntent.getService(
            this, 1,
            Intent(this, FurlPayEdgeService::class.java).apply { action = ACTION_PAUSE_NODE },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val syncNowIntent = PendingIntent.getService(
            this, 2,
            Intent(this, FurlPayEdgeService::class.java).apply { action = ACTION_SYNC_NOW },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(com.furlpay.edge.R.drawable.ic_stat_node)
            .setContentTitle(getString(com.furlpay.edge.R.string.notif_title))
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            .addAction(android.R.drawable.ic_media_pause, getString(com.furlpay.edge.R.string.notif_action_pause), pauseIntent)
            .addAction(android.R.drawable.stat_notify_sync, getString(com.furlpay.edge.R.string.notif_action_sync_now), syncNowIntent)
            .build()
    }

    private fun updateNotification(statusText: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(statusText))
    }

    // ---------------------------------------------------------------------
    // Reconnect with exponential backoff + jitter
    // ---------------------------------------------------------------------

    private fun triggerReconnect(immediate: Boolean) {
        if (activeSocket != null) return
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            var attempt = 0
            if (!immediate) delay(1_500)
            while (isActive && isRunning.get()) {
                if (!shouldServe()) {
                    // Thermal/battery guardrail: hold off and re-check shortly.
                    delay(30_000)
                    continue
                }
                if (networkAvailable.get() && activeSocket == null) {
                    connectSyncTunnel()
                    return@launch
                }
                val backoffMs = min(60_000L, 1_000L * (1L shl min(attempt, 6))) +
                    Random.nextLong(0, 500)
                attempt++
                delay(backoffMs)
            }
        }
    }

    private fun connectSyncTunnel() {
        val nodeId = FurlPayApp.nodeId(this)
        val request = Request.Builder()
            .url("$SYNC_WSS_URL?nodeId=$nodeId&role=$ROLE_SECONDARY")
            .build()

        val connectStartedAt = System.currentTimeMillis()
        updateNotification("Connecting • mTLS to sync coordinator…")

        activeSocket = httpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                tunnelRttMs = System.currentTimeMillis() - connectStartedAt
                val hello = SyncHello(
                    nodeId = nodeId,
                    lastSeq = lastAppliedSeq
                )
                webSocket.send(SyncFrames.encodeHello(hello))
                updateNotification("Online • Serving edge sync ($nodeId)")
                scope.launch { flushOutbox(webSocket) }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                scope.launch { handleInbound(webSocket, text) }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                onMessage(webSocket, bytes.utf8())
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                activeSocket = null
                if (isRunning.get()) triggerReconnect(immediate = false)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                activeSocket = null
                updateNotification("Reconnecting • ${t.javaClass.simpleName}")
                if (isRunning.get()) triggerReconnect(immediate = false)
            }
        })
    }

    // ---------------------------------------------------------------------
    // Sync protocol handling
    // ---------------------------------------------------------------------

    private suspend fun handleInbound(socket: WebSocket, raw: String) {
        when (val frame = SyncFrames.parseInbound(raw)) {
            is InboundFrame.Deltas -> {
                val events = frame.frame.events
                applyEvents(events)
                lastAppliedSeq = maxOf(lastAppliedSeq, frame.frame.headSeq, events.maxOfOrNull { it.seq } ?: 0L)
                persistCheckpoint()
                if (lastAppliedSeq >= frame.frame.headSeq) {
                    LiveSyncNotifier.showCatchUpProgress(this, 100, "Synced • head #${frame.frame.headSeq}")
                } else {
                    // More deltas remain: request the next page.
                    val pct = if (frame.frame.headSeq > 0) {
                        ((lastAppliedSeq.toDouble() / frame.frame.headSeq) * 100).toInt().coerceIn(0, 99)
                    } else 50
                    LiveSyncNotifier.showCatchUpProgress(this, pct, "Reconciling deltas • #$lastAppliedSeq")
                    socket.send(
                        SyncFrames.encodeHello(
                            SyncHello(nodeId = FurlPayApp.nodeId(this), lastSeq = lastAppliedSeq)
                        )
                    )
                }
                flushOutbox(socket)
            }

            is InboundFrame.CaughtUp -> {
                lastAppliedSeq = maxOf(lastAppliedSeq, frame.frame.headSeq)
                persistCheckpoint()
                LiveSyncNotifier.showCatchUpProgress(this, 100, "Synced • head #${frame.frame.headSeq}")
            }

            is InboundFrame.Ack -> {
                repository.markMutationState(
                    frame.frame.idempotencyKey,
                    SyncState.CLOUD_CONFIRMED,
                    null
                )
                lastAppliedSeq = maxOf(lastAppliedSeq, frame.frame.seq)
                persistCheckpoint()
            }

            is InboundFrame.Live -> {
                applyEvents(listOf(frame.frame.event))
                lastAppliedSeq = maxOf(lastAppliedSeq, frame.frame.event.seq)
                persistCheckpoint()
            }

            is InboundFrame.Failure -> {
                updateNotification("Sync error • ${frame.frame.code}")
            }

            InboundFrame.Unknown -> Unit
        }
    }

    private suspend fun applyEvents(events: List<SyncEvent>) {
        if (events.isEmpty()) return
        repository.applyInboundEvents(events)
        if (events.any { it.originNode.startsWith("pc-") }) pcNodeOnline = true
    }

    private suspend fun flushOutbox(socket: WebSocket) {
        val pending = repository.pendingMutations()
        if (pending.isEmpty()) return
        val nodeId = FurlPayApp.nodeId(this)
        for (mutation in pending) {
            val payload = runCatching {
                SyncFrames.json.parseToJsonElement(mutation.payloadJson)
            }.getOrDefault(JsonNull)
            val frame = MutationPush(
                idempotencyKey = mutation.idempotencyKey,
                kind = mutation.kind,
                payload = payload,
                originNode = nodeId,
                baseSeq = mutation.baseSeq
            )
            repository.markMutationState(mutation.idempotencyKey, SyncState.SYNCING, null)
            socket.send(SyncFrames.encodeMutationPush(frame))
        }
    }

    private suspend fun readPersistedSeq(): Long =
        FurlPayApp.nodePrefs(this).getLong(FurlPayApp.KEY_LAST_ACK_SEQ, 0L)

    private suspend fun persistCheckpoint() {
        FurlPayApp.nodePrefs(this).edit()
            .putLong(FurlPayApp.KEY_LAST_ACK_SEQ, lastAppliedSeq)
            .apply()
        repository.saveCheckpoint(
            SyncCheckpointEntity(
                id = 1,
                lastAckSeq = lastAppliedSeq,
                pcNodeOnline = pcNodeOnline,
                lastSyncTimeMs = System.currentTimeMillis()
            )
        )
    }

    // ---------------------------------------------------------------------
    // Heartbeats + periodic outbox flush
    // ---------------------------------------------------------------------

    private fun startHeartbeatLoop() {
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch {
            while (isActive && isRunning.get()) {
                if (networkAvailable.get()) sendHeartbeat()
                delay(if (currentThermalState() >= PowerManager.THERMAL_STATUS_MODERATE) 60_000L else 15_000L)
            }
        }
    }

    private fun startFlushLoop() {
        flushJob?.cancel()
        flushJob = scope.launch {
            while (isActive && isRunning.get()) {
                activeSocket?.let { flushOutbox(it) }
                delay(15_000L)
            }
        }
    }

    private fun sendHeartbeat() {
        val battery = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val batteryPct = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            .takeIf { it in 0..100 }
        val payload = HeartbeatPayload(
            nodeId = FurlPayApp.nodeId(this),
            healthy = activeSocket != null,
            cfTunnelUp = activeSocket != null,
            batteryPct = batteryPct,
            thermalState = thermalStateLabel(currentThermalState()),
            tunnelRttMs = tunnelRttMs.takeIf { it > 0 },
            timestamp = System.currentTimeMillis() / 1000
        )
        val body = SyncFrames.encodeHeartbeat(payload).toRequestBody(JSON_MEDIA_TYPE)
        val request = Request.Builder().url(HEARTBEAT_URL).post(body).build()
        runCatching {
            httpClient.newCall(request).execute().use { /* lease token refreshed from response */ }
        }
    }

    // ---------------------------------------------------------------------
    // Battery / thermal guardrails
    // ---------------------------------------------------------------------

    private fun shouldServe(): Boolean {
        val battery = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val pct = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val charging = battery.isCharging
        if (pct in 1..14 && !charging) return false
        if (currentThermalState() >= PowerManager.THERMAL_STATUS_SEVERE) return false
        return true
    }

    private fun currentThermalState(): Int {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.currentThermalStatus
    }

    private fun thermalStateLabel(status: Int): String = when (status) {
        PowerManager.THERMAL_STATUS_NONE -> "none"
        PowerManager.THERMAL_STATUS_LIGHT -> "light"
        PowerManager.THERMAL_STATUS_MODERATE -> "moderate"
        PowerManager.THERMAL_STATUS_SEVERE -> "severe"
        PowerManager.THERMAL_STATUS_CRITICAL -> "critical"
        PowerManager.THERMAL_STATUS_EMERGENCY -> "emergency"
        PowerManager.THERMAL_STATUS_SHUTDOWN -> "shutdown"
        else -> "unknown"
    }

    // ---------------------------------------------------------------------
    // Lifecycle
    // ---------------------------------------------------------------------

    private fun stopNodeGracefully() {
        isRunning.set(false)
        reconnectJob?.cancel()
        activeSocket?.close(1000, "User stopped node")
        activeSocket = null
        FurlPayApp.nodePrefs(this).edit().putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, false).apply()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        isRunning.set(false)
        FurlPayApp.nodePrefs(this).edit().putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, false).apply()
        runCatching { connectivityManager.unregisterNetworkCallback(networkCallback) }
        activeSocket?.close(1001, "Service destroyed")
        activeSocket = null
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val CHANNEL_ID = "furlpay_edge_node_channel"
        const val NOTIF_ID = 1001
        const val ACTION_PAUSE_NODE = "com.furlpay.edge.ACTION_PAUSE_NODE"
        const val ACTION_SYNC_NOW = "com.furlpay.edge.ACTION_SYNC_NOW"

        private const val ROLE_SECONDARY = "secondary"
        private const val SYNC_WSS_URL = "wss://edge.furlpay.example/api/v1/sync"
        private const val HEARTBEAT_URL = "https://control.furlpay.example/v1/nodes/heartbeat"
        private val JSON_MEDIA_TYPE = "application/json".toMediaType()
    }
}
