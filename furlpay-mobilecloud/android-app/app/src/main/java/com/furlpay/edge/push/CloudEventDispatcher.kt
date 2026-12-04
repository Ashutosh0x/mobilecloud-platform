package com.furlpay.edge.push

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.content.ContextCompat
import com.furlpay.edge.service.FurlPayEdgeService

/**
 * Executes the action a [CloudEvent] maps to.
 *
 * This is the single seam between "the cloud told us something" and "the node
 * does something about it". The transport (FCM or WebSocket) is irrelevant
 * here, which is exactly what keeps the node working when Firebase is not
 * configured.
 */
class CloudEventDispatcher(private val context: Context) {

    fun dispatch(event: CloudEvent) {
        when (val action = CloudEventRouter.route(event)) {
            CloudEventAction.RefreshDeltas -> requestSyncNow()
            is CloudEventAction.Notice -> Log.i(TAG, action.text)
            CloudEventAction.Ignore -> Log.d(TAG, "Ignoring cloud event '${event.type}'")
        }
    }

    /**
     * Asks the running edge service to reconnect and pull the missing deltas.
     *
     * The push only *wakes* the node - the actual delta stream keeps flowing
     * over the authenticated mTLS tunnel, so the ledger logic stays in one
     * place and the push channel cannot be used to inject settlement data.
     */
    private fun requestSyncNow() {
        val intent = Intent(context, FurlPayEdgeService::class.java)
            .setAction(FurlPayEdgeService.ACTION_SYNC_NOW)
        runCatching { ContextCompat.startForegroundService(context, intent) }
            .onFailure { Log.w(TAG, "Could not request a sync: ${it.message}") }
    }

    companion object {
        private const val TAG = "FurlPayPush"
    }
}
