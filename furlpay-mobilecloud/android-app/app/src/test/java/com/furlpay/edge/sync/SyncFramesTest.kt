package com.furlpay.edge.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM verification of the sync envelope encode/decode contract
 * (no Android dependencies required).
 */
class SyncFramesTest {

    @Test
    fun encodeHelloCarriesTypeNodeAndSeq() {
        val encoded = SyncFrames.encodeHello(
            SyncHello(nodeId = "android-edge-01", lastSeq = 104L)
        )
        assertTrue(encoded.contains("\"type\":\"SYNC_HELLO\""))
        assertTrue(encoded.contains("\"node_id\":\"android-edge-01\""))
        assertTrue(encoded.contains("\"last_seq\":104"))
        assertTrue(encoded.contains("\"role\":\"secondary\""))
    }

    @Test
    fun encodeMutationPushCarriesIdempotencyKey() {
        val encoded = SyncFrames.encodeMutationPush(
            MutationPush(
                idempotencyKey = "idem-1",
                kind = "PAYMENT_INTENT",
                payload = SyncFrames.json.parseToJsonElement("""{"amount_cents":1000}"""),
                originNode = "android-edge-01",
                baseSeq = 7L
            )
        )
        assertTrue(encoded.contains("\"type\":\"MUTATION_PUSH\""))
        assertTrue(encoded.contains("\"idempotency_key\":\"idem-1\""))
        assertTrue(encoded.contains("\"base_seq\":7"))
    }

    @Test
    fun parseDeltasFrame() {
        val raw = """
            {"type":"SYNC_DELTAS","head_seq":205,"events":[
              {"seq":201,"event_id":"e1","kind":"PAYMENT_INTENT","payload":{"amount_cents":1000},
               "origin_node":"cloud-ledger","authoritative":true,"created_at":1700000000}
            ]}
        """.trimIndent()

        val frame = SyncFrames.parseInbound(raw)
        assertTrue(frame is InboundFrame.Deltas)
        val deltas = (frame as InboundFrame.Deltas).frame
        assertEquals(205L, deltas.headSeq)
        assertEquals(1, deltas.events.size)
        assertEquals(201L, deltas.events.first().seq)
        assertTrue(deltas.events.first().authoritative)
    }

    @Test
    fun parseAckFrame() {
        val frame = SyncFrames.parseInbound(
            """{"type":"MUTATION_ACK","idempotency_key":"idem-9","seq":210,"authoritative":true}"""
        )
        assertTrue(frame is InboundFrame.Ack)
        assertEquals("idem-9", (frame as InboundFrame.Ack).frame.idempotencyKey)
        assertEquals(210L, frame.frame.seq)
    }

    @Test
    fun parseLiveEventAndErrorFrames() {
        val live = SyncFrames.parseInbound(
            """{"type":"SYNC_EVENT_LIVE","event":{"seq":211,"kind":"DRAFT_NOTE","origin_node":"pc-win11-primary-01"}}"""
        )
        assertTrue(live is InboundFrame.Live)
        assertEquals(211L, (live as InboundFrame.Live).frame.event.seq)

        val error = SyncFrames.parseInbound("""{"type":"ERROR","code":"UNAUTHORIZED","message":"bad cert"}""")
        assertTrue(error is InboundFrame.Failure)
        assertEquals("UNAUTHORIZED", (error as InboundFrame.Failure).frame.code)
    }

    @Test
    fun malformedOrUnknownFramesResolveToUnknown() {
        assertEquals(InboundFrame.Unknown, SyncFrames.parseInbound("{not valid json"))
        assertEquals(InboundFrame.Unknown, SyncFrames.parseInbound("""{"type":"SOMETHING_ELSE"}"""))
    }

    @Test
    fun lenientJsonIsRejectedByStrictDecoder() {
        // AND-10: the wire decoder must not coerce malformed/unquoted JSON.
        assertEquals(InboundFrame.Unknown, SyncFrames.parseInbound("""{type:"SYNC_CAUGHT_UP"}"""))
    }

    @Test
    fun oversizedFrameIsRejectedBeforeParsing() {
        val oversized = """{"type":"SYNC_DELTAS","pad":"""" +
            "a".repeat(SyncFrames.MAX_INBOUND_FRAME_CHARS) + """}"""
        assertTrue(oversized.length > SyncFrames.MAX_INBOUND_FRAME_CHARS)
        assertEquals(InboundFrame.Unknown, SyncFrames.parseInbound(oversized))
    }

    @Test
    fun leaseResponseIsDecodedButPlainBodyIsNot() {
        val lease = SyncFrames.decodeLease("""{"lease_token":"tok-1","expires_at":1700000123}""")
        assertEquals("tok-1", lease?.leaseToken)
        assertEquals(1700000123L, lease?.expiresAt)
        // A non-JSON body must not throw and must not be mis-parsed as a lease.
        assertEquals(null, SyncFrames.decodeLease("<html>503</html>"))
    }
}
