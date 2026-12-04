package com.mobilecloud

import com.mobilecloud.auth.LoginApprovalRequest
import com.mobilecloud.console.CloudPinning
import com.mobilecloud.ui.console.ConsolePages
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PublicKey
import java.security.cert.X509Certificate
import java.util.Date

class SecurityAndAuthTest {

    @Test
    fun loginApproval_preserves_distinct_challengeId_and_challenge() {
        val id = "0123456789abcdef0123456789abcdef"
        val challenge = "fedcba9876543210".repeat(4)
        val future = System.currentTimeMillis() + 60_000L
        val uri = "mobilecloud://login?v=1&api=https%3A%2F%2Fconsole.example.com&id=$id&challenge=$challenge&code=ABCD23&browser=Firefox&expires=$future"
        val parsed = LoginApprovalRequest.parse(uri)
        assertNotNull(parsed)
        assertEquals(id, parsed!!.challengeId)
        assertEquals(challenge, parsed.challenge)

        val rebuilt = LoginApprovalRequest.fromParts(
            challengeId = parsed.challengeId,
            challenge = parsed.challenge,
            verificationCode = parsed.verificationCode,
            browser = parsed.browser,
            serverOrigin = parsed.serverOrigin,
            expiresAt = parsed.expiresAt,
            requireFuture = false,
        )
        assertNotNull(rebuilt)
        assertEquals(id, rebuilt!!.challengeId)
    }

    @Test
    fun loginApproval_rejects_cleartext_api_origin() {
        val challenge = "a".repeat(64)
        val future = System.currentTimeMillis() + 60_000L
        val httpUri = "mobilecloud://login?v=1&api=http%3A%2F%2Fconsole.example.com&challenge=$challenge&code=ABCD23&browser=Edge&expires=$future"
        assertNull(LoginApprovalRequest.parse(httpUri))
    }

    @Test
    fun cloudPinning_verifies_spki_pin_matches_and_mismatches() {
        val keyPair = KeyPairGenerator.getInstance("EC").apply { initialize(256) }.generateKeyPair()
        val cert = fakeCert(keyPair.public)
        val pin = CloudPinning.spkiPinSha256(cert)
        assertTrue(pin.startsWith("sha256/"))
        assertTrue(CloudPinning.matchesAnyPin(arrayOf(cert), setOf(pin)))
        assertFalse(CloudPinning.matchesAnyPin(arrayOf(cert), setOf("sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")))
    }

    @Test
    fun consolePages_include_github_chains_reserve_security_and_mesh_routes() {
        val hrefs = ConsolePages.map { it.href }.toSet()
        assertTrue("/github" in hrefs)
        assertTrue("/chains" in hrefs)
        assertTrue("/reserve" in hrefs)
        assertTrue("/security" in hrefs)
        assertTrue("/mesh" in hrefs)
    }

    private fun fakeCert(key: PublicKey): X509Certificate = object : X509Certificate() {
        override fun getPublicKey(): PublicKey = key
        override fun getEncoded(): ByteArray = ByteArray(0)
        override fun verify(key: PublicKey?) {}
        override fun verify(key: PublicKey?, sigProvider: String?) {}
        override fun toString(): String = "FakeCert"
        override fun hasUnsupportedCriticalExtension(): Boolean = false
        override fun getCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
        override fun getNonCriticalExtensionOIDs(): MutableSet<String> = mutableSetOf()
        override fun getExtensionValue(oid: String?): ByteArray? = null
        override fun checkValidity() {}
        override fun checkValidity(date: Date?) {}
        override fun getVersion(): Int = 3
        override fun getSerialNumber(): BigInteger = BigInteger.ONE
        override fun getIssuerDN(): Principal = Principal { "CN=Test" }
        override fun getSubjectDN(): Principal = Principal { "CN=Test" }
        override fun getNotBefore(): Date = Date(0)
        override fun getNotAfter(): Date = Date(Long.MAX_VALUE)
        override fun getTBSCertificate(): ByteArray = ByteArray(0)
        override fun getSignature(): ByteArray = ByteArray(0)
        override fun getSigAlgName(): String = "SHA256withECDSA"
        override fun getSigAlgOID(): String = "1.2.840.10045.4.3.2"
        override fun getSigAlgParams(): ByteArray? = null
        override fun getIssuerUniqueID(): BooleanArray? = null
        override fun getSubjectUniqueID(): BooleanArray? = null
        override fun getKeyUsage(): BooleanArray? = null
        override fun getBasicConstraints(): Int = -1
    }
}
