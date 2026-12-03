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
import com.furlpay.edge.data.FurlPayDatabase
import com.furlpay.edge.data.NetworkMonitor
import com.furlpay.edge.data.OutboxMutationEntity
import com.furlpay.edge.data.SyncCheckpointEntity
import com.furlpay.edge.recovery.NodeProtectionHelper
import com.furlpay.edge.service.FurlPayEdgeService
import com.furlpay.edge.sync.SyncFrames
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/**
 * Maps the Room SSOT + connectivity + local protection status into a single
 * immutable [MobileCloudUiState] rendered by the Compose tree.
 */
class FurlPayViewModel(
    application: Application,
    private val repository: EdgeRepository,
    private val networkMonitor: NetworkMonitor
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
        val wasForceStopped: Boolean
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

    val uiState: StateFlow<MobileCloudUiState> = combine(
        networkMonitor.isOnline,
        repoFlow,
        localFlags
    ) { online, repo, flags ->
        MobileCloudUiState(
            isPhoneOnline = online,
            isPcNodeOnline = repo.checkpoint?.pcNodeOnline ?: false,
            isEdgeServiceActive = flags.edgeActive,
            isBatteryExempt = flags.batteryExempt,
            wasPreviouslyForceStopped = flags.wasForceStopped,
            pendingSyncCount = repo.pendingCount,
            lastAckSeq = repo.checkpoint?.lastAckSeq ?: 0L,
            activities = repo.activities,
            outbox = repo.outbox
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
            .apply()
        setEdgeNodeEnabled(true)
    }

    fun refreshLocalFlags() {
        localFlags.value = readLocalFlags()
    }

    private fun readLocalFlags(): LocalFlags {
        val app = getApplication<Application>()
        val prefs = FurlPayApp.nodePrefs(app)
        return LocalFlags(
            edgeActive = prefs.getBoolean(FurlPayApp.KEY_EDGE_ACTIVE, false),
            batteryExempt = NodeProtectionHelper.isBatteryUnrestricted(app),
            wasForceStopped = prefs.getBoolean(FurlPayApp.KEY_WAS_FORCE_STOPPED, false)
        )
    }

    class Factory(private val application: Application) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            val database = FurlPayDatabase.get(application)
            return FurlPayViewModel(
                application = application,
                repository = EdgeRepository(database, SyncFrames.json),
                networkMonitor = NetworkMonitor(application)
            ) as T
        }
    }
}
