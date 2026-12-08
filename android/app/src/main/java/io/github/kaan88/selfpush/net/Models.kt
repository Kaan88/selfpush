package io.github.kaan88.selfpush.net

import kotlinx.serialization.Serializable

@Serializable data class RelayConfig(val issuer: String, val retentionDays: Int? = null, val vapidPublicKey: String? = null)
@Serializable data class Device(val id: String, val name: String, val kind: String, val created: Long = 0)
@Serializable data class Registered(val id: String, val token: String)
@Serializable
data class Push(
    val id: String,
    val created: Long,
    val sender: String,
    val target: String? = null,
    val envelope: String,
    val file_id: String? = null,
)
@Serializable data class NewPush(val target: String?, val envelope: String, val fileId: String? = null)
@Serializable data class UpSub(val endpoint: String, val p256dh: String, val auth: String)
@Serializable data class FileCreated(val fileId: String)
@Serializable data class WsMessage(val t: String, val push: Push? = null, val id: String? = null)

@Serializable data class PairCreated(val id: String, val expires: Long)
@Serializable data class PairRequests(val requests: List<PairRequest>)
@Serializable data class PairRequest(val id: String, val name: String, val created: Long, val expires: Long, val state: String)
@Serializable data class PairDetails(
    val id: String,
    val state: String,
    val name: String,
    val commit: String,
    val approverPub: String? = null,
    val newPub: String? = null,
    val box: String? = null,
    val expires: Long,
)
