package com.furlpay.edge

import android.Manifest
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.furlpay.edge.recovery.NodeProtectionHelper
import com.furlpay.edge.ui.FurlPayRootScreen
import com.furlpay.edge.ui.FurlPayViewModel
import com.furlpay.edge.ui.OnboardingWizard
import com.furlpay.edge.ui.theme.FurlPayTheme

/**
 * Single-activity host. Mandatory edge-to-edge rendering; routes first-run users
 * through the [OnboardingWizard] and everyone else to the adaptive
 * [FurlPayRootScreen].
 */
class MainActivity : ComponentActivity() {

    private lateinit var viewModel: FurlPayViewModel

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            // Surface denial: the edge notification cannot be posted without this,
            // so the user must know the node will be less resilient.
            if (!granted) {
                Toast.makeText(
                    this,
                    R.string.notification_permission_denied,
                    Toast.LENGTH_LONG
                ).show()
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        setContent {
            FurlPayTheme {
                val vm: FurlPayViewModel = viewModel(factory = FurlPayViewModel.Factory(application))
                this@MainActivity.viewModel = vm

                val uiState by vm.uiState.collectAsStateWithLifecycle()
                var onboarded by remember {
                    mutableStateOf(
                        FurlPayApp.nodePrefs(this@MainActivity)
                            .getBoolean(FurlPayApp.KEY_USER_OPTED_IN, false)
                    )
                }

                if (!onboarded) {
                    OnboardingWizard(
                        onRequestNotifications = ::requestNotificationPermission,
                        onOpenBatterySettings = ::openBatterySettings,
                        onOpenOemAutoStart = ::openOemAutoStart,
                        onComplete = {
                            vm.onOnboardingCompleted()
                            onboarded = true
                        }
                    )
                } else {
                    FurlPayRootScreen(
                        uiState = uiState,
                        onToggleEdgeNode = vm::setEdgeNodeEnabled,
                        onTriggerManualSync = vm::triggerManualSync,
                        onQueuePaymentIntent = vm::queuePaymentIntent,
                        onOpenBatterySettings = ::openBatterySettings,
                        onOpenOemAutoStart = ::openOemAutoStart,
                        // Owner controls - the very same actions are also
                        // available from the persistent notification.
                        onStartNode = vm::startNode,
                        onPauseNode = vm::pauseNode,
                        onStopNode = vm::stopNode,
                        // Device identity / session lifecycle.
                        onRegisterDevice = vm::registerDevice,
                        onRemoveDevice = vm::removeDevice,
                        onLogout = vm::logoutSession
                    )
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // Refresh protection status after the user returns from OS settings.
        if (::viewModel.isInitialized) viewModel.refreshLocalFlags()
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun openBatterySettings() {
        // AND-13: read-only battery-optimization settings only. The restricted
        // ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS direct-request flow (and its
        // manifest permission) is intentionally not used so the app stays within
        // Google Play policy. Fall back to App Details if the settings screen is
        // unavailable on this OEM build.
        runCatching { startActivity(NodeProtectionHelper.batteryOptimizationSettingsIntent()) }
            .onFailure { runCatching { startActivity(NodeProtectionHelper.appDetailsIntent(this)) } }
    }

    private fun openOemAutoStart() {
        startActivity(NodeProtectionHelper.resolveOemAutoStartIntent(this))
    }
}
