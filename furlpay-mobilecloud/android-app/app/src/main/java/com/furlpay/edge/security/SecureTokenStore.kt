package com.furlpay.edge.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed storage for the cloud **session token**.
 *
 * The token is never written to disk in clear text. It is encrypted with an
 * AES-256-GCM key that lives inside the **Android Keystore** (StrongBox/TEE
 * when the device offers one) and the ciphertext is kept in a private
 * SharedPreferences file.
 *
 * The key is deliberately bound to the *device unlock*:
 *  - `setUnlockedDeviceRequired(true)` - the key is unusable while the device
 *    is locked, so the token can never be read from a locked handset.
 *  - `setUserAuthenticationRequired(true)` with a five minute validity window
 *    - the key additionally requires a recent device-credential unlock.
 *
 * This is what keeps the background edge tunnel working (it authenticates with
 * the mTLS client certificate, not with this token) while making sure a
 * bearer token is never handed out before the owner has unlocked the device.
 */
interface SessionCipher {
    fun encrypt(plain: ByteArray): EncryptedBlob
    fun decrypt(blob: EncryptedBlob): ByteArray
}

/** Ciphertext + initialisation vector of a [SessionCipher] operation. */
class EncryptedBlob(val ciphertext: ByteArray, val iv: ByteArray)

/** [SessionCipher] backed by a non-exportable Android Keystore key. */
class KeystoreSessionCipher : SessionCipher {

    override fun encrypt(plain: ByteArray): EncryptedBlob {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        return EncryptedBlob(cipher.doFinal(plain), cipher.iv)
    }

    override fun decrypt(blob: EncryptedBlob): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(
            Cipher.DECRYPT_MODE,
            secretKey(),
            GCMParameterSpec(TAG_LENGTH_BITS, blob.iv)
        )
        return cipher.doFinal(blob.ciphertext)
    }

    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            // The token must not be readable before the device is unlocked.
            .setUnlockedDeviceRequired(true)
            .setUserAuthenticationRequired(true)
            .setUserAuthenticationParameters(
                AUTH_VALIDITY_WINDOW_SECONDS,
                KeyProperties.AUTH_DEVICE_CREDENTIAL
            )
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    companion object {
        private const val PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "furlpay_edge_session_token_key"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val TAG_LENGTH_BITS = 128
        private const val AUTH_VALIDITY_WINDOW_SECONDS = 300
    }
}

/**
 * Persists the session token encrypted. Reads return `null` whenever the
 * key cannot be used - most importantly while the device is still locked.
 */
class SecureTokenStore(
    private val context: Context,
    private val cipher: SessionCipher = KeystoreSessionCipher(),
    private val prefsName: String = PREFS_NAME
) {

    private val prefs
        get() = context.getSharedPreferences(prefsName, Context.MODE_PRIVATE)

    /** @return true when the token was stored successfully. */
    fun store(token: String): Boolean = runCatching {
        val blob = cipher.encrypt(token.toByteArray(Charsets.UTF_8))
        prefs.edit()
            .putString(KEY_CIPHERTEXT, Base64.encodeToString(blob.ciphertext, Base64.NO_WRAP))
            .putString(KEY_IV, Base64.encodeToString(blob.iv, Base64.NO_WRAP))
            .apply()
        true
    }.getOrDefault(false)

    /**
     * @return the decrypted token, or `null` when the device is locked, the
     *         key was invalidated or nothing was ever stored.
     */
    fun read(): String? {
        val encoded = prefs.getString(KEY_CIPHERTEXT, null) ?: return null
        val encodedIv = prefs.getString(KEY_IV, null) ?: return null
        return runCatching {
            val blob = EncryptedBlob(
                ciphertext = Base64.decode(encoded, Base64.NO_WRAP),
                iv = Base64.decode(encodedIv, Base64.NO_WRAP)
            )
            String(cipher.decrypt(blob), Charsets.UTF_8)
        }.getOrNull()
    }

    /** Secure logout - the ciphertext is removed from the device entirely. */
    fun clear() {
        prefs.edit().remove(KEY_CIPHERTEXT).remove(KEY_IV).apply()
    }

    fun isPresent(): Boolean = prefs.contains(KEY_CIPHERTEXT)

    companion object {
        const val PREFS_NAME = "furlpay_edge_session"

        /** Separate store for the FCM registration token (also a capability). */
        const val PUSH_PREFS_NAME = "furlpay_edge_push"

        private const val KEY_CIPHERTEXT = "session_token_ciphertext"
        private const val KEY_IV = "session_token_iv"
    }
}
