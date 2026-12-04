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
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.furlpay.edge.FurlPayApp
import com.furlpay.edge.MainActivity
import com.furlpay.edge.data.EdgeRepository
import com.furlpay.edge.data.EdgeStatusRepository
import com.furlpay.edge.data.FurlPayDatabase
import com.furlpay.edge.data.SyncCheckpointEntity
import com.furlpay.edge.data.SyncState
import com.furlpay.edge.net.EdgeEndpoints
import com.furlpay.edge.recovery.WatchdogWorker
import com.furlpay.edge.security.MtlsKeyStoreManager
import com.furlpay.edge.sync.HeartbeatPayload
import com.furlpay.edge.sync.InboundFrame
import com.furlpay.edge.sync.MutationPush
import com.furlpay.edge.sync.SyncError
import com.furlpay.edge.sync.SyncEvent
import com.furlpay.edge.sync.SyncFrames
import com.furlpay.edge.sync.SyncHello
import com.furlpay.edge.ui.LiveSyncNotifier
import com.furlpay.edge.ui.NodeControlNotifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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

    // AND-11: only one flush may be in flight at a time.
    private val flushMutex = Mutex()
    // AND-06: inbound frames are handled strictly in order, one at a time.
    private val inboundMutex = Mutex()

    // WebSocket client (pinned mTLS, infinite read timeout for long-lived streams)
    // and a derived HTTP client with bounded timeouts (AND-09).
    private lateinit var wsClient: OkHttpClient
    private lateinit var httpClient: OkHttpClient
    private lateinit var repository: EdgeRepository
    private lateinit var statusRepository: EdgeStatusRepository
    private lateinit var connectivityManager: ConnectivityManager

    @Volatile private var activeSocket: WebSocket? = null

    /**
     * One-shot mTLS connect latency, reported on the first heartbeat after a
     * (re)connect and then cleared. It is a connect handshake measurement, not a
     * continuous RTT probe.
     */
    @Volatile private var connectLatencyMs: Long = 0L
    @Volatile private var lastAppliedSeq: Long = 0L
    @Volatile private var pcNodeOnline: Boolean = false

    /** Short-lived scoped credential issued by the Control Plane (AND-08). */
    @Volatile private var leaseToken: String? = null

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
        wsClient = MtlsKeyStoreManager.buildMtlsOkHttpClient(applicationContext)
        httpClient = MtlsKeyStoreManager.buildMtlsHttpClient(wsClient)
        val database = FurlPayDatabase.get(applicationContext)
        repository = EdgeRepository(database, SyncFrames.json)
        statusRepository = EdgeStatusRepository(database)
        connectivityManager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        connectivityManager.registerDefaultNetworkCallback(networkCallback)
        FurlPayApp.nodePrefs(this).edit().putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, true).apply()

        // Restore the durable cursor SYNCHRONOUSLY.
        //
        // The OS kills the edge process routinely; when it comes back the node
        // has to resume from the last acknowledged sequence. Reading the cursor
        // asynchronously would race the tunnel handshake - the SYNC_HELLO
        // could still carry the stale cursor and the cloud would replay deltas
        // that were already applied. A SharedPreferences read is an in-memory
        // lookup, so it is safe (and cheap) on the main thread here.
        //
        // AND-08: the scoped lease credential is restored the same way so the
        // first heartbeat after a cold start is authenticated.
        lastAppliedSeq = readPersistedSeq()
        leaseToken = readPersistedLease().takeIf { it.isNotBlank() }

        scope.launch {
            statusRepository.recordRecoveryEvent(
                kind = "SERVICE_STARTED",
                detail = "Edge node resumed at sync cursor #$lastAppliedSeq"
            )
            publishStatus(connected = false)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PAUSE_NODE -> {
                // Explicit user command: honour it and do NOT resurrect the node.
                // The service may have been started as a foreground service, so
                // enter the foreground for a moment before tearing down - this
                // keeps the OS from killing us with
                // ForegroundServiceDidNotStartInTimeException.
                runCatching { startAsForeground("Stopping edge node…") }
                scope.launch { stopNodeGracefully("Paused by the owner") }
                return START_NOT_STICKY
            }

            ACTION_STOP_NODE -> {
                // The owner always wins: disable the node, cancel the scheduled
                // recovery work and tear the service down.
                runCatching { startAsForeground("Stopping edge node…") }
                scope.launch { stopNodeForGood() }
                return START_NOT_STICKY
            }

            ACTION_START_NODE -> {
                // Explicit user command: the node may serve again.
                FurlPayApp.nodePrefs(this).edit()
                    .putBoolean(FurlPayApp.KEY_NODE_ENABLED, true)
                    .apply()
            }

            ACTION_SYNC_NOW -> {
                if (!FurlPayApp.isNodeEnabled(this)) {
                    // The node was stopped by the owner - a manual sync must not
                    // silently resurrect it.
                    Log.i(TAG, "Sync requested while the node is stopped - ignored.")
                    return START_NOT_STICKY
                }
                triggerReconnect(immediate = true)
                activeSocket?.let { ws -> scope.launch { flushOutbox(ws) } }
            }
        }

        startAsForeground("Starting FurlPay Edge Node…")
        NodeControlNotifier.cancel(this)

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
        scope.launch { stopNodeGracefully("Foreground-service timeout enforced by the OS") }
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
        val syncNowIntent = PendingIntent.getForegroundService(
            this, 2,
            Intent(this, FurlPayEdgeService::class.java).apply { action = ACTION_SYNC_NOW },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stopIntent = PendingIntent.getService(
            this, 3,
            Intent(this, FurlPayEdgeService::class.java).apply { action = ACTION_STOP_NODE },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(com.furlpay.edge.R.drawable.ic_stat_node)
            .setContentTitle(getString(com.furlpay.edge.R.string.notif_title))
            .setContentText(statusText)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(openIntent)
            // The owner must always be able to stop the node from here.
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, getString(com.furlpay.edge.R.string.notif_action_stop), stopIntent)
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
        val url = buildString {
            append(EdgeEndpoints.syncWssUrl)
            append("?nodeId=").append(nodeId)
            append("&role=").append(ROLE_SECONDARY)
            leaseToken?.let { append("&lease=").append(it) }
        }
        val request = Request.Builder().url(url).build()

        val connectStartedAt = System.currentTimeMillis()
        updateNotification("Connecting • mTLS to sync coordinator…")

        activeSocket = wsClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                connectLatencyMs = System.currentTimeMillis() - connectStartedAt
                val hello = SyncHello(
                    nodeId = nodeId,
                    lastSeq = lastAppliedSeq
                )
                webSocket.send(SyncFrames.encodeHello(hello))
                updateNotification("Online • Serving edge sync ($nodeId)")
                scope.launch {
                    statusRepository.recordRecoveryEvent(
                        kind = "TUNNEL_CONNECTED",
                        detail = "mTLS tunnel to the sync coordinator is up (${connectLatencyMs} ms)"
                    )
                    publishStatus(
                        connected = true,
                        reconnectMs = System.currentTimeMillis()
                    )
                }
                scope.launch { flushOutbox(webSocket) }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                // AND-06: serialise inbound handling so frames cannot interleave.
                scope.launch { inboundMutex.withLock { handleInbound(webSocket, text) } }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                onMessage(webSocket, bytes.utf8())
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                activeSocket = null
                scope.launch {
                    statusRepository.recordRecoveryEvent(
                        kind = "TUNNEL_CLOSED",
                        detail = "Sync tunnel closed ($code) ${reason.ifBlank { "no reason" }}"
                    )
                    publishStatus(connected = false)
                }
                if (isRunning.get()) triggerReconnect(immediate = false)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                activeSocket = null
                updateNotification("Reconnecting • ${t.javaClass.simpleName}")
                scope.launch {
                    statusRepository.recordRecoveryEvent(
                        kind = "TUNNEL_FAILED",
                        detail = "${t.javaClass.simpleName}: ${t.message ?: "no message"}"
                    )
                    publishStatus(connected = false)
                }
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
                // AND-03/06: only apply events strictly ahead of the durable cursor.
                val events = frame.frame.events.filter { it.seq > lastAppliedSeq }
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
                // AND-03: an ACK may only settle a mutation we actually queued and
                // that is still awaiting confirmation; anything else is unsolicited.
                if (repository.confirmMutation(frame.frame.idempotencyKey)) {
                    lastAppliedSeq = maxOf(lastAppliedSeq, frame.frame.seq)
                    persistCheckpoint()
                } else {
                    Log.w(TAG, "Ignoring unsolicited/duplicate ACK for key=${frame.frame.idempotencyKey}")
                }
            }

            is InboundFrame.Live -> {
                val event = frame.frame.event
                // AND-03/06: reject stale/out-of-order live events.
                if (event.seq > lastAppliedSeq) {
                    applyEvents(listOf(event))
                    lastAppliedSeq = maxOf(lastAppliedSeq, event.seq)
                    persistCheckpoint()
                } else {
                    Log.w(TAG, "Ignoring stale SYNC_EVENT_LIVE seq=${event.seq} (cursor=$lastAppliedSeq)")
                }
            }

            is InboundFrame.Failure -> handleSyncError(frame.frame)

            InboundFrame.Unknown -> Unit
        }
    }

    /**
     * AND-07: surface a rejection to the user instead of leaving the row stuck in
     * [SyncState.SYNCING] and re-sending it forever.
     */
    private suspend fun handleSyncError(error: SyncError) {
        val key = error.idempotencyKey
        if (key != null) {
            val reason = error.message.ifBlank { error.code.ifBlank { "Rejected by cloud" } }
            repository.markMutationFailure(key, SyncState.CONFLICT_NEEDS_USER, reason)
            updateNotification("Mutation needs review • ${error.code.ifBlank { "CONFLICT" }}")
        } else {
            updateNotification("Sync error • ${error.code}")
        }
    }

    private suspend fun applyEvents(events: List<SyncEvent>) {
        if (events.isEmpty()) return
        repository.applyInboundEvents(events)
        if (events.any { it.originNode.startsWith("pc-") }) pcNodeOnline = true
    }

    private suspend fun flushOutbox(socket: WebSocket) {
        flushMutex.withLock {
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
    }

    // Not suspending: this is a synchronous SharedPreferences lookup, deliberately
    // performed on the main thread from onCreate() so the tunnel handshake cannot
    // race the cursor restore (see the onCreate comment).
    private fun readPersistedSeq(): Long =
        FurlPayApp.nodePrefs(this).getLong(FurlPayApp.KEY_LAST_ACK_SEQ, 0L)

    private fun readPersistedLease(): String =
        FurlPayApp.nodePrefs(this).getString(FurlPayApp.KEY_LEASE_TOKEN, "").orEmpty()

    private fun persistLease(token: String) {
        FurlPayApp.nodePrefs(this).edit().putString(FurlPayApp.KEY_LEASE_TOKEN, token).apply()
    }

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

    /**
     * AND-08: authenticated heartbeat that exchanges the scoped lease credential,
     * surfaces non-2xx responses, and reports the one-shot connect latency once.
     */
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
            tunnelRttMs = connectLatencyMs.takeIf { it > 0 },
            timestamp = System.currentTimeMillis() / 1000
        )
        // Reported once per connection, not on every heartbeat.
        connectLatencyMs = 0L

        val body = SyncFrames.encodeHeartbeat(payload).toRequestBody(JSON_MEDIA_TYPE)
        val requestBuilder = Request.Builder().url(EdgeEndpoints.heartbeatUrl).post(body)
        leaseToken?.let { requestBuilder.header("Authorization", "Bearer $it") }

        runCatching {
            httpClient.newCall(requestBuilder.build()).execute().use { response ->
                if (!response.isSuccessful) {
                    Log.w(TAG, "Heartbeat rejected: HTTP ${response.code}")
                    return@use
                }
                // Only a *successful* heartbeat refreshes the timestamp the
                // Device Status screen shows.
                scope.launch {
                    publishStatus(
                        connected = activeSocket != null,
                        heartbeatMs = System.currentTimeMillis()
                    )
                }
                // AND-08: adopt the refreshed scoped lease from the response so
                // the next heartbeat stays authenticated.
                val lease = response.body?.string()?.let { SyncFrames.decodeLease(it) }
                if (lease != null && lease.leaseToken.isNotBlank()) {
                    leaseToken = lease.leaseToken
                    persistLease(lease.leaseToken)
                }
            }
        }.onFailure { Log.w(TAG, "Heartbeat failed: ${it.javaClass.simpleName}") }
    }

    /**
     * Mirrors the live node health into the Room SSOT so the Device Status
     * screen keeps showing the truth even after the OS killed the process.
     */
    private suspend fun publishStatus(
        connected: Boolean,
        heartbeatMs: Long? = null,
        reconnectMs: Long? = null
    ) {
        val battery = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val batteryPct = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            .takeIf { it in 0..100 } ?: -1
        val charging = battery.isCharging
        val metered = connectivityManager.activeNetwork?.let { network ->
            connectivityManager.getNetworkCapabilities(network)
                ?.let { caps -> !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) }
        } ?: false
        val pendingJobs = repository.pendingMutations().size

        statusRepository.updateStatus { current ->
            current.copy(
                cloudConnected = connected,
                lastHeartbeatMs = heartbeatMs ?: current.lastHeartbeatMs,
                lastReconnectMs = reconnectMs ?: current.lastReconnectMs,
                batteryPercent = batteryPct,
                isBatteryCharging = charging,
                isNetworkMetered = metered,
                activeJobs = pendingJobs
            )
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

    /**
     * Tears the node down *and* persists the final state.
     *
     * The status write happens **before** [stopSelf] on purpose: `onDestroy`
     * cancels [scope], so a write that was still in flight when the service
     * stopped would be lost and the Device Status screen would keep showing a
     * stale "connected" state.
     */
    private suspend fun stopNodeGracefully(reason: String) {
        isRunning.set(false)
        reconnectJob?.cancel()
        activeSocket?.close(1000, "User stopped node")
        activeSocket = null
        FurlPayApp.nodePrefs(this).edit().putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, false).apply()
        stopForeground(STOP_FOREGROUND_REMOVE)

        statusRepository.recordRecoveryEvent(kind = "SERVICE_PAUSED", detail = reason)
        publishStatus(connected = false)
        // Keep a one-tap *Start* reachable from the shade while the node is
        // down - the owner must never be locked out of their own node.
        NodeControlNotifier.postStopped(this, "$reason. Tap Start to resume.")

        stopSelf()
    }

    /**
     * The owner-visible **Stop**: the node is disabled, the scheduled recovery
     * work is cancelled and the service goes away. Nothing brings the node
     * back until the owner presses **Start** again.
     */
    private suspend fun stopNodeForGood() {
        FurlPayApp.nodePrefs(this).edit()
            .putBoolean(FurlPayApp.KEY_NODE_ENABLED, false)
            .putBoolean(FurlPayApp.KEY_EDGE_ACTIVE, false)
            .apply()
        WatchdogWorker.cancelScheduledWork(applicationContext)
        stopNodeGracefully("Stopped by the owner")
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
        private const val TAG = "FurlPayEdgeService"

        const val CHANNEL_ID = "furlpay_edge_node_channel"
        const val NOTIF_ID = 1001
        const val ACTION_PAUSE_NODE = "com.furlpay.edge.ACTION_PAUSE_NODE"
        const val ACTION_START_NODE = "com.furlpay.edge.ACTION_START_NODE"
        const val ACTION_STOP_NODE = "com.furlpay.edge.ACTION_STOP_NODE"
        const val ACTION_SYNC_NOW = "com.furlpay.edge.ACTION_SYNC_NOW"

        private const val ROLE_SECONDARY = "secondary"
        private val JSON_MEDIA_TYPE = "application/json".toMediaType()
    }
}
