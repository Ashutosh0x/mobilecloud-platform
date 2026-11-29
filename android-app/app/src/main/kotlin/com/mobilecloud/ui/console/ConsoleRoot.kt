package com.mobilecloud.ui.console

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.fragment.app.FragmentActivity
import com.mobilecloud.auth.LoginApprovalRequest
import com.mobilecloud.console.ConsoleOrigin
import com.mobilecloud.console.ConsoleStatus
import com.mobilecloud.console.ConsoleStore
import com.mobilecloud.console.TwoFactorRequired
import com.mobilecloud.ui.auth.LoginApprovalScreen
import com.mobilecloud.ui.theme.Aurora
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Web-parity console entry point. Renders the login card until a session
 * exists, then the [ConsoleShell]. Mirrors `app/login/page.tsx` +
 * `components/Shell.tsx` combined into one mobile flow.
 */
@Composable
fun ConsoleRoot(
    prefs: SharedPreferences? = null,
    approval: LoginApprovalRequest? = null,
    onApprovalHandled: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current.applicationContext
    val store = remember(prefs, context) { ConsoleStore(scope, prefs, context) }
    val activity = LocalContext.current.findFragmentActivity()
    var activeApproval by remember(approval) { mutableStateOf(approval) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(store, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> store.start()
                Lifecycle.Event.ON_STOP -> store.pause()
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            store.pause()
        }
    }
    DisposableEffect(store) { onDispose { store.stop() } }

    when {
        store.status == ConsoleStatus.LOADING -> LoadingSplash()
        store.snapshot == null -> ConsoleLogin(store)
        activeApproval != null && activity != null -> LoginApprovalScreen(
            request = activeApproval!!,
            onApproved = {
                activeApproval = null
                onApprovalHandled()
            },
            onDenied = {
                activeApproval = null
                onApprovalHandled()
            },
            activity = activity,
            client = store.client,
        )
        else -> key(store.client) { ConsoleShell(store) }
    }
}

/** The approval screen needs a FragmentActivity for BiometricPrompt. */
private fun Context.findFragmentActivity(): FragmentActivity? {
    var current: Context = this
    while (current is ContextWrapper) {
        if (current is FragmentActivity) return current
        current = current.baseContext
    }
    return current as? FragmentActivity
}

