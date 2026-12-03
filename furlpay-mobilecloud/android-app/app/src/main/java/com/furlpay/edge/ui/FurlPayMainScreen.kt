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
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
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
    val outbox: List<OutboxMutationEntity> = emptyList()
)

@Composable
fun FurlPayRootScreen(
    uiState: MobileCloudUiState,
    onToggleEdgeNode: (Boolean) -> Unit,
    onTriggerManualSync: () -> Unit,
    onQueuePaymentIntent: (amountCents: Long, recipient: String) -> Unit,
    onOpenBatterySettings: () -> Unit,
    onOpenOemAutoStart: () -> Unit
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
                Text(
                    "App was previously Force Stopped. Background schedules have been re-armed.",
                    modifier = Modifier.padding(16.dp)
                )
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
