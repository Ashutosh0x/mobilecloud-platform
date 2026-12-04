package com.mobilecloud.ui.console.pages

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilecloud.console.ConsoleStore
import com.mobilecloud.security.AppLockManager
import com.mobilecloud.security.HardwareAttestation
import com.mobilecloud.ui.console.CBadge
import com.mobilecloud.ui.console.CEmpty
import com.mobilecloud.ui.console.CPanel
import com.mobilecloud.ui.console.CStat
import com.mobilecloud.ui.console.Hint
import com.mobilecloud.ui.console.PageHead
import com.mobilecloud.ui.console.Tone
import com.mobilecloud.ui.console.ctime
import com.mobilecloud.ui.theme.AppFonts
import com.mobilecloud.ui.theme.Aurora
import kotlinx.coroutines.CancellationException
import org.json.JSONArray
import org.json.JSONObject

/* -------------------------------- GitHub ------------------------------- */

@Composable
fun GitHubPage(store: ConsoleStore) {
    val snap = store.snapshot ?: return
    var runs by remember(store.client) { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember(store.client) { mutableStateOf<String?>(null) }

    LaunchedEffect(store.client, store.realtimeState.lastSyncAt) {
        try {
            val res = store.client.request("deployments/github")
            val arr = res.optJSONArray("runs") ?: JSONArray()
            runs = (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
            error = null
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            error = e.message ?: "GitHub integration unavailable."
        }
    }

    PageHead("GitHub", "Connected repository status and recent GitHub Actions workflow runs reported by this control plane.")
    Spacer(Modifier.height(12.dp))
    val ghCap = snap.capabilities.firstOrNull { it.name.contains("github", ignoreCase = true) }
    CPanel(title = "Connection status") {
        if (ghCap != null) {
            Text(ghCap.name, color = Aurora.TextHi, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(4.dp))
            Text("${ghCap.state} · ${ghCap.detail}", color = Aurora.TextMid, fontSize = 12.sp)
        } else {
            Hint("Link a GitHub App or repository on the console to stream live Actions runs.")
        }
    }
    Spacer(Modifier.height(14.dp))
    CPanel(title = "Recent GitHub Actions runs") {
        error?.let { Hint(it); Spacer(Modifier.height(6.dp)) }
        if (runs.isEmpty()) {
            CEmpty("No GitHub Actions runs reported yet.")
        } else {
            runs.take(15).forEach { r ->
                Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("${r.optString("name")} #${r.optInt("runNumber")}", color = Aurora.TextHi, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Text("${r.optString("branch")} · ${r.optString("sha").take(7)} · ${r.optString("commit")}", color = Aurora.TextMid, fontSize = 11.sp)
                    }
                    val status = r.optString("conclusion").ifBlank { r.optString("status") }
                    CBadge(status, if (status == "success") Tone.OK else if (status == "failure") Tone.BAD else Tone.WARN)
                }
            }
        }
    }
}

/* -------------------------------- Chains ------------------------------- */

@Composable
fun ChainsPage(store: ConsoleStore) {
    val snap = store.snapshot ?: return
    var tradingStatus by remember(store.client) { mutableStateOf<JSONObject?>(null) }

    LaunchedEffect(store.client, store.realtimeState.lastSyncAt) {
        runCatching { store.client.request("trading/executions") }
            .onSuccess { tradingStatus = it }
    }

    PageHead("Chains", "Stellar/Soroban, XRPL, and Proof-of-Reserve settlement status reported honestly by the control plane.")
    Spacer(Modifier.height(12.dp))
    CPanel(title = "Settlement readiness") {
        val porTone = if (snap.por.verified) Tone.OK else Tone.WARN
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Soroban Proof of Reserve", color = Aurora.TextHi, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Text(snap.por.reason, color = Aurora.TextMid, fontSize = 11.sp)
            }
            CBadge(snap.por.status, porTone)
        }
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Stellar Trading Engine", color = Aurora.TextHi, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Text(tradingStatus?.optString("note") ?: "Checking trading execution engine…", color = Aurora.TextMid, fontSize = 11.sp)
            }
            val cfg = tradingStatus?.optBoolean("configured") == true
            CBadge(if (cfg) "Configured" else "Unconfigured", if (cfg) Tone.OK else Tone.NEUTRAL)
        }
    }
}

/* ------------------------------- Reserve ------------------------------- */

