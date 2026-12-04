package com.furlpay.edge.ui

import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountBalanceWallet
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.HealthAndSafety
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteScaffold
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import com.furlpay.edge.data.CachedActivityEntity
import com.furlpay.edge.data.OutboxMutationEntity
import com.furlpay.edge.data.SyncState
import kotlinx.coroutines.CancellationException

/** Primary app destinations (bottom bar on phones, navigation rail on tablets). */
enum class FurlPayTab(val label: String, val icon: ImageVector) {
    WALLET("Wallet", Icons.Default.AccountBalanceWallet),
    NODE("Edge Node", Icons.Default.Dns),
    STATUS("Status", Icons.Default.Info),
    SYNC("Sync Queue", Icons.Default.Sync),
    DIAGNOSTICS("Recovery", Icons.Default.HealthAndSafety)
}

/**
 * Immutable snapshot the whole UI renders from. Produced by `FurlPayViewModel`
 * as a `combine` of the Room SSOT flows and the local protection status.
 */
data class MobileCloudUiState(
    val isPhoneOnline: Boolean = false,
    val isPcNodeOnline: Boolean = false,
    val isEdgeServiceActive: Boolean = false,
    val isBatteryExempt: Boolean = false,
    val wasPreviouslyForceStopped: Boolean = false,
    val pendingSyncCount: Int = 0,
    val lastAckSeq: Long = 0L,
    val activities: List<CachedActivityEntity> = emptyList(),
    val outbox: List<OutboxMutationEntity> = emptyList(),
    // --- Device status -----------------------------------------------------
    val nodeId: String = "",
    val isDeviceRegistered: Boolean = false,
    val cloudConnectionStatus: CloudConnectionStatus = CloudConnectionStatus.DISCONNECTED,
    val backgroundOperationStatus: BackgroundOperationStatus = BackgroundOperationStatus.STOPPED,
    val lastHeartbeatLabel: String = "Never",
    val lastReconnectLabel: String = "Never",
    val batteryLabel: String = "Unknown",
    val networkStatus: NetworkStatus = NetworkStatus.OFFLINE,
    val activeJobsLabel: String = "None",
    val deviceRegistrationLabel: String = "Not registered",
    val recoveryEvents: List<RecoveryEventRow> = emptyList()
)

