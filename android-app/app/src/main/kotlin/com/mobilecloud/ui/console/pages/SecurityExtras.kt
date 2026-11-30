package com.mobilecloud.ui.console.pages

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mobilecloud.auth.PasskeyManager
import com.mobilecloud.console.ConsoleStore
import com.mobilecloud.ui.console.BtnKind
import com.mobilecloud.ui.console.CButton
import com.mobilecloud.ui.console.CField
import com.mobilecloud.ui.console.CPanel
import com.mobilecloud.ui.console.Hint
import com.mobilecloud.ui.console.jobj
import com.mobilecloud.ui.theme.AppFonts
import com.mobilecloud.ui.theme.Aurora
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Passkey and two-factor management for the phone, driven by the same server
 * APIs as the web Settings page. The private passkey key never leaves the
 * device's Credential Manager; the TOTP secret is stored sealed on the server.
 */

internal fun findFragmentActivityCompat(context: android.content.Context): androidx.fragment.app.FragmentActivity? {
    var current: android.content.Context = context
    while (current is android.content.ContextWrapper) {
        if (current is androidx.fragment.app.FragmentActivity) return current
        current = current.baseContext
    }
    return current as? androidx.fragment.app.FragmentActivity
}

@Composable
fun PasskeySetupPanel(store: ConsoleStore) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }

    CPanel(
        title = "Passkeys on this phone",
        subtitle = "Create a passkey with this device's fingerprint, face, or PIN, then sign in without a password.",
    ) {
        message?.let {
            Hint(it)
            Spacer(Modifier.height(6.dp))
        }
        CButton(
            text = if (busy) "Waiting for biometrics…" else "Create a passkey on this phone",
            onClick = {
                val activity = findFragmentActivityCompat(context)
                if (activity == null) {
                    failed = true
                    message = "Passkeys need a hardware-backed window. Restart the app and try again."
                    return@CButton
                }
                busy = true
                message = null
                scope.launch {
                    try {
                        when (val result = PasskeyManager.register(activity, store.client)) {
                            is PasskeyManager.Result.Success -> {
                                message = "Passkey created. You can now sign in with your fingerprint, face, or PIN."
                                failed = false
                            }
                            is PasskeyManager.Result.Error -> { message = result.message; failed = true }
                            PasskeyManager.Result.Cancelled -> { message = "Passkey creation was cancelled."; failed = false }
                            PasskeyManager.Result.NoCredential -> { message = "No credential was offered by this device."; failed = true }
                        }
                        store.refresh()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Exception) {
                        message = failure.message ?: "The passkey request could not be completed."
                        failed = true
                    } finally {
                        busy = false
                    }
                }
            },
            loading = busy,
            enabled = !busy,
        )
        Text(
            "Store at least two passkeys on separate devices so losing one does not lock you out. Removing the last passkey is blocked when the account has no password fallback.",
            color = Aurora.TextMid, fontSize = 11.sp,
        )
    }
}

