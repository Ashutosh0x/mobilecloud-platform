package com.mobilecloud.security

import android.content.Context
import android.os.SystemClock

/** Device-local UI privacy gate. It does not authorize keys or API requests. */
object AppLockManager {
    private const val LEGACY_PREFS = "app_lock"
    private const val PREFS = "app_lock_vault"
    private const val KEY_ENABLED = "enabled"
    private const val AUTO_LOCK_TIMEOUT_MS = 60_000L

    // In-memory only: an enabled app lock always prompts after process death.
    // A new authentication, not another brief foreground visit, resets grace.
    private var authenticated = false
    private var graceDeadlineMs: Long? = null

    fun isEnabled(context: Context): Boolean {
        val sealed = SecureVault.getString(context, PREFS, KEY_ENABLED)
        if (sealed != null) return sealed == "1"
        val legacy = context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)
        if (legacy.contains(KEY_ENABLED)) {
            val value = legacy.getBoolean(KEY_ENABLED, false)
            SecureVault.putString(context, PREFS, KEY_ENABLED, if (value) "1" else "0")
            legacy.edit().clear().apply()
            return value
        }
        return false
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        authenticated = false
        graceDeadlineMs = null
        SecureVault.putString(context, PREFS, KEY_ENABLED, if (enabled) "1" else "0")
        context.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).edit().clear().apply()
    }

    fun markBackgrounded() {
        if (authenticated && graceDeadlineMs == null) {
            graceDeadlineMs = SystemClock.elapsedRealtime() + AUTO_LOCK_TIMEOUT_MS
        }
    }

    fun markUnlocked() {
        authenticated = true
        graceDeadlineMs = null
    }

    fun shouldLock(context: Context): Boolean {
        if (!isEnabled(context)) return false
        val deadline = graceDeadlineMs
        if (deadline != null && SystemClock.elapsedRealtime() >= deadline) authenticated = false
        return !authenticated
    }
}
