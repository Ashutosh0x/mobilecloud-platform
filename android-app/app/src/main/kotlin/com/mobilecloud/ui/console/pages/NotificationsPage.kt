package com.mobilecloud.ui.console.pages

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilecloud.console.ConsoleStore
import com.mobilecloud.console.Notice
import com.mobilecloud.ui.console.CButton
import com.mobilecloud.ui.console.CPanel
import com.mobilecloud.ui.console.PageHead
import com.mobilecloud.ui.theme.Aurora
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * The account's notification feed, backed by the persisted notifications
 * table. Every entry here is a real server event — session creations,
 * passkey changes, 2FA activity, token lifecycle, webhook failures — pulled
 * with the account snapshot and managed through the notification API.
 */

private val noticeTime = SimpleDateFormat("MMM d, HH:mm", Locale.getDefault())

@Composable
fun NotificationsPage(store: ConsoleStore) {
    val snap = store.snapshot ?: return
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    val notices = snap.notifications
    val unread = notices.count { !it.read }

    fun mutate(path: String, method: String) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                store.call(path, null, method)
                store.refresh()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // The snapshot refresh reports the error; keep the row visible.
            } finally {
                busy = false
            }
        }
    }

    PageHead(
        "Notifications",
        "Real events from your account: sign-ins, passkeys, two-factor, tokens, and webhook failures.",
    )
    Spacer(Modifier.height(12.dp))
    CPanel(title = if (unread > 0) "$unread unread" else "All read") {
        if (unread > 0) {
            CButton(text = if (busy) "Working\u2026" else "Mark all read", onClick = { mutate("notifications/read-all", "PATCH") }, enabled = !busy)
            Spacer(Modifier.height(8.dp))
        }
        if (notices.isEmpty()) {
            Text(
                "No notifications yet. Events appear here when your account's security or infrastructure state changes.",
                color = Aurora.TextMid, fontSize = 12.sp,
            )
        }
    }
    Spacer(Modifier.height(12.dp))
    LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        items(notices, key = { it.id }) { notice ->
            NoticeRow(notice, busy, onMarkRead = { mutate("notifications/${notice.id}", "PATCH") }, onDelete = { mutate("notifications/${notice.id}", "DELETE") })
        }
    }
}

@Composable
private fun NoticeRow(notice: Notice, busy: Boolean, onMarkRead: () -> Unit, onDelete: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text(notice.title, color = if (notice.read) Aurora.TextMid else Aurora.TextHi, fontSize = 13.sp, fontWeight = if (notice.read) FontWeight.Normal else FontWeight.Bold)
            Text(noticeTime.format(Date(notice.at)), color = Aurora.TextLow, fontSize = 11.sp)
        }
        Text(notice.message, color = Aurora.TextMid, fontSize = 12.sp)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            if (!notice.read) {
                androidx.compose.material3.TextButton(onClick = onMarkRead, enabled = !busy) { Text("Mark read", color = Aurora.TextMid) }
            }
            androidx.compose.material3.TextButton(onClick = onDelete, enabled = !busy) { Text("Delete", color = Color(0xFFFF5364)) }
        }
        Spacer(Modifier.height(4.dp))
    }
}
