package com.furlpay.edge.ui

import android.app.Application
import android.content.Intent
import androidx.core.content.ContextCompat
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.furlpay.edge.FurlPayApp
import com.furlpay.edge.data.CachedActivityEntity
import com.furlpay.edge.data.EdgeRepository
import com.furlpay.edge.data.EdgeStatusRepository
import com.furlpay.edge.data.FurlPayDatabase
import com.furlpay.edge.data.NetworkMonitor
import com.furlpay.edge.data.NodeRecoveryEventEntity
import com.furlpay.edge.data.NodeStatusEntity
import com.furlpay.edge.data.OutboxMutationEntity
import com.furlpay.edge.data.SyncCheckpointEntity
import com.furlpay.edge.recovery.NodeProtectionHelper
import com.furlpay.edge.recovery.WatchdogWorker
import com.furlpay.edge.security.DeviceSession
import com.furlpay.edge.security.DeviceSessionManager
import com.furlpay.edge.security.DeviceSessionState
import com.furlpay.edge.service.FurlPayEdgeService
import com.furlpay.edge.sync.SyncFrames
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/**
 * Maps the Room SSOT + connectivity + local protection status into a single
 * immutable [MobileCloudUiState] rendered by the Compose tree.
 */
class FurlPayViewModel(
    application: Application,
    private val repository: EdgeRepository,
    private val networkMonitor: NetworkMonitor,
    private val statusRepository: EdgeStatusRepository,
    private val sessionManager: DeviceSessionManager,
    /** Injectable clock so the status labels stay unit-testable. */
    private val clock: () -> Long = System::currentTimeMillis
) : AndroidViewModel(application) {

    private data class RepoSnapshot(
        val pendingCount: Int,
        val activities: List<CachedActivityEntity>,
        val outbox: List<OutboxMutationEntity>,
        val checkpoint: SyncCheckpointEntity?
    )

    private data class LocalFlags(
        val edgeActive: Boolean,
        val batteryExempt: Boolean,
        val wasForceStopped: Boolean,
        /** The owner's live intent - flipped by Start / Pause / Stop. */
        val nodeEnabled: Boolean,
        /** The battery/thermal guardrail currently holds the node back. */
        val batteryDegraded: Boolean
    )

    private data class StatusSnapshot(
        val status: NodeStatusEntity?,
        val events: List<NodeRecoveryEventEntity>
    )

    private val localFlags = MutableStateFlow(readLocalFlags())

    private val repoFlow = combine(
        repository.observePendingCount(),
        repository.observeActivity(),
        repository.observeOutbox(),
        repository.observeCheckpoint()
    ) { pending, activities, outbox, checkpoint ->
        RepoSnapshot(pending, activities, outbox, checkpoint)
    }

    /** Online state and the metered flag travel together. */
    private val networkFlow = combine(
        networkMonitor.isOnline,
        networkMonitor.isMetered
    ) { online, metered -> online to metered }

    /** Durable device status written by the foreground service. */
    private val statusFlow = combine(
        statusRepository.observeStatus(),
        statusRepository.observeRecoveryEvents()
    ) { status, events -> StatusSnapshot(status, events) }

    /**
     * Ticks so the relative timestamps ("5m ago") keep counting even when
     * nothing else in the state changed.
     */
    private val ticker = flow {
        while (true) {
            emit(clock())
            delay(TICK_INTERVAL_MS)
        }
    }

    val uiState: StateFlow<MobileCloudUiState> = combine(
        networkFlow,
        repoFlow,
        localFlags,
        statusFlow,
        ticker
    ) { network, repo, flags, status, now ->
        val nodeStatus = status.status ?: NodeStatusEntity()
        val online = network.first
        val metered = network.second || nodeStatus.isNetworkMetered

        MobileCloudUiState(
            isPhoneOnline = online,
            isPcNodeOnline = repo.checkpoint?.pcNodeOnline ?: false,
            isEdgeServiceActive = flags.edgeActive,
            isBatteryExempt = flags.batteryExempt,
            wasPreviouslyForceStopped = flags.wasForceStopped,
            pendingSyncCount = repo.pendingCount,
            lastAckSeq = repo.checkpoint?.lastAckSeq ?: 0L,
            activities = repo.activities,
            outbox = repo.outbox,
            nodeId = FurlPayApp.nodeId(getApplication()),
            isDeviceRegistered = nodeStatus.deviceRegistered,
            cloudConnectionStatus = NodeStatusDerivation.cloudConnectionStatus(
                cloudConnected = nodeStatus.cloudConnected,
                lastHeartbeatMs = nodeStatus.lastHeartbeatMs,
                nowMs = now
            ),
            backgroundOperationStatus = NodeStatusDerivation.backgroundOperationStatus(
                serviceActive = flags.edgeActive,
                nodeEnabled = flags.nodeEnabled,
                forceStopped = flags.wasForceStopped,
                batteryDegraded = flags.batteryDegraded
            ),
            lastHeartbeatLabel = NodeStatusDerivation.relativeTimeLabel(
                timestampMs = nodeStatus.lastHeartbeatMs,
                nowMs = now
            ),
            lastReconnectLabel = NodeStatusDerivation.relativeTimeLabel(
                timestampMs = nodeStatus.lastReconnectMs,
                nowMs = now
            ),
            batteryLabel = NodeStatusDerivation.batteryLabel(
                batteryPercent = nodeStatus.batteryPercent,
                isCharging = nodeStatus.isBatteryCharging
            ),
            networkStatus = NodeStatusDerivation.networkStatus(
                isOnline = online,
                isMetered = metered
            ),
            activeJobsLabel = NodeStatusDerivation.activeJobsLabel(
                activeJobs = if (repo.pendingCount > 0) repo.pendingCount else nodeStatus.activeJobs
            ),
            deviceRegistrationLabel = NodeStatusDerivation.deviceRegistrationLabel(
                registered = nodeStatus.deviceRegistered,
                nodeId = FurlPayApp.nodeId(getApplication())
            ),
            recoveryEvents = status.events.map { event ->
                RecoveryEventRow(
                    id = event.id,
                    kind = event.kind,
                    detail = event.detail,
                    ageLabel = NodeStatusDerivation.relativeTimeLabel(
                        timestampMs = event.occurredAtMs,
                        nowMs = now
                    )
                )
            }
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = MobileCloudUiState()
    )

    /** Enable/disable the always-on edge foreground service. */
    fun setEdgeNodeEnabled(enabled: Boolean) {
        val app = getApplication<Application>()
        val intent = Intent(app, FurlPayEdgeService::class.java)
        if (enabled) {
            ContextCompat.startForegroundService(app, intent)
        } else {
            app.stopService(intent)
        }
        refreshLocalFlags()
    }

    /** Force an immediate reconnect + outbox flush via the running service. */
    fun triggerManualSync() {
        val app = getApplication<Application>()
        val intent = Intent(app, FurlPayEdgeService::class.java)
            .setAction(FurlPayEdgeService.ACTION_SYNC_NOW)
        ContextCompat.startForegroundService(app, intent)
    }

    /**
     * START - the owner explicitly asks the node to serve again. This is the
     * only way a stopped node comes back, and it is reachable from the
     * persistent notification as well.
     */
    fun startNode() {
        val app = getApplication<Application>()
        FurlPayApp.nodePrefs(app).edit()
            .putBoolean(FurlPayApp.KEY_NODE_ENABLED, true)
            .apply()
        refreshLocalFlags()
        val intent = Intent(app, FurlPayEdgeService::class.java)
            .setAction(FurlPayEdgeService.ACTION_START_NODE)
        ContextCompat.startForegroundService(app, intent)
    }

    /**
     * PAUSE - stop serving *now* while keeping the node enabled, so the
     * recovery watchdog may bring it back later.
     */
    fun pauseNode() {
        val app = getApplication<Application>()
        val intent = Intent(app, FurlPayEdgeService::class.java)
            .setAction(FurlPayEdgeService.ACTION_PAUSE_NODE)
        // The service is in the foreground while it runs, so a plain
        // foreground-service start is the correct way to deliver the command.
        ContextCompat.startForegroundService(app, intent)
    }

    /**
     * STOP - the owner always wins. The node is disabled, the scheduled
     * recovery work is cancelled and the service is torn down. Only an
     * explicit [startNode] brings it back.
     */
    fun stopNode() {
        val app = getApplication<Application>()
        FurlPayApp.nodePrefs(app).edit()
            .putBoolean(FurlPayApp.KEY_NODE_ENABLED, false)
            .apply()
        WatchdogWorker.cancelScheduledWork(app)
        val intent = Intent(app, FurlPayEdgeService::class.java)
            .setAction(FurlPayEdgeService.ACTION_STOP_NODE)
        ContextCompat.startForegroundService(app, intent)
        refreshLocalFlags()
    }

    // ---------------------------------------------------------------------
    // Device identity / session lifecycle
    // ---------------------------------------------------------------------

    /**
     * Registers this device with the control plane. The hardware mTLS key
     * pair is enrolled as part of the request.
     */
    fun registerDevice() {
        val app = getApplication<Application>()
        viewModelScope.launch {
            sessionManager.registerDevice(FurlPayApp.nodeId(app))
                .onFailure { refreshLocalFlags() }
            refreshLocalFlags()
        }
    }

    /**
     * Removes the device from the fleet. The hardware identity stays, the
     * session material is destroyed.
     */
    fun removeDevice() {
        val app = getApplication<Application>()
        viewModelScope.launch {
            val session = sessionManager.restoreSession() ?: DeviceSession(
                nodeId = FurlPayApp.nodeId(app),
                state = DeviceSessionState.UNREGISTERED
            )
            sessionManager.removeDevice(session)
            refreshLocalFlags()
        }
    }

    /** Secure logout - destroys every local session secret. */
    fun logoutSession() {
        viewModelScope.launch {
            sessionManager.logout()
            refreshLocalFlags()
        }
    }

    /** Queue a payment intent into the durable outbox (never marks it settled). */
    fun queuePaymentIntent(amountCents: Long, recipient: String) {
        val app = getApplication<Application>()
        viewModelScope.launch {
            repository.enqueuePaymentIntent(
                amountCents = amountCents,
                recipient = recipient,
                baseSeq = uiState.value.lastAckSeq,
                originNode = FurlPayApp.nodeId(app)
            )
        }
    }

    /** Persist consent, mark onboarding complete, and start the node. */
    fun onOnboardingCompleted() {
        val app = getApplication<Application>()
        FurlPayApp.nodePrefs(app).edit()
            .putBoolean(FurlPayApp.KEY_USER_OPTED_IN, true)
            .putBoolean(FurlPayApp.KEY_NODE_ENABLED, true)
            .apply()
        setEdgeNodeEnabled(true)
    }

    fun refreshLocalFlags() {
        localFlags.value = readLocalFlags()
    }

    private fun readLocalFlags(): LocalFlags {
        val app = getApplication<Application>()
        val prefs = FurlPayApp.nodePrefs(app)
        val battery = app.getSystemService(android.os.BatteryManager::class.java)
        val batteryPct = battery?.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)
            ?.takeIf { it in 0..100 } ?: -1
        val charging = battery?.isCharging ?: false
        return LocalFlags(
            edgeActive = prefs.getBoolean(FurlPayApp.KEY_EDGE_ACTIVE, false),
            batteryExempt = NodeProtectionHelper.isBatteryUnrestricted(app),
            wasForceStopped = prefs.getBoolean(FurlPayApp.KEY_WAS_FORCE_STOPPED, false),
            nodeEnabled = FurlPayApp.isNodeEnabled(app),
            // Mirrors the guardrail in FurlPayEdgeService.shouldServe().
            batteryDegraded = batteryPct in 1..14 && !charging
        )
    }

    class Factory(private val application: Application) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            val database = FurlPayDatabase.get(application)
            return FurlPayViewModel(
                application = application,
                repository = EdgeRepository(database, SyncFrames.json),
                networkMonitor = NetworkMonitor(application),
                statusRepository = EdgeStatusRepository(database),
                sessionManager = DeviceSessionManager(
                    context = application,
                    sessionDao = database.nodeSessionDao(),
                    statusRepository = EdgeStatusRepository(database)
                )
            ) as T
        }
    }

    companion object {
        /** How often the relative timestamps are refreshed. */
        const val TICK_INTERVAL_MS: Long = 5_000L
    }
}
