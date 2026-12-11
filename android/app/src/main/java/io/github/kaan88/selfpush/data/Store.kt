package io.github.kaan88.selfpush.data

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import io.github.kaan88.selfpush.crypto.b64urlDecode
import io.github.kaan88.selfpush.crypto.b64urlEncode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * App settings. Secrets (device token, E2E key) are encrypted with an AES key that lives in the
 * Android Keystore and never leaves it; the rest is plain SharedPreferences.
 * (EncryptedSharedPreferences is deprecated, so this does the same thing directly.)
 */
class Store(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("selfpush", Context.MODE_PRIVATE)

    private val _signedIn = MutableStateFlow(false)
    val signedIn: StateFlow<Boolean> get() = _signedIn
    private val _wrongKey = MutableStateFlow(false)
    val wrongKey: StateFlow<Boolean> get() = _wrongKey

    init {
        _signedIn.value = token != null
        _wrongKey.value = prefs.getBoolean("wrongKey", false)
    }

    // ---- plain values ----
    var server: String?
        get() = prefs.getString("server", null)
        set(v) = prefs.edit().putString("server", v).apply()
    var deviceId: String?
        get() = prefs.getString("deviceId", null)
        set(v) = prefs.edit().putString("deviceId", v).apply()
    var issuer: String?
        get() = prefs.getString("issuer", null)
        set(v) = prefs.edit().putString("issuer", v).apply()
    var manualClientId: String?
        get() = prefs.getString("manualClientId", null)
        set(v) = prefs.edit().putString("manualClientId", v?.takeIf { it.isNotBlank() }).apply()
    /** `created` of the newest push seen; catch-up uses `?since=`. */
    var lastSeen: Long
        get() = prefs.getLong("lastSeen", 0)
        set(v) = prefs.edit().putLong("lastSeen", v).apply()
    var directConnection: Boolean
        get() = prefs.getBoolean("direct", false)
        set(v) = prefs.edit().putBoolean("direct", v).apply()
    /** Last UnifiedPush endpoint sent to the relay. */
    var upEndpoint: String?
        get() = prefs.getString("upEndpoint", null)
        set(v) = prefs.edit().putString("upEndpoint", v).apply()

    /** Relay's VAPID public key (base64url), from /api/config. */
    var vapidKey: String?
        get() = prefs.getString("vapidKey", null)
        set(v) = prefs.edit().putString("vapidKey", v).apply()
    /** How wake-ups arrive now: "google", "unifiedpush", "direct" or "none". */
    var wakeMode: String
        get() = prefs.getString("wakeMode", "none")!!
        set(v) = prefs.edit().putString("wakeMode", v).apply()
    /** Why push through Google is not in use (shown as a small notice), or null. */
    var wakeProblem: String?
        get() = prefs.getString("wakeProblem", null)
        set(v) = prefs.edit().putString("wakeProblem", v).apply()

    // Push through Google (Web Push via Play services, no Firebase library).
    var gSubtype: String?
        get() = prefs.getString("gSubtype", null)
        set(v) = prefs.edit().putString("gSubtype", v).apply()
    var gToken: String?
        get() = getSecret("gToken")
        set(v) = putSecret("gToken", v)
    var gTokenAt: Long
        get() = prefs.getLong("gTokenAt", 0)
        set(v) = prefs.edit().putLong("gTokenAt", v).apply()
    var gAppVersion: Int
        get() = prefs.getInt("gAppVersion", 0)
        set(v) = prefs.edit().putInt("gAppVersion", v).apply()
    var gSender: String?
        get() = prefs.getString("gSender", null)
        set(v) = prefs.edit().putString("gSender", v).apply()
    /** Endpoint last accepted by PATCH /api/devices/me. */
    var gSentEndpoint: String?
        get() = prefs.getString("gSentEndpoint", null)
        set(v) = prefs.edit().putString("gSentEndpoint", v).apply()
    var gSentAt: Long
        get() = prefs.getLong("gSentAt", 0)
        set(v) = prefs.edit().putLong("gSentAt", v).apply()
    /** Our Web Push key pair (PKCS#8 private, raw public) and auth secret. */
    var wpPrivate: ByteArray?
        get() = getSecret("wpPrivate")?.let { b64urlDecode(it) }
        set(v) = putSecret("wpPrivate", v?.let { b64urlEncode(it) })
    var wpPublic: ByteArray?
        get() = prefs.getString("wpPublic", null)?.let { b64urlDecode(it) }
        set(v) = prefs.edit().putString("wpPublic", v?.let { b64urlEncode(it) }).apply()
    var wpAuth: ByteArray?
        get() = getSecret("wpAuth")?.let { b64urlDecode(it) }
        set(v) = putSecret("wpAuth", v?.let { b64urlEncode(it) })

    fun clearGoogle() {
        prefs.edit().remove("gSubtype").remove("gTokenAt").remove("gAppVersion").remove("gSender").remove("gSentEndpoint").apply()
        gToken = null
    }

    fun clientIdFor(issuer: String): String? = prefs.getString("clientId:$issuer", null)
    fun setClientIdFor(issuer: String, id: String?) = prefs.edit().putString("clientId:$issuer", id).apply()

    /** Pending OAuth login (survives process death while the Custom Tab is open). */
    var pendingAuth: String?
        get() = prefs.getString("pendingAuth", null)
        set(v) = prefs.edit().putString("pendingAuth", v).apply()

    // ---- secrets ----
    var token: String?
        get() = getSecret("token")
        set(v) { putSecret("token", v); _signedIn.value = v != null }

    /** 32-byte AES key shared by all devices. */
    var key: ByteArray?
        get() = getSecret("key")?.let { b64urlDecode(it) }
        set(v) = putSecret("key", v?.let { b64urlEncode(it) })

    /** Earlier keys, newest first, to read pushes and files sent before a key rotation. */
    var oldKeys: List<ByteArray>
        get() = getSecret("oldKeys")?.split(',')?.filter { it.isNotEmpty() }?.map { b64urlDecode(it) } ?: emptyList()
        set(v) = putSecret("oldKeys", v.takeIf { it.isNotEmpty() }?.joinToString(",") { b64urlEncode(it) })

    /** The current key first, then the old ones; empty without a current key (old keys alone can't send). */
    val keyring: List<ByteArray>
        get() = key?.let { k -> listOf(k) + oldKeys.filter { !it.contentEquals(k) } } ?: emptyList()

    /** This phone's P-256 key for key rotation (docs/key-rotation.md): PKCS#8 private (secret) and raw public. */
    var deviceKeyPrivate: ByteArray?
        get() = getSecret("deviceKey")?.let { b64urlDecode(it) }
        set(v) = putSecret("deviceKey", v?.let { b64urlEncode(it) })
    var deviceKeyPublic: ByteArray?
        get() = prefs.getString("deviceKeyPub", null)?.let { b64urlDecode(it) }
        set(v) = prefs.edit().putString("deviceKeyPub", v?.let { b64urlEncode(it) }).apply()
    /** "<deviceId>:<keyId>" the relay has the device key MACed under. */
    var deviceKeyPublished: String?
        get() = prefs.getString("deviceKeyPublished", null)
        set(v) = prefs.edit().putString("deviceKeyPublished", v).apply()

    fun setWrongKey(v: Boolean) {
        prefs.edit().putBoolean("wrongKey", v).apply()
        _wrongKey.value = v
    }

    /** Forget the device (401 or sign-out). Server URL and key stay so signing in again is quick. */
    fun clearDevice() {
        prefs.edit().remove("deviceId").remove("upEndpoint").remove("gSentEndpoint").putString("wakeMode", "none").apply()
        token = null
    }

    private fun getSecret(name: String): String? {
        val s = prefs.getString("enc:$name", null) ?: return null
        return try {
            val raw = Base64.decode(s, Base64.NO_WRAP)
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(128, raw, 0, 12))
            String(c.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8)
        } catch (e: Exception) {
            null
        }
    }

    private fun putSecret(name: String, value: String?) {
        if (value == null) {
            prefs.edit().remove("enc:$name").apply()
            return
        }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, keystoreKey())
        val out = c.iv + c.doFinal(value.toByteArray(Charsets.UTF_8))
        prefs.edit().putString("enc:$name", Base64.encodeToString(out, Base64.NO_WRAP)).commit()
    }

    private fun keystoreKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private companion object {
        const val ALIAS = "selfpush-store"
    }
}
