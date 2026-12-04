package com.mobilecloud.ui

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.fragment.app.FragmentActivity
import com.mobilecloud.auth.AuthRequestIntent
import com.mobilecloud.auth.LoginApprovalRequest
import com.mobilecloud.security.AppLockManager
import com.mobilecloud.ui.console.ConsoleRoot
import com.mobilecloud.ui.screens.AppLockScreen
import com.mobilecloud.ui.theme.MobileCloudTheme

/** The console client does not provision a node or request service permissions. */
class MainActivity : FragmentActivity() {
    private var locked by mutableStateOf(false)
    private var approval by mutableStateOf<LoginApprovalRequest?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Tokens, TOTP seeds and sign-in codes are shown in this console; keep
        // them out of screenshots, screen recording and the recents thumbnail.
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        locked = AppLockManager.shouldLock(this)
        approval = readApproval(intent)
        val consolePrefs = getSharedPreferences("mobilecloud_console", MODE_PRIVATE)

        setContent {
            MobileCloudTheme {
                if (locked) {
                    AppLockScreen(activity = this@MainActivity, onUnlocked = {
                        AppLockManager.markUnlocked()
                        locked = false
                    })
                } else {
                    ConsoleRoot(
                        prefs = consolePrefs,
                        approval = approval,
                        onApprovalHandled = { approval = null },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        approval = readApproval(intent)
    }

    private fun readApproval(intent: Intent): LoginApprovalRequest? =
        AuthRequestIntent.read(this, intent) ?: run {
            if (intent.action == Intent.ACTION_VIEW) {
                val data = intent.dataString
                if (data != null && data.startsWith("mobilecloud://login", ignoreCase = true)) {
                    LoginApprovalRequest.parse(data)
                } else null
            } else null
        }

    override fun onStart() {
        super.onStart()
        locked = AppLockManager.shouldLock(this)
    }

    override fun onStop() {
        if (!isChangingConfigurations) AppLockManager.markBackgrounded()
        super.onStop()
    }
}
