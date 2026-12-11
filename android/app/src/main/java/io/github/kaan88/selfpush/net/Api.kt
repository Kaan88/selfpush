package io.github.kaan88.selfpush.net

import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.data.Store
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.util.concurrent.TimeUnit

class HttpException(val code: Int, message: String) : IOException("HTTP $code: $message")

/** The relay said 401: the device was revoked. */
class UnauthorizedException : IOException("device revoked")

val http: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(20, TimeUnit.SECONDS)
    .readTimeout(60, TimeUnit.SECONDS)
    .writeTimeout(120, TimeUnit.SECONDS)
    .build()

val JSON_TYPE = "application/json".toMediaType()
private val pairHttp = http.newBuilder().callTimeout(6, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()

fun normalizeServer(s: String): String {
    var t = s.trim().trimEnd('/')
    if (!t.startsWith("http://") && !t.startsWith("https://")) t = "https://$t"
    return t
}

/** Relay API (docs/protocol.md §2). Calls throw [UnauthorizedException] on 401, after clearing credentials. */
class Api(private val store: Store) {
    private val server get() = store.server ?: throw IOException("no server")

    private fun req(path: String) = Request.Builder().url(server + path).apply {
        store.token?.let { header("Authorization", "Bearer $it") }
    }

    fun call(r: Request): Response = call(r, http)

    private fun call(r: Request, client: OkHttpClient): Response {
        val res = client.newCall(r).execute()
        val auth = r.header("Authorization")
        if (res.code == 401 && auth != null) {
            res.close()
            if (auth == "Bearer ${store.token}") store.clearDevice()
            throw UnauthorizedException()
        }
        if (!res.isSuccessful) {
            val body = res.body.string().take(200)
            res.close()
            throw HttpException(res.code, body)
        }
        return res
    }

    private suspend fun <T> get(path: String, ser: KSerializer<T>): T = withContext(Dispatchers.IO) {
        call(req(path).get().build()).use { json.decodeFromString(ser, it.body.string()) }
    }

    private suspend fun send(method: String, path: String, body: RequestBody?): String = withContext(Dispatchers.IO) {
        call(req(path).method(method, body).build()).use { it.body.string() }
    }

    private fun JsonElement.body() = json.encodeToString(JsonElement.serializer(), this).toRequestBody(JSON_TYPE)

    suspend fun config(server: String): RelayConfig = withContext(Dispatchers.IO) {
        call(Request.Builder().url(normalizeServer(server) + "/api/config").build())
            .use { json.decodeFromString(RelayConfig.serializer(), it.body.string()) }
    }

    suspend fun registerDevice(server: String, ssoAccessToken: String, name: String): Registered = withContext(Dispatchers.IO) {
        val b = buildJsonObject { put("ssoAccessToken", ssoAccessToken); put("name", name); put("kind", "android") }
        val res = http.newCall(Request.Builder().url("$server/api/devices").post(b.body()).build()).execute()
        res.use {
            if (it.code == 403) throw HttpException(403, "Your account is not allowed on this relay (sso rejected).")
            if (!it.isSuccessful) throw HttpException(it.code, it.body.string().take(200))
            json.decodeFromString(Registered.serializer(), it.body.string())
        }
    }

    suspend fun devices(): List<Device> = get("/api/devices", ListSerializer(Device.serializer()))

    /** `PATCH /api/devices/me {webPush}`: used for push through Google and for UnifiedPush. */
    suspend fun setWebPush(sub: UpSub?) {
        val b = buildJsonObject {
            put("webPush", if (sub == null) JsonNull else json.encodeToJsonElement(UpSub.serializer(), sub))
        }
        send("PATCH", "/api/devices/me", b.body())
    }

    suspend fun revoke(id: String) { send("DELETE", "/api/devices/$id", null) }

    // ---- key rotation (docs/key-rotation.md) ----
    suspend fun setDeviceKey(k: DeviceKey) {
        val b = buildJsonObject { put("deviceKey", json.encodeToJsonElement(DeviceKey.serializer(), k)) }
        send("PATCH", "/api/devices/me", b.body())
    }
    suspend fun waitingKeys(): List<WaitingKey> = get("/api/keys", ListSerializer(WaitingKey.serializer()))
    suspend fun deleteWaitingKey(rid: String) { send("DELETE", "/api/keys/$rid", null) }
    suspend fun postRotation(r: NewRotation) {
        send("POST", "/api/keys", json.encodeToString(NewRotation.serializer(), r).toRequestBody(JSON_TYPE))
    }

    suspend fun pushesSince(since: Long): List<Push> = get("/api/pushes?since=$since", ListSerializer(Push.serializer()))
    suspend fun push(id: String): Push = get("/api/pushes/$id", Push.serializer())
    suspend fun deletePush(id: String) { send("DELETE", "/api/pushes/$id", null) }

    /** A pairing exchange stays bound to the relay and credentials that created it. */
    fun pairing(): PairApi? {
        val token = store.token ?: return null
        return PairApi(server, token)
    }

    inner class PairApi internal constructor(private val relay: String, private val token: String) {
        fun isCurrent(): Boolean = store.server == relay && store.token == token

        private fun path(id: String): String {
            require(id.isNotEmpty() && id.all { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '_' || it == '-' })
            return "/api/pair/$id"
        }

        private suspend fun request(method: String, path: String, body: RequestBody? = null): String =
            withContext(Dispatchers.IO) {
                if (!isCurrent()) throw UnauthorizedException()
                val request = Request.Builder().url(relay + path)
                    .header("Authorization", "Bearer $token").method(method, body).build()
                call(request, pairHttp).use { it.body.string() }
            }

        suspend fun create(commit: String, name: String): PairCreated {
            val body = buildJsonObject { put("commit", commit); put("name", name) }
            return json.decodeFromString(PairCreated.serializer(), request("POST", "/api/pair", body.body()))
        }

        suspend fun list(): List<PairRequest> =
            json.decodeFromString(PairRequests.serializer(), request("GET", "/api/pair")).requests

        suspend fun get(id: String): PairDetails =
            json.decodeFromString(PairDetails.serializer(), request("GET", path(id))).also {
                require(it.id == id) { "Mismatched pairing request" }
            }

        suspend fun accept(id: String, pub: String) = post(id, "accept", "pub", pub)
        suspend fun reveal(id: String, pub: String) = post(id, "reveal", "pub", pub)
        suspend fun approve(id: String, box: String) = post(id, "key", "box", box)
        suspend fun delete(id: String) { request("DELETE", path(id)) }

        private suspend fun post(id: String, action: String, field: String, value: String) {
            request("POST", "${path(id)}/$action", buildJsonObject { put(field, value) }.body())
        }
    }

    suspend fun createPush(p: NewPush): Push =
        json.decodeFromString(Push.serializer(), send("POST", "/api/pushes", json.encodeToString(NewPush.serializer(), p).toRequestBody(JSON_TYPE)))

    suspend fun createFile(cipherSize: Long): String =
        json.decodeFromString(FileCreated.serializer(), send("POST", "/api/files", buildJsonObject { put("size", cipherSize) }.body())).fileId

    suspend fun putPart(fileId: String, part: Int, data: ByteArray) {
        send("PUT", "/api/files/$fileId/parts/$part", data.toRequestBody("application/octet-stream".toMediaType()))
    }

    /** Which parts of an unfinished upload the relay has, to resume it. */
    suspend fun fileParts(fileId: String): FileParts = get("/api/files/$fileId/parts", FileParts.serializer())

    suspend fun completeFile(fileId: String) { send("POST", "/api/files/$fileId/complete", "{}".toRequestBody(JSON_TYPE)) }
    suspend fun abortFile(fileId: String) { send("DELETE", "/api/files/$fileId", null) }

    /** Ciphertext stream; caller closes. Blocking. */
    fun downloadFile(fileId: String): Response = call(req("/api/files/$fileId").get().build())

    fun wsRequest(): Request {
        val ws = server.replaceFirst("https://", "wss://").replaceFirst("http://", "ws://") + "/ws"
        return Request.Builder().url(ws)
            .header("Sec-WebSocket-Protocol", "pb, auth.${store.token}")
            .build()
    }
}
