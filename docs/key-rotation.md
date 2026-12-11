# Key rotation

All devices share one 32-byte key `K`. Revoking a device stops the relay from serving it, but a copy of `K`
(on the revoked phone, or wherever it went) could still read anything the relay stores later. So after a
revoke, the device that revoked it **rolls a new key** to the devices that remain. The relay only passes
sealed boxes along: it can't read the new key, and it can't forge or redirect a box, because each box is
MACed under the old key.

Reference code: `spec/crypto.ts` (key rotation part), `extension/src/rotation.ts`,
`android/.../crypto/KeyRotation.kt` and `KeyRoller.kt`. Test vectors: `keyRotation` in `spec/vectors.json`.

## Building blocks

All HKDF is HKDF-SHA256 with a salt of 32 zero bytes. `‖0‖` is a single 0x00 byte between fields.
base64url is without padding.

- `keyId(K) = base64url(first 8 bytes of SHA-256("selfpush-key-id" ‖ K))`: tells keys apart without revealing them.
- `macKey(K) = HKDF(ikm = K, info = "selfpush-mac-v1", 32 bytes)`.

## Device keys

Each device makes a long-term P-256 key pair the first time it has `K`, and publishes it:

```
PATCH /api/devices/me {"deviceKey": {"pub": base64url(65-byte point), "keyId": keyId(K),
  "mac": base64url(HMAC-SHA256(macKey(K), "selfpush-device-key-v1" ‖0‖ deviceId ‖0‖ pub))}}
```

It publishes again whenever its key changes (the MAC is per key). Other devices only trust a device key whose
`keyId` is their current key's and whose MAC checks out: a relay without `K` can't put its own key in.

## Rolling a new key

The rotating device, after `DELETE /api/devices/:id`:

1. Reads `GET /api/devices`. Devices with a valid device key get the new key; the others (an older app, or a
   device that hasn't been online since the last key change) are listed for the user to pair again.
2. Makes `K'` (32 random bytes) and `rid` (16 random bytes, base64url).
3. For each device `d` with public key `P`: an ephemeral P-256 pair `(e, E)`,
   `w = HKDF(ikm = ECDH(e, P), info = "selfpush-rotate-v1", 32)`,
   `box = iv[12] ‖ AES-256-GCM(w, iv, K', aad = rid ‖0‖ d)` (60 bytes),
   `mac = HMAC-SHA256(macKey(K), "selfpush-rotate-v1" ‖0‖ rid ‖0‖ d ‖0‖ keyId(K') ‖0‖ E ‖0‖ box)`.
4. `POST /api/keys {rid, oldKeyId: keyId(K), newKeyId: keyId(K'), boxes: [{device, epub: E, box, mac}]}`.
   The relay wakes those devices with `{"t":"key"}` (WebSocket and phone wake-up).
5. Switches to `K'`, keeps `K` as an old key, and publishes its device key again under `K'`.

## Taking a new key

On `{"t":"key"}`, and at the start of every catch-up, a device reads `GET /api/keys` and, oldest first:

1. Finds the key whose `keyId` is `oldKeyId` among its current and old keys. None: skip.
2. Checks `mac` with that key, decrypts the box with its device key, and checks `keyId(K') == newKeyId`.
3. If the old key is its current key, it switches to `K'` and publishes its device key again. If the box is
   for a key it no longer uses, `K'` is only added to its old keys for reading.
4. `DELETE /api/keys/:rid`, whatever the outcome.

If two devices roll the same key at the same time, each device moves to whichever new key has the lower
`keyId` (a box whose old key is the one it just left, with a lower new `keyId` than its current one, is
adopted). Every device keeps the other new key for reading, so nothing is lost while they converge.

## Old keys

Clients keep up to 5 earlier keys and try them, newest first, on pushes the current key can't open. A file
is decrypted with the key that opened its push. Pushes expire after the retention period, so old keys stop
mattering after that. Pairing a device with a pairing code or approve-to-pair gives it the current key only.

## Limits

- A revoked device that kept `K` can still read pushes sent before the rotation, for as long as the relay
  keeps them. Rotation protects what comes after.
- Devices without a device key can't get the new key; the user pairs them again.
- Boxes waiting longer than the retention period are deleted, so a device that stays offline that long must
  pair again.
- A rotation whose `POST /api/keys` reached the relay but whose answer was lost leaves the rolling device on
  `K` while the others move on; it learns the new key only if it is paired again. A retry rolls yet another
  key. (Planned fix: keep the pending rotation and repost the same `rid`.)
- Boxes carry no sequence number. A relay that kept an old box can serve it again; a device ignores it while
  it still holds the box's new key, but after that key has left its five old keys, a replayed box from a
  concurrent roll of the key it just left could move it back to that older key. (Planned fix: a generation
  counter inside the MAC.)