@Composable
fun TotpSetupPanel(store: ConsoleStore) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var status by remember { mutableStateOf<org.json.JSONObject?>(null) }
    var password by remember { mutableStateOf("") }
    var label by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var enrollment by remember { mutableStateOf<org.json.JSONObject?>(null) }
    var recoveryCodes by remember { mutableStateOf<List<String>>(emptyList()) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var failed by remember { mutableStateOf(false) }

    suspend fun loadStatus() {
        status = store.call("auth/totp/status", null, "GET")
    }

    LaunchedEffect(Unit) {
        try { loadStatus() } catch (_: Exception) { }
    }

    CPanel(
        title = "Two-factor authentication",
        subtitle = "Require a rotating six-digit code from any standard authenticator app after your password.",
    ) {
        val enabled = status?.optBoolean("enabled") == true
        val pending = status?.optBoolean("pending") == true
        Hint(
            when {
                enabled -> {
                    val remaining = status?.optInt("recoveryRemaining", 0) ?: 0
                    "Enabled" +
                        (status?.optString("label")?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: "") +
                        " · $remaining unused recovery code${if (remaining == 1) "" else "s"}."
                }
                pending -> "An enrollment was started but not confirmed. Finish it below or restart."
                else -> "Disabled. Password-only sign-in is active."
            }
        )
        Spacer(Modifier.height(8.dp))

        if (!enabled) {
            CField("Account password", password, { password = it }, placeholder = "Confirm your password", password = true)
            Spacer(Modifier.height(6.dp))
            CField("Authenticator label", label, { label = it }, placeholder = "My phone (optional)")
            CButton(
                text = if (busy) "Working…" else if (enrollment == null) "Set up authenticator" else "Restart setup",
                onClick = {
                    if (busy) return@CButton
                    busy = true
                    message = null
                    scope.launch {
                        try {
                            enrollment = store.call(
                                "auth/totp/enroll",
                                jobj("password" to password, "label" to label.trim()),
                            )
                            failed = false
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (failure: Exception) {
                            message = failure.message ?: "The request could not be completed."
                            failed = true
                        } finally {
                            busy = false
                        }
                    }
                },
                loading = busy,
                enabled = !busy,
            )
            message?.let { Hint(it) }

            enrollment?.let { enroll ->
                val uri = enroll.optString("uri")
                val secret = enroll.optString("secret")
                Spacer(Modifier.height(8.dp))
                Text("1. Open your authenticator app and add an account:", color = Aurora.TextMid, fontSize = 12.sp)
                CButton(
                    text = "Open authenticator with this account",
                    onClick = {
                        // The URI contains the shared TOTP secret. Only a
                        // canonical otpauth/totp URI may leave the app.
                        if (!uri.startsWith("otpauth://totp/")) {
                            message = "The server returned an invalid authenticator link."
                            failed = true
                        } else {
                            try {
                                context.startActivity(
                                    android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(uri))
                                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
                                )
                            } catch (_: Exception) {
                                message = "No authenticator app handles otpauth links - enter the secret manually below."
                                failed = true
                            }
                        }
                    },
                    },
                    kind = BtnKind.GHOST,
                    enabled = !busy,
                )
                Text("2. Or enter this secret manually:", color = Aurora.TextMid, fontSize = 12.sp)
                Text(
                    secret.chunked(4).joinToString(" "),
                    color = Aurora.TextHi, fontSize = 13.sp, fontFamily = AppFonts.Mono,
                )
                Spacer(Modifier.height(8.dp))
                Text("3. Enter the six-digit code it shows:", color = Aurora.TextMid, fontSize = 12.sp)
                CField("Verification code", code, { code = it.filter { ch -> ch.isDigit() } }, placeholder = "123456")
                CButton(
                    text = if (busy) "Verifying…" else "Verify and enable",
                    onClick = {
                        if (busy) return@CButton
                        busy = true
                        message = null
                        scope.launch {
                            try {
                                val result = store.call("auth/totp/confirm", jobj("code" to code.trim()))
                                val array = result.optJSONArray("recoveryCodes")
                                recoveryCodes = if (array != null) (0 until array.length()).map { array.optString(it) } else emptyList()
                                enrollment = null
                                password = ""
                                code = ""
                                message = "Two-factor authentication is enabled. Save the recovery codes now."
                                failed = false
                                loadStatus()
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (failure: Exception) {
                                message = failure.message ?: "The code was not accepted."
                                failed = true
                            } finally {
                                busy = false
                            }
                        }
                    },
                    loading = busy,
                    enabled = !busy && code.length == 6,
                )
            }

            if (recoveryCodes.isNotEmpty()) {
                Text("Recovery codes — shown once, each works once:", color = Aurora.TextHi, fontSize = 12.sp)
                recoveryCodes.forEach { entry ->
                    Text(entry, color = Aurora.TextMid, fontSize = 13.sp, fontFamily = AppFonts.Mono)
                }
                CButton(
                    text = "Done — I saved them",
                    onClick = { recoveryCodes = emptyList() },
                    kind = BtnKind.GHOST,
                )
            }
        }

        if (enabled) {
            CField("Account password", password, { password = it }, placeholder = "Confirm your password", password = true)
            Spacer(Modifier.height(6.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CButton(
                    text = if (busy) "Working…" else "Regenerate recovery codes",
                    onClick = {
                        if (busy) return@CButton
                        busy = true
                        message = null
                        scope.launch {
                            try {
                                val result = store.call("auth/totp/recovery/regenerate", jobj("password" to password))
                                val array = result.optJSONArray("recoveryCodes")
                                recoveryCodes = if (array != null) (0 until array.length()).map { array.optString(it) } else emptyList()
                                message = null
                                failed = false
                                loadStatus()
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (failure: Exception) {
                                message = failure.message ?: "The request could not be completed."
                                failed = true
                            } finally {
                                busy = false
                            }
                        }
                    },
                    kind = BtnKind.GHOST,
                    enabled = !busy,
                )
                CButton(
                    text = "Disable 2FA",
                    onClick = {
                        if (busy) return@CButton
                        busy = true
                        message = null
                        scope.launch {
                            try {
                                store.call("auth/totp/disable", jobj("password" to password))
                                password = ""
                                message = "Two-factor authentication disabled."
                                failed = false
                                loadStatus()
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (failure: Exception) {
                                message = failure.message ?: "The request could not be completed."
                                failed = true
                            } finally {
                                busy = false
                            }
                        }
                    },
                    kind = BtnKind.GHOST,
                    enabled = !busy,
                )
            }
            message?.let { Hint(it) }
        }
    }
}
