package com.furlpay.edge.security

import android.content.Context
import android.content.pm.PackageManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import com.furlpay.edge.net.EdgeEndpoints
import okhttp3.CertificatePinner
import okhttp3.OkHttpClient
import java.math.BigInteger
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.Signature
import java.security.cert.X509Certificate
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Calendar
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509KeyManager
import javax.net.ssl.X509TrustManager
import javax.security.auth.x500.X500Principal

/**
 * Hardware-backed mutual-TLS identity for the Android edge node.
 *
 * An EC P-256 key pair is generated inside **StrongBox** (a dedicated secure
 * element / HSM) when the device exposes one, and transparently falls back to
 * the standard hardware-backed **TEE** otherwise. The key is intentionally
 * generated with `setUserAuthenticationRequired(false)` so the outbound mTLS
 * handshake and health heartbeats keep working while the screen is locked.
 *
 * The enrolled self-signed certificate carries `CN=<nodeId>` and is used to
 * build the PKCS#10 CSR that the Control Plane CA signs. The issued chain must
 * then be installed under [ALIAS] (out of scope for this module).
 */
object MtlsKeyStoreManager {

    private const val TAG = "FurlPayMtls"
    private const val PROVIDER = "AndroidKeyStore"
    const val ALIAS = "furlpay_edge_mtls_ec256"

    const val EC_PUBLIC_KEY_OID = "1.2.840.10045.2.1"
    const val PRIME256V1_OID = "1.2.840.10045.3.1.7"
    const val ECDSA_WITH_SHA256_OID = "1.2.840.10045.4.3.2"

    const val SUBJECT_CN_OID = "2.5.4.3"
    const val SUBJECT_O_OID = "2.5.4.10"
    const val ORGANIZATION = "FurlPayMobileCloud"

    /**
     * Loads and returns the existing device certificate, generating a new
     * StrongBox/TEE-backed key pair when none is enrolled yet.
     */
    fun ensureDeviceKeyPair(nodeId: String): X509Certificate {
        val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (keyStore.getCertificate(ALIAS) as? X509Certificate)?.let { return it }

        generateKeyPair(nodeId)

        keyStore.load(null)
        return keyStore.getCertificate(ALIAS) as X509Certificate
    }

    private fun generateKeyPair(nodeId: String) {
        val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER)
        val notBefore = Calendar.getInstance()
        val notAfter = Calendar.getInstance().apply { add(Calendar.YEAR, 2) }

