package com.furlpay.edge.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI
import java.util.Base64

/**
 * Verifies the build-configurable endpoint / pinning configuration: the SPKI
 * pins are structurally valid and the pinned host set is derived from the
 * configured URLs, so fail-closed certificate pinning can never silently
 * degrade into an empty (no-op) host list.
 */
class EdgeEndpointsTest {

    @Test
    fun certificatePinsAreValidSpkiPins() {
        assertTrue("expected at least one pin", EdgeEndpoints.certificatePins.isNotEmpty())
        EdgeEndpoints.certificatePins.forEach { pin ->
            assertTrue("pin must be sha256-prefixed: $pin", pin.startsWith("sha256/"))
            val decoded = Base64.getDecoder().decode(pin.removePrefix("sha256/"))
            assertEquals("SPKI pin must be a 32-byte SHA-256 digest", 32, decoded.size)
        }
    }

    @Test
    fun endpointsUseSecureSchemes() {
        assertTrue(EdgeEndpoints.syncWssUrl.startsWith("wss://"))
        assertTrue(EdgeEndpoints.heartbeatUrl.startsWith("https://"))
    }

    @Test
    fun pinnedHostsAreDerivedFromBothEndpoints() {
        val expected = listOf(EdgeEndpoints.syncWssUrl, EdgeEndpoints.heartbeatUrl)
            .mapNotNull { runCatching { URI(it).host }.getOrNull() }
            .filter { it.isNotBlank() }
            .distinct()
        assertTrue("pinning must not be a no-op", EdgeEndpoints.pinnedHosts.isNotEmpty())
        assertEquals(expected.toSet(), EdgeEndpoints.pinnedHosts.toSet())
    }
}
