package com.mobilecloud.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.Inventory2
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import com.mobilecloud.ui.theme.AppFonts
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilecloud.ui.components.GlowCard
import com.mobilecloud.ui.components.IconBadge
import com.mobilecloud.ui.components.KVRow
import com.mobilecloud.ui.components.SectionLabel
import com.mobilecloud.ui.theme.Aurora

/**
 * PoR Oracle — Aurora edition (reference 7): DEGRADED banner, gold
 * VERIFICATION STATUS card with honest MISSING rows, specimen balance sheet
 * (sources A & B), Soroban attestation block. Honesty contract unchanged:
 * no reconciliation daemon ⇒ no verified ratio is claimed, ever.
 */
@Composable
fun ProofOfReserveScreen() {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Aurora.Bg)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(top = 14.dp, bottom = 96.dp),
    ) {
        ScreenHeader(
            title = "PoR Oracle",
            subtitle = "FurlPay proof-of-reserve",
            badge = "UNVERIFIED",
            badgeColor = Aurora.Amber,
            icon = Icons.Filled.CloudUpload,
        )

        Spacer(Modifier.height(12.dp))

        // ---- DEGRADED banner (ref7, red) ----
        GlowCard(Modifier.fillMaxWidth(), glow = Aurora.Red.copy(alpha = 0.45f), corner = 14.dp) {
            Column(Modifier.padding(14.dp)) {
                Row {
                    Text("MODE: ", color = Aurora.TextLow, fontSize = 12.sp, fontWeight = FontWeight.Bold, fontFamily = AppFonts.Mono)
                    Text("DEGRADED", color = Aurora.Red, fontSize = 12.sp, fontWeight = FontWeight.Bold, fontFamily = AppFonts.Mono)
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    "No attestation is loaded on this screen. Nothing below is a reserve figure.",
                    color = Aurora.TextMid, fontSize = 11.5.sp, lineHeight = 16.sp,
                )
            }
        }

        Spacer(Modifier.height(13.dp))

        // ---- Verification status (gold heading, MISSING rows) ----
        GlowCard(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp)) {
                SectionLabel("VERIFICATION STATUS", color = Aurora.Gold)
                Spacer(Modifier.height(10.dp))
                listOf(
                    "Custodian identity & ownership evidence",
                    "Liability completeness across chains",
                    "Documented token↔share conversion",
                    "Common valuation currency & timestamps",
                    "Independent attestation payload",
                ).forEach { label -> MissingRow(label) }
                Spacer(Modifier.height(10.dp))
                Box(
                    Modifier
                        .fillMaxWidth()
                        .background(Aurora.CardWell, RoundedCornerShape(10.dp))
                        .padding(10.dp)
                ) {
                    Text(
                        "Coverage ratio = verified eligible reserve value ÷ total outstanding liability value × 100. Both sides must share a valuation currency and a documented conversion — until then any % BACKED figure would be fabricated.",
                        color = Aurora.TextLow, fontSize = 10.5.sp, lineHeight = 15.sp,
                    )
                }
            }
        }

    }
}

@Composable
private fun MissingRow(label: String) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = Aurora.TextMid, fontSize = 13.sp)
        Text("MISSING", color = Aurora.Red, fontSize = 12.sp, fontWeight = FontWeight.Bold, fontFamily = AppFonts.Mono)
    }
}

@Composable
private fun ScreenHeader(
    title: String,
    subtitle: String,
    badge: String,
    badgeColor: androidx.compose.ui.graphics.Color,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
) {
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column {
            Text(title, color = Aurora.TextHi, fontSize = 22.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.4).sp)
            Text(subtitle, color = Aurora.TextMid, fontSize = 11.sp)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                badge,
                color = badgeColor,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = 0.6.sp,
                modifier = Modifier
                    .background(badgeColor.copy(alpha = 0.12f), RoundedCornerShape(6.dp))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            )
            Spacer(Modifier.width(8.dp))
            IconBadge(icon, badgeColor, size = 32.dp, iconSize = 16.dp)
        }
    }
}
