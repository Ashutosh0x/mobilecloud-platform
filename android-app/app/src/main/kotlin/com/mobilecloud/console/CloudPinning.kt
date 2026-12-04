package com.mobilecloud.console

import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * TLS certificate SPKI SHA-256 pinning composed on top of platform PKIX validation.
 *
 * The system TrustManager always runs first (chain validity, expiry, EKU, CA roots).
 * When a host has configured SHA-256 SPKI pins (in `sha256/<base64>` form), at least
 * one certificate in the verified chain must also match a pinned SPKI hash.
 */
object CloudPinning {
    private val hostPins = linkedMapOf<String, Set<String>>()
    private val lock = Any()

    fun setPins(host: String, pins: Set<String>) = synchronized(lock) {
        val clean = pins.map { it.trim() }.filter { it.startsWith("sha256/") && it.length > 16 }.toSet()
        if (clean.isEmpty()) hostPins.remove(host.lowercase())
        else hostPins[host.lowercase()] = clean
    }

    fun clearPins() = synchronized(lock) { hostPins.clear() }

    fun pinsFor(host: String): Set<String> = synchronized(lock) {
        hostPins[host.lowercase()].orEmpty()
    }

    fun sslSocketFactoryFor(host: String, extraPins: Set<String> = emptySet()): SSLSocketFactory? {
        val required = (pinsFor(host) + extraPins)
            .map { it.trim() }
            .filter { it.startsWith("sha256/") }
            .toSet()
        if (required.isEmpty()) return null
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(null as KeyStore?)
        }
        val delegate = tmf.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
            ?: return null
        val pinningTm = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) =
                delegate.checkClientTrusted(chain, authType)

            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                delegate.checkServerTrusted(chain, authType)
                if (!matchesAnyPin(chain, required)) {
                    throw CertificateException("TLS SPKI pin mismatch for $host")
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = delegate.acceptedIssuers
        }
        return SSLContext.getInstance("TLS").apply {
            init(null, arrayOf(pinningTm), null)
        }.socketFactory
    }

    fun spkiPinSha256(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.publicKey.encoded)
        return "sha256/" + Base64.getEncoder().encodeToString(digest)
    }

    fun matchesAnyPin(chain: Array<out X509Certificate>, expectedPins: Set<String>): Boolean {
        if (expectedPins.isEmpty()) return true
        return chain.any { cert -> spkiPinSha256(cert) in expectedPins }
    }
}
