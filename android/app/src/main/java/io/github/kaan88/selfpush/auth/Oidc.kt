package io.github.kaan88.selfpush.auth

import android.net.Uri
import io.github.kaan88.selfpush.crypto.b64urlEncode
import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.crypto.randomBytes
import io.github.kaan88.selfpush.net.HttpException
import io.github.kaan88.selfpush.net.JSON_TYPE
import io.github.kaan88.selfpush.net.http
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.FormBody
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.security.MessageDigest

const val REDIRECT_URI = "io.github.kaan88.selfpush:/oauth"

@Serializable
data class Discovery(
    val authorization_endpoint: String,
    val token_endpoint: String,
    val registration_endpoint: String? = null,
)

/** Saved across the Custom Tab round trip. */
@Serializable
data class PendingAuth(
    val server: String,
    val issuer: String,
    val clientId: String,
    val tokenEndpoint: String,
    val state: String,
    val verifier: String,
)

@Serializable private data class ClientReg(val client_id: String)
@Serializable private data class TokenRes(val access_token: String)

/** OIDC authorization code + PKCE with optional RFC 7591 dynamic registration (protocol §1). */
object Oidc {
    suspend fun discover(issuer: String): Discovery = withContext(Dispatchers.IO) {
        val url = issuer.trimEnd('/') + "/.well-known/openid-configuration"
        http.newCall(Request.Builder().url(url).build()).execute().use {
            if (!it.isSuccessful) throw HttpException(it.code, "OIDC discovery failed at $url")
            json.decodeFromString(Discovery.serializer(), it.body.string())
        }
    }

    suspend fun register(endpoint: String): String = withContext(Dispatchers.IO) {
        val body = buildJsonObject {
            put("client_name", "selfpush (Android)")
            putJsonArray("redirect_uris") { add(REDIRECT_URI) }
            put("token_endpoint_auth_method", "none")
            putJsonArray("grant_types") { add("authorization_code"); add("refresh_token") }
            putJsonArray("response_types") { add("code") }
        }
        val r = Request.Builder().url(endpoint).post(body.toString().toRequestBody(JSON_TYPE)).build()
        http.newCall(r).execute().use {
            if (!it.isSuccessful) throw HttpException(it.code, "client registration failed: ${it.body.string().take(200)}")
            json.decodeFromString(ClientReg.serializer(), it.body.string()).client_id
        }
    }

    fun newVerifier(): String = b64urlEncode(randomBytes(32))
    fun newState(): String = b64urlEncode(randomBytes(16))
    fun challenge(verifier: String): String =
        b64urlEncode(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))

    fun authorizeUrl(d: Discovery, p: PendingAuth): Uri = Uri.parse(d.authorization_endpoint).buildUpon()
        .appendQueryParameter("response_type", "code")
        .appendQueryParameter("client_id", p.clientId)
        .appendQueryParameter("redirect_uri", REDIRECT_URI)
        .appendQueryParameter("scope", "openid")
        .appendQueryParameter("state", p.state)
        .appendQueryParameter("code_challenge", challenge(p.verifier))
        .appendQueryParameter("code_challenge_method", "S256")
        .build()

    suspend fun exchange(p: PendingAuth, code: String): String = withContext(Dispatchers.IO) {
        val form = FormBody.Builder()
            .add("grant_type", "authorization_code")
            .add("code", code)
            .add("redirect_uri", REDIRECT_URI)
            .add("client_id", p.clientId)
            .add("code_verifier", p.verifier)
            .build()
        http.newCall(Request.Builder().url(p.tokenEndpoint).post(form).build()).execute().use {
            if (!it.isSuccessful) throw HttpException(it.code, "token exchange failed: ${it.body.string().take(200)}")
            json.decodeFromString(TokenRes.serializer(), it.body.string()).access_token
        }
    }
}
