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

    fun call(r: Request): Response {
        val res = http.newCall(r).execute()
        if (res.code == 401 && r.header("Authorization") != null) {
            res.close()
            store.clearDevice()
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

    suspend fun pushesSince(since: Long): List<Push> = get("/api/pushes?since=$since", ListSerializer(Push.serializer()))
    suspend fun push(id: String): Push = get("/api/pushes/$id", Push.serializer())
    suspend fun deletePush(id: String) { send("DELETE", "/api/pushes/$id", null) }

    suspend fun createPush(p: NewPush): Push =
        json.decodeFromString(Push.serializer(), send("POST", "/api/pushes", json.encodeToString(NewPush.serializer(), p).toRequestBody(JSON_TYPE)))

    suspend fun createFile(cipherSize: Long): String =
        json.decodeFromString(FileCreated.serializer(), send("POST", "/api/files", buildJsonObject { put("size", cipherSize) }.body())).fileId

    suspend fun putPart(fileId: String, part: Int, data: ByteArray) {
        send("PUT", "/api/files/$fileId/parts/$part", data.toRequestBody("application/octet-stream".toMediaType()))
    }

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