        val builder = KeyGenParameterSpec.Builder(
            ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        )
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384)
            .setCertificateSubject(X500Principal("CN=$nodeId, O=$ORGANIZATION"))
            .setCertificateSerialNumber(BigInteger.valueOf(System.currentTimeMillis()))
            .setCertificateNotBefore(notBefore.time)
            .setCertificateNotAfter(notAfter.time)
            // Background mTLS must function while the device screen is locked.
            .setUserAuthenticationRequired(false)

        // Prefer a discrete secure element when the device advertises one.
        builder.setIsStrongBoxBacked(true)

        try {
            generator.initialize(builder.build())
            generator.generateKeyPair()
        } catch (strongBoxFailure: Exception) {
            builder.setIsStrongBoxBacked(false)
            generator.initialize(builder.build())
            generator.generateKeyPair()
        }

        // AND-15: the StrongBox -> TEE fallback can silently degrade to a
        // software key (emulator, mis-configured OEM keystore). Read the
        // resulting KeyInfo so the hardware-backed guarantee is verified rather
        // than assumed.
        verifyHardwareBacking()
    }

    /**
     * Reads the enrolled key's [KeyInfo] and reports whether it is genuinely
     * hardware-backed. Returns `true` when the key resides in a StrongBox / TEE
     * secure element, `false` when it is software-backed or not enrolled.
     */
    fun isDeviceKeyHardwareBacked(): Boolean =
        readKeyInfo()?.isHardwareBacked() ?: false

    private fun verifyHardwareBacking() {
        val keyInfo = readKeyInfo() ?: return
        if (keyInfo.isHardwareBacked()) {
            Log.i(TAG, "Edge identity key is hardware-backed (securityLevel=${keyInfo.securityLevel}).")
        } else {
            Log.w(
                TAG,
                "Edge identity key is NOT hardware-backed (securityLevel=${keyInfo.securityLevel}); " +
                    "mTLS identity guarantee is degraded on this device."
            )
        }
    }

    /** Reads the enrolled key's [KeyInfo]; `null` when no key is enrolled. */
    private fun readKeyInfo(): KeyInfo? {
        val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
        val privateKey = keyStore.getKey(ALIAS, null) as? PrivateKey ?: return null
        return KeyFactory.getInstance(privateKey.algorithm, PROVIDER)
            .getKeySpec(privateKey, KeyInfo::class.java) as? KeyInfo
    }

    /**
     * A key is hardware-backed when it lives in a Trusted Execution Environment
     * or a StrongBox secure element (`KeyInfo.isInsideSecureHardware` is
     * deprecated in favour of the explicit `securityLevel`).
     */
    private fun KeyInfo.isHardwareBacked(): Boolean =
        securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX ||
            securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT

    fun isStrongBoxAvailable(context: Context): Boolean =
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)

    /**
     * Builds a DER/PEM PKCS#10 CertificationRequest signed by the enrolled key.
     * The request embeds the EC public key and an empty attribute set, which is
     * sufficient for a CA to issue the client certificate chain used by the
     * Control Plane and sync Durable Object.
     */
    fun buildCertificateSigningRequest(nodeId: String): String {
        val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
        val certificate = keyStore.getCertificate(ALIAS) as? X509Certificate
            ?: error("Device identity not enrolled; call ensureDeviceKeyPair() first")
        val privateKey = keyStore.getKey(ALIAS, null) as PrivateKey
        val publicKey = certificate.publicKey as ECPublicKey

        val subject = Der.sequence(
            Der.set(nameAttribute(SUBJECT_CN_OID, nodeId)),
            Der.set(nameAttribute(SUBJECT_O_OID, ORGANIZATION))
        )

        val subjectPublicKeyInfo = Der.sequence(
            Der.sequence(Der.oid(EC_PUBLIC_KEY_OID), Der.oid(PRIME256V1_OID)),
            Der.bitString(encodeEcPoint(publicKey))
        )

        val attributes = Der.contextConstructed(0, ByteArray(0))
        val requestInfo = Der.sequence(
            Der.integer(BigInteger.ZERO),
            subject,
            subjectPublicKeyInfo,
            attributes
        )

        val signer = Signature.getInstance(signingAlgorithm()).apply {
            initSign(privateKey)
            update(requestInfo)
        }
        val signatureBytes = signer.sign()

        val certificationRequest = Der.sequence(
            requestInfo,
            Der.sequence(Der.oid(ECDSA_WITH_SHA256_OID)),
            Der.bitString(signatureBytes)
        )

        return toPem("CERTIFICATE REQUEST", certificationRequest)
    }

    private fun signingAlgorithm(): String = "SHA256withECDSA"

    private fun nameAttribute(oid: String, value: String): ByteArray =
        Der.sequence(Der.oid(oid), Der.utf8(value))

    private fun encodeEcPoint(publicKey: ECPublicKey): ByteArray {
        val point = publicKey.w
        val fieldSize = (publicKey.params.curve.field.fieldSize + 7) / 8
        return byteArrayOf(0x04) +
            toFixedLength(point.affineX, fieldSize) +
            toFixedLength(point.affineY, fieldSize)
    }

    private fun toFixedLength(value: BigInteger, size: Int): ByteArray {
        val bytes = value.toByteArray()
        return when {
            bytes.size == size -> bytes
            bytes.size > size -> bytes.copyOfRange(bytes.size - size, bytes.size)
            else -> ByteArray(size - bytes.size) + bytes
        }
    }

    private fun toPem(label: String, der: ByteArray): String {
        val base64 = Base64.encodeToString(der, Base64.NO_WRAP)
        val builder = StringBuilder()
        builder.append("-----BEGIN ").append(label).append("-----\n")
        base64.chunked(64).forEach { builder.append(it).append('\n') }
        builder.append("-----END ").append(label).append("-----\n")
        return builder.toString()
    }

    /**
     * OkHttp client configured for TLS 1.3 mutual authentication against the
     * FurlPay Control Plane and the sync Durable Object. The 25 s ping interval
     * keeps WebSocket/HTTP2 NAT bindings alive through carrier CGNAT.
     */
    fun buildMtlsOkHttpClient(context: Context): OkHttpClient {
        val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }

        val keyManager = object : X509KeyManager {
            override fun chooseClientAlias(
                keyTypes: Array<out String>?,
                issuers: Array<out Principal>?,
                socket: Socket?
            ): String = ALIAS

            override fun getClientAliases(
                keyType: String?,
                issuers: Array<out Principal>?
            ): Array<String> = arrayOf(ALIAS)

            override fun getPrivateKey(alias: String?): PrivateKey =
                keyStore.getKey(ALIAS, null) as PrivateKey

            override fun getCertificateChain(alias: String?): Array<X509Certificate> =
                keyStore.getCertificateChain(ALIAS)
                    ?.mapNotNull { it as? X509Certificate }
                    ?.toTypedArray()
                    ?: arrayOf(keyStore.getCertificate(ALIAS) as X509Certificate)

            override fun chooseServerAlias(
                keyType: String?,
                issuers: Array<out Principal>?,
                socket: Socket?
            ): String? = null

            override fun getServerAliases(
                keyType: String?,
                issuers: Array<out Principal>?
            ): Array<String>? = null
        }

        val trustManagerFactory = TrustManagerFactory
            .getInstance(TrustManagerFactory.getDefaultAlgorithm())
            .apply { init(null as KeyStore?) }
        val trustManager =
            trustManagerFactory.trustManagers.first { it is X509TrustManager } as X509TrustManager

        val sslContext = SSLContext.getInstance("TLSv1.3").apply {
            init(arrayOf(keyManager), trustManagerFactory.trustManagers, null)
        }

        return OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            // AND-02: fail-closed SPKI pinning so a rogue or MDM-provisioned CA
            // cannot transparently terminate and re-sign the mTLS tunnel.
            .certificatePinner(buildCertificatePinner())
            .pingInterval(25, TimeUnit.SECONDS)
            .connectTimeout(10, TimeUnit.SECONDS)
            // Persistent WebSocket streams must not time out on idle reads;
            // one-shot HTTP calls use [buildMtlsHttpClient] with bounded timeouts.
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }

    /**
     * AND-09: a request/response client derived from the pinned mTLS WebSocket
     * client, with bounded read/write/call timeouts so a stalled server cannot
     * tie up a heartbeat thread indefinitely. The WebSocket client keeps
     * `readTimeout(0)` because long-lived streams must not be torn down.
     */
    fun buildMtlsHttpClient(webSocketClient: OkHttpClient): OkHttpClient =
        webSocketClient.newBuilder()
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS)
            .build()

    /**
     * Builds the SPKI pinner from [EdgeEndpoints]. OkHttp fails the handshake
     * when none of the configured pins match, so pinning is fail-closed.
     */
    private fun buildCertificatePinner(): CertificatePinner {
        val builder = CertificatePinner.Builder()
        for (host in EdgeEndpoints.pinnedHosts) {
            for (pin in EdgeEndpoints.certificatePins) {
                builder.add(host, pin)
            }
        }
        return builder.build()
    }
}
