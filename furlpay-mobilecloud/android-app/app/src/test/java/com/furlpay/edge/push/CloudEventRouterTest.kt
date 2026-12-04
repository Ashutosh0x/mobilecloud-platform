package com.furlpay.edge.push

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Verifies the transport independent routing of cloud-originated events.
 *
 * The router is what keeps the node working when Firebase is not configured:
 * the WebSocket path and the FCM path both end up here.
 */
class CloudEventRouterTest {

    @Test
    fun aSyncNowEventPullsTheDeltas() {
        val action = CloudEventRouter.route(CloudEvent(type = "SYNC_NOW"))
        assertEquals(CloudEventAction.RefreshDeltas, action)
    }

    @Test
    fun aDeltaAvailableEventPullsTheDeltas() {
        val action = CloudEventRouter.route(CloudEvent(type = "DELTA_AVAILABLE"))
        assertEquals(CloudEventAction.RefreshDeltas, action)
    }

    @Test
    fun theEventTypeIsCaseInsensitive() {
        val action = CloudEventRouter.route(CloudEvent(type = "sync_now"))
        assertEquals(CloudEventAction.RefreshDeltas, action)
    }

    @Test
    fun aRevocationIsSurfacedAsANotice() {
        val action = CloudEventRouter.route(CloudEvent(type = "NODE_REVOKED"))
        assertEquals(true, action is CloudEventAction.Notice)
    }

    @Test
    fun anUnknownEventIsIgnored() {
        val action = CloudEventRouter.route(CloudEvent(type = "SOMETHING_ELSE"))
        assertEquals(CloudEventAction.Ignore, action)
    }

    @Test
    fun aFlatDataMapBecomesACloudEvent() {
        val event = CloudEventRouter.fromDataMap(
            mapOf("type" to "SYNC_NOW", "head_seq" to "42")
        )
        assertEquals("SYNC_NOW", event.type)
        assertEquals("42", event.payload["head_seq"].toString().trim('"'))
    }

    @Test
    fun aDataMapWithoutATypeDefaultsToASync() {
        val event = CloudEventRouter.fromDataMap(mapOf("head_seq" to "7"))
        assertEquals(CloudEventRouter.TYPE_SYNC_NOW, event.type)
    }
}
