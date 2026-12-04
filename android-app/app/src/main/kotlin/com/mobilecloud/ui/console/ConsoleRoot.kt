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

private enum class AuthFlowMode(val label: String) {
    SIGN_IN("Sign in"),
    REGISTER("Register"),
    VERIFY("Verify"),
    RESET("Reset"),
}

@Composable
fun ConsoleLogin(store: ConsoleStore) {
    val scope = rememberCoroutineScope()
    val activity = LocalContext.current.findFragmentActivity()
    var mode by remember { mutableStateOf(AuthFlowMode.SIGN_IN) }
    var url by remember { mutableStateOf(store.baseUrl) }
    var name by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var otpCode by remember { mutableStateOf("") }
    var resetSent by remember { mutableStateOf(false) }
    var showPassword by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<String?>(null) }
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
        notice = null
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

    fun submitPasskey(origin: ConsoleOrigin) {
        if (pending) return
        val hostActivity = activity ?: run {
            error = "Passkey sign-in requires an interactive activity window."
            return
        }
        pending = true
        error = null
        notice = null
        scope.launch {
            try {
                store.loginWithPasskey(hostActivity, origin, email.trim().takeIf { it.isNotEmpty() })
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = ConsoleStore.safeError(failure, "Passkey sign-in failed.")
            } finally {
                pending = false
            }
        }
    }

    fun submitSecondaryFlow(origin: ConsoleOrigin) {
        if (pending) return
        pending = true
        error = null
        notice = null
        scope.launch {
            try {
                when (mode) {
                    AuthFlowMode.REGISTER -> {
                        val res = store.registerAccount(origin, name, email, password, confirmPassword)
                        password = ""
                        confirmPassword = ""
                        notice = res.optString("message").ifEmpty { "Account created. Enter the verification code sent to your email." }
                        mode = AuthFlowMode.VERIFY
                    }
                    AuthFlowMode.VERIFY -> {
                        val res = store.verifyEmail(origin, email, otpCode)
                        otpCode = ""
                        notice = res.optString("message").ifEmpty { "Email verified. You can now sign in." }
                        mode = AuthFlowMode.SIGN_IN
                    }
                    AuthFlowMode.RESET -> {
                        if (!resetSent) {
                            val res = store.forgotPassword(origin, email)
                            notice = res.optString("message").ifEmpty { "If the account exists, a reset code has been sent." }
                            resetSent = true
                        } else {
                            val res = store.resetPassword(origin, email, otpCode, password, confirmPassword)
                            otpCode = ""
                            password = ""
                            confirmPassword = ""
                            resetSent = false
                            notice = res.optString("message").ifEmpty { "Password updated. Sign in with your new password." }
                            mode = AuthFlowMode.SIGN_IN
                        }
                    }
                    AuthFlowMode.SIGN_IN -> Unit
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = ConsoleStore.safeError(failure, "Could not complete request.")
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
            if (twoFactorPendingId == null) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    AuthFlowMode.entries.forEach { tab ->
                        val active = mode == tab
                        Text(
                            tab.label,
                            color = if (active) Aurora.TextHi else Aurora.TextMid,
                            fontSize = 11.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .background(if (active) Aurora.Accent.copy(alpha = 0.16f) else Aurora.CardAlt)
                                .border(1.dp, if (active) Aurora.Accent else Aurora.Border, RoundedCornerShape(8.dp))
                                .clickable {
                                    mode = tab
                                    error = null
                                    notice = null
                                }
                                .padding(horizontal = 9.dp, vertical = 6.dp),
                        )
                    }
                }
                Spacer(Modifier.height(14.dp))
            }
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
                CField("Console HTTPS address", url, { url = it }, placeholder = "https://console.example.com", mono = true)
                Spacer(Modifier.height(10.dp))
                if (mode == AuthFlowMode.REGISTER) {
                    CField("Full name", name, { name = it }, placeholder = "Operator Name")
                    Spacer(Modifier.height(10.dp))
                }
                CField("Email", email, { email = it }, placeholder = "you@example.com")
                if (mode == AuthFlowMode.SIGN_IN || mode == AuthFlowMode.REGISTER || (mode == AuthFlowMode.RESET && resetSent)) {
                    Spacer(Modifier.height(10.dp))
                    CField("Password", password, { password = it }, placeholder = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022", password = !showPassword)
                }
                if (mode == AuthFlowMode.REGISTER || (mode == AuthFlowMode.RESET && resetSent)) {
                    Spacer(Modifier.height(10.dp))
                    CField("Confirm password", confirmPassword, { confirmPassword = it }, placeholder = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022", password = !showPassword)
                }
                if (mode == AuthFlowMode.VERIFY || (mode == AuthFlowMode.RESET && resetSent)) {
                    Spacer(Modifier.height(10.dp))
                    CField("One-time verification code", otpCode, { otpCode = it }, placeholder = "123456")
                }
                Spacer(Modifier.height(4.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    if (mode == AuthFlowMode.VERIFY) {
                        Text(
                            "Resend code",
                            color = Aurora.Accent, fontSize = 11.sp,
                            modifier = Modifier.clickable {
                                val origin = ConsoleOrigin.parse(url)
                                if (origin == null) {
                                    error = ConsoleStore.NO_PLANE
                                } else {
                                    scope.launch {
                                        runCatching { store.resendVerification(origin, email) }
                                            .onSuccess { notice = "If eligible, a fresh code was sent." }
                                            .onFailure { error = ConsoleStore.safeError(it as? Exception ?: Exception(), "Failed to resend code.") }
                                    }
                                }
                            }.padding(4.dp),
                        )
                    } else if (mode == AuthFlowMode.RESET && resetSent) {
                        Text(
                            "Request new code",
                            color = Aurora.Accent, fontSize = 11.sp,
                            modifier = Modifier.clickable { resetSent = false; otpCode = "" }.padding(4.dp),
                        )
                    } else {
                        Spacer(Modifier.height(1.dp))
                    }
                    Text(
                        if (showPassword) "Hide password" else "Show password",
                        color = Aurora.TextMid, fontSize = 11.sp,
                        modifier = Modifier.clickable { showPassword = !showPassword }.padding(4.dp),
                    )
                }
            }

            notice?.let {
                Spacer(Modifier.height(8.dp))
                CNotice(it, Tone.OK)
            }
            (error ?: store.error)?.let {
                Spacer(Modifier.height(8.dp))
                CNotice(it, Tone.BAD)
            }

            Spacer(Modifier.height(14.dp))
            CButton(
                text = when {
                    pending -> "Working\u2026"
                    twoFactorPendingId != null -> "Verify and sign in"
                    mode == AuthFlowMode.REGISTER -> "Create account"
                    mode == AuthFlowMode.VERIFY -> "Verify email"
                    mode == AuthFlowMode.RESET && !resetSent -> "Send reset code"
                    mode == AuthFlowMode.RESET -> "Reset password"
                    else -> "Sign in"
                },
                onClick = {
                    if (twoFactorPendingId != null) {
                        submitTwoFactor()
                    } else {
                        val origin = ConsoleOrigin.parse(url)
                        if (origin == null) {
                            error = ConsoleStore.NO_PLANE
                        } else if (mode == AuthFlowMode.SIGN_IN) {
                            error = null
                            confirmation = origin
                        } else {
                            submitSecondaryFlow(origin)
                        }
                    }
                },
                loading = pending,
                enabled = !pending,
                modifier = Modifier.fillMaxWidth(),
            )
            if (twoFactorPendingId == null && mode == AuthFlowMode.SIGN_IN) {
                Spacer(Modifier.height(8.dp))
                CButton(
                    text = "Sign in with Passkey",
                    onClick = {
                        val origin = ConsoleOrigin.parse(url)
                        if (origin == null) error = ConsoleStore.NO_PLANE
                        else submitPasskey(origin)
                    },
                    kind = BtnKind.GHOST,
                    enabled = !pending,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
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