@Composable
fun FurlPayRootScreen(
    uiState: MobileCloudUiState,
    onToggleEdgeNode: (Boolean) -> Unit,
    onTriggerManualSync: () -> Unit,
    onQueuePaymentIntent: (amountCents: Long, recipient: String) -> Unit,
    onOpenBatterySettings: () -> Unit,
    onOpenOemAutoStart: () -> Unit,
    onStartNode: () -> Unit = {},
    onPauseNode: () -> Unit = {},
    onStopNode: () -> Unit = {},
    onRegisterDevice: () -> Unit = {},
    onRemoveDevice: () -> Unit = {},
    onLogout: () -> Unit = {}
) {
    var currentTab by remember { mutableStateOf(FurlPayTab.WALLET) }

    NavigationSuiteScaffold(
        navigationSuiteItems = {
            FurlPayTab.entries.forEach { tab ->
                item(
                    selected = tab == currentTab,
                    onClick = { currentTab = tab },
                    icon = {
                        BadgedBox(
                            badge = {
                                if (tab == FurlPayTab.SYNC && uiState.pendingSyncCount > 0) {
                                    Badge { Text("${uiState.pendingSyncCount}") }
                                }
                            }
                        ) {
                            Icon(tab.icon, contentDescription = tab.label)
                        }
                    },
                    label = { Text(tab.label) }
                )
            }
        }
    ) {
        // Insets are applied by the inner Scaffold, never on the suite itself.
        Scaffold(
            topBar = {
                ComputeTopologyTopBar(uiState = uiState, onSyncClick = onTriggerManualSync)
            }
        ) { innerPadding ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
            ) {
                when (currentTab) {
                    FurlPayTab.WALLET -> WalletAndPayScreen(uiState, onQueuePaymentIntent)
                    FurlPayTab.NODE -> EdgeNodeDashboardScreen(uiState, onToggleEdgeNode)
                    FurlPayTab.STATUS -> DeviceStatusScreen(
                        uiState = uiState,
                        onStartNode = onStartNode,
                        onPauseNode = onPauseNode,
                        onStopNode = onStopNode,
                        onRegisterDevice = onRegisterDevice,
                        onRemoveDevice = onRemoveDevice,
                        onLogout = onLogout
                    )
                    FurlPayTab.SYNC -> SyncQueueScreen(uiState, onTriggerManualSync)
                    FurlPayTab.DIAGNOSTICS -> RecoveryDiagnosticsScreen(
                        uiState = uiState,
                        onOpenBatterySettings = onOpenBatterySettings,
                        onOpenOemAutoStart = onOpenOemAutoStart,
                        onBack = { currentTab = FurlPayTab.WALLET }
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ComputeTopologyTopBar(uiState: MobileCloudUiState, onSyncClick: () -> Unit) {
    val statusText = when {
        !uiState.isPhoneOnline -> "Offline • Queuing Locally"
        uiState.isPcNodeOnline -> "PC Primary Active • Synced #${uiState.lastAckSeq}"
        uiState.isEdgeServiceActive -> "Mobile Edge Failover Active"
        else -> "Cloud Core Only"
    }
    TopAppBar(
        title = {
            Column {
                Text("FurlPay MobileCloud", style = MaterialTheme.typography.titleMedium)
                Text(statusText, style = MaterialTheme.typography.bodySmall)
            }
        },
        actions = {
            IconButton(onClick = onSyncClick) {
                Icon(Icons.Default.Sync, contentDescription = "Sync Now")
            }
        }
    )
}

@Composable
fun WalletAndPayScreen(
    uiState: MobileCloudUiState,
    onQueuePaymentIntent: (Long, String) -> Unit
) {
    var recipient by remember { mutableStateOf("") }
    var amountText by remember { mutableStateOf("") }

    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text("Create Payment Intent", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = if (uiState.isPhoneOnline)
                            "Authorized directly by the Cloud Ledger."
                        else
                            "Offline: this intent is saved locally and relayed to the Cloud Ledger once online. It is never marked settled on-device.",
                        style = MaterialTheme.typography.bodySmall
                    )
                    OutlinedTextField(
                        value = recipient,
                        onValueChange = { recipient = it },
                        label = { Text("Recipient Handle") },
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = amountText,
                        onValueChange = { amountText = it },
                        label = { Text("Amount (cents)") },
                        modifier = Modifier.fillMaxWidth()
                    )
                    Button(
                        onClick = {
                            val cents = amountText.toLongOrNull() ?: 0L
                            if (cents > 0 && recipient.isNotBlank()) {
                                onQueuePaymentIntent(cents, recipient.trim())
                                amountText = ""
                                recipient = ""
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(if (uiState.isPhoneOnline) "Send via Cloud Ledger" else "Queue Offline Intent")
                    }
                }
            }
        }

        item { Text("Recent Activity (Room SSOT)", style = MaterialTheme.typography.titleSmall) }

        items(uiState.activities, key = { it.id }) { item ->
            ListItem(
                headlineContent = { Text(item.title) },
                supportingContent = { Text("${item.statusLabel} • seq #${item.serverSeq}") },
                trailingContent = { Text("${item.amountCents / 100.0} ${item.currency}") }
            )
            HorizontalDivider()
        }
    }
}

@Composable
fun EdgeNodeDashboardScreen(
    uiState: MobileCloudUiState,
    onToggleEdgeNode: (Boolean) -> Unit
) {
    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Card(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .padding(16.dp)
                    .fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("Secondary Edge Compute Node", style = MaterialTheme.typography.titleMedium)
                    Text(
                        if (uiState.isEdgeServiceActive) "Foreground Service Running • Outbound mTLS WSS"
                        else "Paused • Device acting as client only",
                        style = MaterialTheme.typography.bodySmall
                    )
                }
                Switch(checked = uiState.isEdgeServiceActive, onCheckedChange = onToggleEdgeNode)
            }
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text("Live Cluster Matrix", style = MaterialTheme.typography.titleSmall)
                Text("Windows 11 Primary PC: ${if (uiState.isPcNodeOnline) "ONLINE" else "OFFLINE / FAILOVER"}")
                Text("Android Edge Node: ${if (uiState.isEdgeServiceActive) "READY" else "PAUSED"}")
                Text("Sync Cursor: #${uiState.lastAckSeq}")
            }
        }
    }
}

/**
 * **Device Status** screen.
 *
 * Shows whether the edge node is actually doing its job: registration, cloud
 * link, background operation, heartbeat, battery, network, active jobs, the
 * rolling service recovery log and the last reconnect.
 *
 * The Start / Pause / Stop controls live here *and* on the persistent
 * notification - the owner must always be able to stop the node, no matter
 * where the app happens to be.
 */
