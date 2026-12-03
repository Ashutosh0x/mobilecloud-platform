package com.furlpay.edge.recovery

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.app.usage.UsageStatsManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings

/**
 * Transparent, user-consented device-protection helpers.
 *
 * This object never defeats OS controls: it only *reads* diagnostics and
 * *resolves* the correct, documented OEM settings screens so the user can grant
 * protection themselves. Unresolvable OEM screens fall back to the standard App
 * Details page rather than poking hidden settings.
 */
object NodeProtectionHelper {

    fun isBatteryUnrestricted(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    /**
     * Prefer the explicit request flow (justified under the app's core
     * functionality / sideloaded fleet policy); callers may fall back to the
     * read-only settings list when the platform rejects the direct request.
     */
    fun requestBatteryExemptionIntent(context: Context): Intent =
        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${context.packageName}")
        }

    fun batteryOptimizationSettingsIntent(): Intent =
        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)

    /**
     * Resolves a safe OEM AutoStart / background-management screen
     * (Xiaomi/HyperOS, Oppo/ColorOS, OnePlus/OxygenOS, Vivo/FuntouchOS,
     * Samsung Device Care), falling back to App Details.
     */
    fun resolveOemAutoStartIntent(context: Context): Intent {
        val candidates = listOf(
            // Xiaomi / HyperOS / MIUI
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            // Oppo / Realme / ColorOS
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            // OnePlus / OxygenOS
            ComponentName("com.oneplus.security", "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity"),
            // Vivo / FuntouchOS
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            // Samsung Device Care
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")
        )

        val pm = context.packageManager
        for (componentName in candidates) {
            val intent = Intent().setComponent(componentName)
            val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.resolveActivity(intent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.resolveActivity(intent, 0)
            }
            if (resolved != null) return intent
        }

        return Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
        }
    }

    fun appDetailsIntent(context: Context): Intent =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", context.packageName, null)
        }

    /** Normalised, display-friendly OEM name for the onboarding wizard. */
    fun detectOem(): String {
        val manufacturer = Build.MANUFACTURER.lowercase()
        return when {
            manufacturer.contains("xiaomi") || manufacturer.contains("redmi") ||
                manufacturer.contains("poco") -> "Xiaomi / HyperOS"
            manufacturer.contains("samsung") -> "Samsung"
            manufacturer.contains("oppo") || manufacturer.contains("realme") -> "Oppo / ColorOS"
            manufacturer.contains("oneplus") -> "OnePlus / OxygenOS"
            manufacturer.contains("vivo") -> "Vivo / FuntouchOS"
            manufacturer.contains("huawei") || manufacturer.contains("honor") -> "Huawei / Honor"
            else -> Build.MANUFACTURER
        }
    }

    /** App Standby bucket (ACTIVE=10, WORKING_SET=20, FREQUENT=30, RARE=40, RESTRICTED=45). */
    fun appStandbyBucket(context: Context): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return -1
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
        return usm.appStandbyBucket
    }

    /** Recent process exit reasons (newest first). Requires API 30+. */
    fun recentExitReasons(context: Context, max: Int = 3): List<ApplicationExitInfo> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        return am.getHistoricalProcessExitReasons(null, 0, max)
    }

    /**
     * Android 17 (API 37+) memory-limiter kills surface as
     * `MemoryLimiter:AnonSwap` in the exit description; Android 15/16 report a
     * `reason` of [ApplicationExitInfo.REASON_LOW_MEMORY].
     */
    fun wasKilledByMemoryLimiter(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
        return recentExitReasons(context).any { info ->
            val description = info.description.orEmpty()
            info.reason == ApplicationExitInfo.REASON_LOW_MEMORY ||
                description.contains("MemoryLimiter", ignoreCase = true) ||
                description.contains("AnonSwap", ignoreCase = true)
        }
    }
}