@Composable
fun ConsoleLogin(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    var url by remember { mutableStateOf(store.baseUrl) }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var pending by remember { mutableStateOf(false) }
    var confirmation by remember { mutableStateOf<ConsoleOrigin?>(null) }
    // Two-factor: the password verified and the server is waiting for the
    // second factor (pendingId) before it will issue a session.
    var twoFactorOrigin by remember { mutableStateOf<ConsoleOrigin?>(null) }
    var twoFactorPendingId by remember { mutableStateOf<String?>(null) }
    var twoFactorCode by remember { mutableStateOf("") }
    var twoFactorIsRecovery by remember { mutableStateOf(false) }

    fun submit(origin: ConsoleOrigin) {
        if (pending) return
        val submittedEmail = email
        val submittedPassword = password
        pending = true
        error = null
        scope.launch {
            try {
                store.login(origin, submittedEmail, submittedPassword)
                password = ""
            } catch (pendingTwoFactor: TwoFactorRequired) {
                password = ""
                twoFactorOrigin = origin
                twoFactorPendingId = pendingTwoFactor.pendingId
                twoFactorCode = ""
                twoFactorIsRecovery = false
                error = null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = ConsoleStore.safeError(failure, "Sign-in could not be verified. Check the server and try again.")
            } finally {
                pending = false
            }
        }
    }

    fun submitTwoFactor() {
        val origin = twoFactorOrigin ?: return
        val pendingId = twoFactorPendingId ?: return
        if (pending) return
        pending = true
        error = null
        scope.launch {
            try {
                store.loginTwoFactor(origin, pendingId, twoFactorCode.trim(), twoFactorIsRecovery)
                twoFactorOrigin = null
                twoFactorPendingId = null
                twoFactorCode = ""
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = ConsoleStore.safeError(failure, "The verification code was not accepted.")
            } finally {
                pending = false
            }
        }
    }

    confirmation?.let { origin ->
        AlertDialog(
            onDismissRequest = { confirmation = null },
            title = { Text("Confirm sign-in server") },
            text = { Text("Only continue if you intend to send your credentials to ${origin.url}.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmation = null
                    submit(origin)
                }) { Text("Continue") }
            },
            dismissButton = { TextButton(onClick = { confirmation = null }) { Text("Cancel") } },
        )
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(Aurora.Bg)
            .verticalScroll(rememberScrollState())
            .padding(top = WindowInsets.statusBars.asPaddingValues().calculateTopPadding())
            .padding(horizontal = 18.dp, vertical = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.height(30.dp))
        LogoMark(48.dp)
        Spacer(Modifier.height(14.dp))
        Text("MobileCloud", color = Aurora.TextHi, fontSize = 22.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.4).sp)
        Spacer(Modifier.height(4.dp))
        Text("Build. Ship. Scale.", color = Aurora.TextMid, fontSize = 12.sp)
        Spacer(Modifier.height(22.dp))

        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(14.dp))
                .background(Aurora.Card)
                .border(1.dp, Aurora.Border, RoundedCornerShape(14.dp))
                .padding(18.dp),
        ) {
            if (twoFactorPendingId != null) {
                Text(
                    "Two-factor authentication is active. Enter a code from your authenticator app, or a recovery code.",
                    color = Aurora.TextMid, fontSize = 12.sp,
                )
                Spacer(Modifier.height(14.dp))
                CField(
                    if (twoFactorIsRecovery) "Recovery code" else "Verification code",
                    twoFactorCode,
                    { twoFactorCode = it },
                    placeholder = if (twoFactorIsRecovery) "ABCDE-FGHIJ" else "123456",
                )
                Spacer(Modifier.height(4.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Text(
                        if (twoFactorIsRecovery) "Use an authenticator code" else "Use a recovery code",
                        color = Aurora.TextMid, fontSize = 11.sp,
                        modifier = Modifier.clickable { twoFactorIsRecovery = !twoFactorIsRecovery; twoFactorCode = "" }.padding(4.dp),
                    )
                }
            } else {
                Text(
                    "Sign in with an account provisioned by your MobileCloud operator.",
                    color = Aurora.TextMid, fontSize = 12.sp,
                )
                Spacer(Modifier.height(14.dp))
                CField("Console HTTPS address", url, { url = it }, placeholder = "https://console.example.com", mono = true)
                Spacer(Modifier.height(10.dp))
                CField("Email", email, { email = it }, placeholder = "you@example.com")
                Spacer(Modifier.height(10.dp))
                CField("Password", password, { password = it }, placeholder = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022", password = !showPassword)
                Spacer(Modifier.height(4.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Text(
                        if (showPassword) "Hide password" else "Show password",
                        color = Aurora.TextMid, fontSize = 11.sp,
                        modifier = Modifier.clickable { showPassword = !showPassword }.padding(4.dp),
                    )
                }
            }

            (error ?: store.error)?.let {
                Spacer(Modifier.height(8.dp))
                CNotice(it, Tone.BAD)
            }

            Spacer(Modifier.height(14.dp))
            CButton(
                text = if (pending) "Signing in\u2026" else if (twoFactorPendingId != null) "Verify and sign in" else "Sign in",
                onClick = {
                    if (twoFactorPendingId != null) {
                        submitTwoFactor()
                    } else {
                        val origin = ConsoleOrigin.parse(url)
                        error = if (origin == null) ConsoleStore.NO_PLANE else null
                        confirmation = origin
                    }
                },
                loading = pending,
                enabled = !pending,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        Spacer(Modifier.height(16.dp))
        Text("or", color = Aurora.TextLow, fontSize = 11.sp)
        Spacer(Modifier.height(10.dp))
        Column(Modifier.fillMaxWidth()) {
            Text(
                "Show a QR code on the dashboard's Device page, then scan it here to sign this phone in without typing a password.",
                color = Aurora.TextMid, fontSize = 12.sp,
            )
            Spacer(Modifier.height(10.dp))
            ScanToLinkButton(store, label = "Sign in with a QR code")
        }

        Spacer(Modifier.height(18.dp))
        Text("MobileCloud • Build. Ship. Scale.", color = Aurora.TextLow, fontSize = 11.sp)
    }
}