@Composable
fun DeviceStatusScreen(
    uiState: MobileCloudUiState,
    onStartNode: () -> Unit,
    onPauseNode: () -> Unit,
    onStopNode: () -> Unit,
    onRegisterDevice: () -> Unit = {},
    onRemoveDevice: () -> Unit = {},
    onLogout: () -> Unit = {}
) {
    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text("Device Status", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = uiState.deviceRegistrationLabel,
                        style = MaterialTheme.typography.bodyMedium
                    )
                    StatusLine("Cloud connection", uiState.cloudConnectionStatus.label)
                    StatusLine("Background operation", uiState.backgroundOperationStatus.label)
                    StatusLine("Last heartbeat", uiState.lastHeartbeatLabel)
                    StatusLine("Last reconnect", uiState.lastReconnectLabel)
                    StatusLine("Battery", uiState.batteryLabel)
                    StatusLine("Network", uiState.networkStatus.label)
                    StatusLine("Active jobs", uiState.activeJobsLabel)
                    StatusLine("Sync cursor", "#${uiState.lastAckSeq}")
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text("Owner Controls", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Start resumes the node, Pause stops it for now and " +
                            "Stop disables it until you press Start again.",
                        style = MaterialTheme.typography.bodySmall
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = onStartNode) {
                            Icon(Icons.Default.PlayArrow, contentDescription = null)
                            Text("Start")
                        }
                        FilledTonalButton(onClick = onPauseNode) { Text("Pause") }
                        OutlinedButton(
                            onClick = onStopNode,
                            colors = ButtonDefaults.outlinedButtonColors(
                                contentColor = MaterialTheme.colorScheme.error
                            )
                        ) {
                            Icon(Icons.Default.Stop, contentDescription = null)
                            Text("Stop")
                        }
                    }
                }
            }
        }

        item {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text("Device Identity & Session", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Registration enrols the hardware key with the control plane. " +
                            "Signing out destroys every local token; the hardware key stays on the device.",
                        style = MaterialTheme.typography.bodySmall
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilledTonalButton(onClick = onRegisterDevice) { Text("Register") }
                        OutlinedButton(onClick = onRemoveDevice) { Text("Remove") }
                        OutlinedButton(onClick = onLogout) { Text("Sign out") }
                    }
                }
            }
        }

        item {
            Text("Service Recovery Events", style = MaterialTheme.typography.titleSmall)
        }

        if (uiState.recoveryEvents.isEmpty()) {
            item {
                Text(
                    text = "No recovery events recorded yet.",
                    style = MaterialTheme.typography.bodySmall
                )
            }
        }

        items(uiState.recoveryEvents, key = { it.id }) { event ->
            ListItem(
                headlineContent = { Text(event.kind) },
                supportingContent = { Text(event.detail) },
                trailingContent = { Text(event.ageLabel) }
            )
            HorizontalDivider()
        }
    }
}

/** One "label: value" row of the status card. */
@Composable
private fun StatusLine(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Text(label, style = MaterialTheme.typography.bodySmall)
        Text(value, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
fun SyncQueueScreen(uiState: MobileCloudUiState, onTriggerManualSync: () -> Unit) {
    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Outbox Queue (${uiState.outbox.size})", style = MaterialTheme.typography.titleMedium)
                FilledTonalButton(onClick = onTriggerManualSync) { Text("Sync Now") }
            }
        }
        items(uiState.outbox, key = { it.idempotencyKey }) { m ->
            val badge = when (m.syncState) {
                SyncState.LOCAL_QUEUED -> "Queued Locally"
                SyncState.SYNCING -> "Uploading…"
                SyncState.CLOUD_CONFIRMED -> "Confirmed"
                SyncState.CONFLICT_NEEDS_USER -> "Needs Review: ${m.lastError ?: "Conflict"}"
            }
            ListItem(
                headlineContent = { Text(m.kind) },
                supportingContent = { Text("$badge • Key ${m.idempotencyKey.take(8)}…") },
                trailingContent = { Text("Retries: ${m.retryCount}") }
            )
            HorizontalDivider()
        }
    }
}

@Composable
fun RecoveryDiagnosticsScreen(
    uiState: MobileCloudUiState,
    onOpenBatterySettings: () -> Unit,
    onOpenOemAutoStart: () -> Unit,
    onBack: () -> Unit
) {
    val scale = remember { Animatable(1f) }
    PredictiveBackHandler { progress ->
        try {
            progress.collect { event -> scale.snapTo(1f - (event.progress * 0.08f)) }
            onBack()
        } catch (_: CancellationException) {
            scale.animateTo(1f)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .graphicsLayer {
                scaleX = scale.value
                scaleY = scale.value
            }
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        if (uiState.wasPreviouslyForceStopped) {
            Card(
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.errorContainer
                ),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        "App was previously Force Stopped. Background schedules have been re-armed.",
                        style = MaterialTheme.typography.bodyMedium
                    )
                    Text(
                        // Documented OS behaviour - the app never tries to
                        // defeat a user force stop.
                        text = "After a force stop Android keeps the app frozen: no alarms, " +
                            "no jobs and no service run until you launch the app again. " +
                            "The node therefore stays down until you press Start.",
                        style = MaterialTheme.typography.bodySmall
                    )
                }
            }
        }

        Card(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text("Background Protection Status", style = MaterialTheme.typography.titleMedium)
                Text("Unrestricted Battery: ${if (uiState.isBatteryExempt) "Granted" else "Restricted (may throttle tunnel)"}")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = onOpenBatterySettings) { Text("Battery Settings") }
                    OutlinedButton(onClick = onOpenOemAutoStart) { Text("OEM AutoStart") }
                }
            }
        }
    }
}