@Composable
fun ReservePage(store: ConsoleStore) {
    val snap = store.snapshot ?: return
    PageHead("Proof of Reserve", "Quorum and attestation verification status retrieved from the server PoR snapshot.")
    Spacer(Modifier.height(12.dp))
    CPanel(title = "Attestation quorum") {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("PoR Verification", color = Aurora.TextHi, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(4.dp))
                Text(snap.por.reason, color = Aurora.TextMid, fontSize = 12.sp)
            }
            CBadge(if (snap.por.verified) "Verified" else "Unverified", if (snap.por.verified) Tone.OK else Tone.WARN)
        }
        Spacer(Modifier.height(10.dp))
        Text("Status: ${snap.por.status}", color = Aurora.TextLow, fontSize = 12.sp, fontFamily = AppFonts.Mono)
    }
    Spacer(Modifier.height(12.dp))
    com.mobilecloud.ui.screens.ProofOfReserveScreen()
}

/* ----------------------------- Security Hub ---------------------------- */

@Composable
fun SecurityHubPage(store: ConsoleStore, onNavigate: (String) -> Unit) {
    val snap = store.snapshot ?: return
    val context = LocalContext.current
    var keystore by remember { mutableStateOf(HardwareAttestation.Result("…", "-", "-", "probing…")) }
    LaunchedEffect(Unit) { keystore = HardwareAttestation.ensureIdentityKey() }

    PageHead("Security", "Device hardware Keystore attestation, app lock, firewall, and session posture.")
    Spacer(Modifier.height(12.dp))
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(Modifier.weight(1f)) {
            CStat("Firewall rules", snap.firewall.rules.count { it.enabled == 1 }.toString(), hint = "Active rules")
        }
        Column(Modifier.weight(1f)) {
            CStat("Sessions", snap.sessions.size.toString(), hint = "Active sessions")
        }
    }
    Spacer(Modifier.height(12.dp))
    CPanel(title = "Device hardware attestation") {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Anchor Keystore", color = Aurora.TextHi, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Text(keystore.detail, color = Aurora.TextMid, fontSize = 11.sp)
            }
            val tone = when (keystore.securityLevel) {
                "STRONGBOX", "TEE", "HARDWARE_BACKED" -> Tone.OK
                "SOFTWARE", "SOFTWARE_REJECTED", "ERROR" -> Tone.BAD
                else -> Tone.WARN
            }
            CBadge(keystore.securityLevel, tone)
        }
        Spacer(Modifier.height(8.dp))
        Text("App Lock: ${if (AppLockManager.isEnabled(context)) "Enabled" else "Disabled"}", color = Aurora.TextLow, fontSize = 12.sp, fontFamily = AppFonts.Mono)
    }
    Spacer(Modifier.height(12.dp))
    PasskeySetupPanel(store)
    Spacer(Modifier.height(12.dp))
    CPanel(title = "Security links") {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            com.mobilecloud.ui.console.CButton("Firewall", onClick = { onNavigate("/firewall") }, kind = com.mobilecloud.ui.console.BtnKind.GHOST, compact = true)
            com.mobilecloud.ui.console.CButton("Link device", onClick = { onNavigate("/device") }, kind = com.mobilecloud.ui.console.BtnKind.GHOST, compact = true)
            com.mobilecloud.ui.console.CButton("Settings", onClick = { onNavigate("/settings") }, kind = com.mobilecloud.ui.console.BtnKind.GHOST, compact = true)
        }
    }
}

/* --------------------------------- Mesh -------------------------------- */

@Composable
fun MeshPage(store: ConsoleStore) {
    val regions = store.globalOperations?.regions.orEmpty()
    PageHead("Mesh", "Live control-plane region endpoints paired with local tunnel status.")
    Spacer(Modifier.height(12.dp))
    CPanel(title = "Control-plane POP endpoints") {
        if (regions.isEmpty()) {
            CEmpty("No POP endpoints registered in ecosystem.")
        } else {
            regions.forEach { r ->
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("${r.name} (${r.regionId})", color = Aurora.TextHi, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                        Text("${r.country ?: "-"} / ${r.continent ?: "-"} · checked ${r.checkedAt?.let { ctime(it) } ?: "never"}", color = Aurora.TextMid, fontSize = 11.sp)
                    }
                    val tone = when (r.healthy) {
                        true -> Tone.OK
                        false -> Tone.BAD
                        null -> Tone.NEUTRAL
                    }
                    CBadge(if (r.healthy == true) "${r.latencyMs ?: 0}ms" else if (r.healthy == false) "Down" else "Unprobed", tone)
                }
            }
        }
    }
    Spacer(Modifier.height(12.dp))
    com.mobilecloud.ui.screens.MeshScreen()
}
