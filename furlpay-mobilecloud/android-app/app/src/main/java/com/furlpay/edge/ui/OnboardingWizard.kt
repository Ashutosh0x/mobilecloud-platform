package com.furlpay.edge.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.furlpay.edge.FurlPayApp
import com.furlpay.edge.security.MtlsKeyStoreManager
import com.furlpay.edge.recovery.NodeProtectionHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private enum class EnrollState { IDLE, RUNNING, DONE, FAILED }

/**
 * Four-step transparent onboarding wizard:
 *  1. Role & ledger-boundary consent (explicit `user_opted_in`).
 *  2. Hardware identity enrollment (StrongBox / TEE mTLS + CSR).
 *  3. Notification permission + battery-optimization UX.
 *  4. OEM AutoStart walkthrough (detects Xiaomi/HyperOS, Samsung, Oppo, Vivo, OnePlus).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OnboardingWizard(
    onRequestNotifications: () -> Unit,
    onOpenBatterySettings: () -> Unit,
    onOpenOemAutoStart: () -> Unit,
    onComplete: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val nodeId = remember { FurlPayApp.nodeId(context) }
    val strongBox = remember { MtlsKeyStoreManager.isStrongBoxAvailable(context) }

    var step by remember { mutableStateOf(0) }
    var optedIn by remember { mutableStateOf(false) }
    var enrollState by remember { mutableStateOf(EnrollState.IDLE) }

    Scaffold(
        topBar = { TopAppBar(title = { Text("Edge Node Setup (${step + 1}/4)") }) }
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            when (step) {
                0 -> ConsentStep(optedIn) { optedIn = it }
                1 -> IdentityStep(
                    strongBox = strongBox,
                    enrollState = enrollState,
                    onEnroll = {
                        scope.launch {
                            enrollState = EnrollState.RUNNING
                            val result = withContext(Dispatchers.IO) {
                                runCatching {
                                    MtlsKeyStoreManager.ensureDeviceKeyPair(nodeId)
                                    MtlsKeyStoreManager.buildCertificateSigningRequest(nodeId)
                                }
                            }
                            enrollState = if (result.isSuccess) EnrollState.DONE else EnrollState.FAILED
                        }
                    }
                )
                2 -> PermissionsStep(
                    onRequestNotifications = onRequestNotifications,
                    onOpenBatterySettings = onOpenBatterySettings
                )
                3 -> OemStep(detectedOem = NodeProtectionHelper.detectOem(), onOpenOemAutoStart = onOpenOemAutoStart)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)
            ) {
                if (step > 0) {
                    OutlinedButton(onClick = { step-- }) { Text("Back") }
                }
                val canAdvance = when (step) {
                    0 -> optedIn
                    1 -> enrollState == EnrollState.DONE
                    else -> true
                }
                Button(
                    enabled = canAdvance,
                    onClick = {
                        if (step < 3) step++ else onComplete()
                    }
                ) {
                    Text(if (step < 3) "Continue" else "Finish & Start Node")
                }
            }
        }
    }
}

@Composable
private fun ConsentStep(optedIn: Boolean, onOptIn: (Boolean) -> Unit) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Role & Ledger Boundary", style = MaterialTheme.typography.titleMedium)
            Text(
                "Your phone helps serve cached FurlPay pages and relays traffic when your PC is offline. " +
                    "Your funds, signing keys, and the authoritative ledger stay protected in the Cloud.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("I opt in as a secondary edge node")
                Switch(checked = optedIn, onCheckedChange = onOptIn)
            }
        }
    }
}

@Composable
private fun IdentityStep(strongBox: Boolean, enrollState: EnrollState, onEnroll: () -> Unit) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Hardware Identity", style = MaterialTheme.typography.titleMedium)
            Text(
                if (strongBox) "StrongBox secure element detected — an EC P-256 key will be provisioned in the dedicated HSM."
                else "No StrongBox on this device — falling back to the hardware-backed TEE key store.",
                style = MaterialTheme.typography.bodyMedium
            )
            when (enrollState) {
                EnrollState.IDLE -> OutlinedButton(onClick = onEnroll) { Text("Enroll Secure Identity") }
                EnrollState.RUNNING -> {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    Text("Generating EC-256 key → building PKCS#10 CSR…", style = MaterialTheme.typography.bodySmall)
                }
                EnrollState.DONE -> Text("mTLS identity enrolled and CSR generated.", style = MaterialTheme.typography.bodyMedium)
                EnrollState.FAILED -> Text("Enrollment failed. Tap to retry.", style = MaterialTheme.typography.bodyMedium)
            }
        }
    }
}

@Composable
private fun PermissionsStep(
    onRequestNotifications: () -> Unit,
    onOpenBatterySettings: () -> Unit
) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Notifications & Battery", style = MaterialTheme.typography.titleMedium)
            Text(
                "Notifications must be granted before the foreground service starts. \"Unrestricted Battery\" " +
                    "keeps the failover tunnel responsive without heavy CPU polling.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = onRequestNotifications) { Text("Allow Notifications") }
                OutlinedButton(onClick = onOpenBatterySettings) { Text("Battery Settings") }
            }
        }
    }
}

@Composable
private fun OemStep(detectedOem: String, onOpenOemAutoStart: () -> Unit) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Device AutoStart ($detectedOem)", style = MaterialTheme.typography.titleMedium)
            Text(
                "1. Open your device AutoStart / background settings.\n" +
                    "2. Enable \"Autostart\" and set battery usage to \"Unrestricted\" for FurlPay.",
                style = MaterialTheme.typography.bodyMedium
            )
            OutlinedButton(onClick = onOpenOemAutoStart) { Text("Open Device AutoStart Settings") }
        }
    }
}
