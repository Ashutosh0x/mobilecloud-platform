package com.mobilecloud.ui.console.pages

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilecloud.console.ConsoleStore
import com.mobilecloud.ui.console.CBadge
import com.mobilecloud.ui.console.CEmpty
import com.mobilecloud.ui.console.CPanel
import com.mobilecloud.ui.console.PageHead
import com.mobilecloud.ui.console.Tone
import com.mobilecloud.ui.theme.AppFonts
import com.mobilecloud.ui.theme.Aurora
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * The Stellar execution status.
 *
 * It is a **read-only** view of the trading engine's own database, reached
 * through the same authenticated console API the web console uses. The phone
 * holds no signing key, sends no payment and cannot change the engine's
 * network: it asks the control plane for a status and shows what the engine
 * recorded.
 *
 * The distinction the screen has to keep is the one the engine keeps: a
 * transaction hash is not a confirmation. Only the `confirmed` phase means an
 * independent read showed the transaction in a ledger, and the phase is shown
 * as it is.
 */

/** The engine's phase → a human label and a badge tone. */
fun executionPhaseLabel(phase: String): String = when (phase) {
    "created" -> "Created"
    "authorized" -> "Authorized"
    "validated" -> "Validated"
    "reserved" -> "Reserved"
    "signed" -> "Signed, not submitted"
    "submitting" -> "Submitting — outcome unknown"
    "submitted" -> "Submitted"
    "unknown" -> "Outcome unknown"
    "pending" -> "Pending confirmation"
    "confirmed" -> "Confirmed in a ledger"
    "unconfirmed" -> "Not confirmed — polling stopped"
    "needs-resign" -> "Rejected — may be signed again"
    "paper" -> "Paper record"
    "failed" -> "Failed"
    else -> phase
}

fun executionPhaseTone(phase: String): Tone = when (phase) {
    "confirmed" -> Tone.OK
    "paper" -> Tone.NEUTRAL
    "failed" -> Tone.BAD
    "unconfirmed", "unknown", "submitting" -> Tone.WARN
    "needs-resign" -> Tone.WARN
    else -> Tone.NEUTRAL
}

@Composable
fun ExecutionsPage(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    var pack by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    fun load() {
        scope.launch {
            try {
                pack = store.call("trading/executions", null, "GET")
                error = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = failure.message
            }
        }
    }
    LaunchedEffect(Unit) { load() }

    Column(Modifier.verticalScroll(rememberScrollState())) {
        PageHead(
            "Executions",
            "Native XLM payments only. This app holds no signing key and cannot submit a payment.",
        )
        Spacer(Modifier.height(12.dp))
        // `error` is a delegated property, so it is read into a local before
        // it is checked — Kotlin cannot smart-cast a delegated property.
        val failure = error
        if (failure != null) {
            Text(failure, color = Aurora.Red, fontSize = 12.sp)
            Spacer(Modifier.height(8.dp))
        }
        CPanel(title = "Engine status") {
            Text(
                pack?.optString("note") ?: "Loading the engine record.",
                color = Aurora.TextMid,
                fontSize = 12.sp,
            )
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CBadge("Mainnet ${pack?.optString("mainnet") ?: "disabled"}", Tone.NEUTRAL)
                CBadge(
                    if (pack?.optBoolean("configured") == true) "Engine connected" else "No engine database",
                    if (pack?.optBoolean("configured") == true) Tone.OK else Tone.NEUTRAL,
                )
            }
        }
        Spacer(Modifier.height(14.dp))

        val records: JSONArray = pack?.optJSONArray("records") ?: JSONArray()
        if (records.length() == 0) {
            CPanel { CEmpty("No stored intent. A paper record is not a transaction, and a missing hash is not a confirmation.") }
        } else {
            for (index in 0 until records.length()) {
                val row = records.getJSONObject(index)
                val phase = row.optString("phase")
                CPanel {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                row.optString("intentId"),
                                color = Aurora.TextHi,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                "${row.optString("network")} · ${row.optString("asset")} · ${row.optLong("amountStroops")} stroops",
                                color = Aurora.TextMid,
                                fontSize = 11.sp,
                            )
                        }
                        CBadge(executionPhaseLabel(phase), executionPhaseTone(phase))
                    }
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "Destination ${row.optString("destination")}",
                        color = Aurora.TextLow,
                        fontSize = 11.sp,
                    )
                    val hash = row.optString("hash")
                    if (hash.isNotEmpty()) {
                        Text(hash, color = Aurora.TextMid, fontSize = 11.sp, fontFamily = AppFonts.Mono)
                    } else {
                        Text("No hash stored — nothing was signed for this intent.", color = Aurora.TextLow, fontSize = 11.sp)
                    }
                    val ledger = row.optLong("ledger", -1L)
                    Text(
                        if (ledger >= 0) "Ledger $ledger" else "Not in a ledger",
                        color = Aurora.TextLow,
                        fontSize = 11.sp,
                    )
                    Text(
                        "Signed ${row.optInt("attempts")}× · read back ${row.optInt("reconcileAttempts")}×",
                        color = Aurora.TextLow,
                        fontSize = 11.sp,
                    )
                    Text(row.optString("reason"), color = Aurora.TextLow, fontSize = 11.sp)
                }
                Spacer(Modifier.height(10.dp))
            }
        }
    }
}
