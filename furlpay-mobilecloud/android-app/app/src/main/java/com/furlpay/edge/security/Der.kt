package com.furlpay.edge.security

import java.math.BigInteger

/**
 * Minimal DER (Distinguished Encoding Rules) writer used to assemble a
 * PKCS#10 CertificationRequest. Only the primitives required by the CSR are
 * implemented; this keeps the module free of heavyweight crypto dependencies
 * while the actual signing is delegated to the hardware-backed key.
 */
internal object Der {

    fun encodeLength(length: Int): ByteArray {
        if (length < 0x80) return byteArrayOf(length.toByte())
        var value = length
        val bytes = ArrayList<Byte>(4)
        while (value > 0) {
            bytes.add(0, (value and 0xFF).toByte())
            value = value ushr 8
        }
        return byteArrayOf((0x80 or bytes.size).toByte()) + bytes.toByteArray()
    }

    private fun tlv(tag: Int, content: ByteArray): ByteArray =
        byteArrayOf(tag.toByte()) + encodeLength(content.size) + content

    fun sequence(vararg parts: ByteArray): ByteArray = tlv(0x30, parts.concat())

    fun set(vararg parts: ByteArray): ByteArray = tlv(0x31, parts.concat())

    fun integer(value: BigInteger): ByteArray = tlv(0x02, value.toByteArray())

    fun bitString(bytes: ByteArray): ByteArray = tlv(0x03, byteArrayOf(0x00) + bytes)

    fun utf8(value: String): ByteArray = tlv(0x0C, value.toByteArray(Charsets.UTF_8))

    fun oid(dotted: String): ByteArray = tlv(0x06, encodeOid(dotted))

    /** `[n]` IMPLICIT, context-specific, constructed (used for the attributes field). */
    fun contextConstructed(tagNumber: Int, content: ByteArray): ByteArray =
        tlv(0xA0 or tagNumber, content)

    private fun encodeOid(dotted: String): ByteArray {
        val parts = dotted.split('.').map { it.toLong() }
        require(parts.size >= 2) { "OID must have at least two components" }
        val out = ArrayList<Byte>()
        out.add((parts[0] * 40 + parts[1]).toByte())
        for (i in 2 until parts.size) {
            var value = parts[i]
            val stack = ArrayList<Byte>()
            stack.add((value and 0x7F).toByte())
            value = value shr 7
            while (value > 0) {
                stack.add(0, ((value and 0x7F) or 0x80).toByte())
                value = value shr 7
            }
            out.addAll(stack)
        }
        return out.toByteArray()
    }

    private fun Array<out ByteArray>.concat(): ByteArray {
        var size = 0
        for (part in this) size += part.size
        val out = ByteArray(size)
        var offset = 0
        for (part in this) {
            System.arraycopy(part, 0, out, offset, part.size)
            offset += part.size
        }
        return out
    }
}
