package com.furlpay.edge.push

import android.util.Log
import com.furlpay.edge.security.SecureTokenStore
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Receives **cloud-originated** events through Firebase Cloud Messaging.
 *
 * The service is declared in the manifest unconditionally, but it is only ever
 * instantiated by the system when a push actually arrives - which requires a
 * configured Firebase project. Without one the node keeps using its outbound
 * WebSocket channel and this class stays dormant.
 *
 * The handler itself is transport agnostic: the payload is converted into a
 * [CloudEvent] and handed to the [CloudEventDispatcher], exactly like the
 * WebSocket path does.
 */
class FurlPayFirebaseMessagingService : FirebaseMessagingService() {

    override fun onMessageReceived(message: RemoteMessage) {
        val event = CloudEventRouter.fromDataMap(message.data)
        Log.i(TAG, "Cloud event received: ${event.type}")
        CloudEventDispatcher(applicationContext).dispatch(event)
    }

    /**
     * The FCM registration token identifies this device for push delivery, so
     * it is treated like a capability and stored encrypted.
     */
    override fun onNewToken(token: String) {
        Log.i(TAG, "FCM registration token was rotated.")
        runCatching { pushTokenStore.store(token) }
            .onFailure { Log.w(TAG, "Could not persist the push token: ${it.message}") }
    }

    private val pushTokenStore: SecureTokenStore by lazy {
        SecureTokenStore(applicationContext, prefsName = SecureTokenStore.PUSH_PREFS_NAME)
    }

    companion object {
        private const val TAG = "FurlPayPush"
    }
}
