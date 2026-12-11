package io.github.kaan88.selfpush.net

import kotlinx.serialization.Serializable

@Serializable data class RelayConfig(val issuer: String, val retentionDays: Int? = null, val vapidPublicKey: String? = null)
@Serializable data class Device(
    val id: String, val name: String, val kind: String, val created: Long = 0,
    val keyPub: String? = null, val keyId: String? = null, val keyMac: String? = null,
)
@Serializable data class DeviceKey(val pub: String, val keyId: String, val mac: String)
@Serializable data class KeyBox(val device: String, val epub: String, val box: String, val mac: String)
@Serializable data class NewRotation(val rid: String, val oldKeyId: String, val newKeyId: String, val boxes: List<KeyBox>)
@Serializable data class WaitingKey(
    val rid: String, val sender: String, val created: Long, val oldKeyId: String, val newKeyId: String,
    val epub: String, val box: String, val mac: String,
)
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
@Serializable data class FileParts(val size: Long, val completed: Boolean, val parts: List<Int> = emptyList())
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
