# Approve-to-pair (v0.1.1)

Adds a device without copying the pairing code. The new device logs in to the relay
(normal OIDC login, so it is already authenticated as the owner), then a device that
already holds the key approves it. The relay only ever sees public keys and an
encrypted box, and a 6-digit check code stops a tampered relay from inserting itself.

The QR / pasted `selfpush://pair` code stays as a fallback.

## Crypto

- Each side makes a one-time **ECDH P-256** key pair. Public keys travel as the
  65-byte uncompressed point (`0x04 || X || Y`), base64url without padding.
- `commit = SHA-256(newPub)` (raw bytes of the point), base64url.
- Shared secret: ECDH(own private, other public) → 32-byte X coordinate →
  **HKDF-SHA256** (salt = 32 zero bytes, info = `"selfpush-pair-v1"` UTF-8) → 32-byte
  AES-256-GCM key.
- `box` = base64url( `iv (12 bytes) || AES-GCM ciphertext+tag` ) of the 32-byte selfpush
  key, with **AAD = the request id** (UTF-8).
- **Check code** = first 4 bytes of `SHA-256("selfpush-pair-sas" || newPub || approverPub)`
  (string as UTF-8, keys as raw point bytes), read as big-endian uint32, `mod 1_000_000`,
  zero-padded to 6 digits, shown as `123 456`.

Why the commit: the new device publishes only a hash of its key first, so a relay
cannot pick its own keys after seeing the approver's key to make the codes collide.

## Flow and relay API

All endpoints are under the existing authenticated `/api/` routes (same auth as the
rest), handled in the Hub Durable Object. Requests live in DO memory/storage and expire
**5 minutes** after creation; expired ones are gone (404). At most 5 open requests.

1. New device: `POST /api/pair` `{ "commit": "<b64url>", "name": "Chrome on Windows" }`
   → `201 { "id": "<random 16-byte b64url>", "expires": <unix ms> }`.
   The relay then wakes all registered devices exactly as it does for a new push
   (websocket broadcast + push notification), using a message/event of type `"pair"`
   in place of the push payload. Clients that do not know `"pair"` ignore it.
2. Approver lists: `GET /api/pair` → `{ "requests": [ { "id", "name", "created", "expires", "state" } ] }`.
3. Approver accepts: `POST /api/pair/{id}/accept` `{ "pub": "<approverPub>" }`
   → 200. Only allowed in state `waiting` → becomes `accepted`.
4. New device polls `GET /api/pair/{id}` (every 2 s) →
   `{ "id", "state", "name", "commit", "approverPub"?, "newPub"?, "box"?, "expires" }`.
   Seeing `approverPub`, it reveals: `POST /api/pair/{id}/reveal` `{ "pub": "<newPub>" }`
   → 200, only in state `accepted`; the relay checks `SHA-256(pub) == commit` and
   rejects (400) otherwise; state becomes `revealed`. The new device now shows the
   check code.
5. Approver polls `GET /api/pair/{id}`; on `revealed` it verifies
   `SHA-256(newPub) == commit` itself (never trust the relay), shows the check code
   and asks: "Does the new device show 123 456?" On **Approve** it sends
   `POST /api/pair/{id}/key` `{ "box": "<b64url>" }` → state `done`.
   On **Reject**: `DELETE /api/pair/{id}` (either side may delete; also used to cancel).
6. New device sees `done` + `box`, decrypts, stores the key exactly as a pasted
   pairing code would, then `DELETE /api/pair/{id}`.

State machine: `waiting → accepted → revealed → done`; anything else → 409.
Every state change also triggers the `"pair"` wake so the other side can update
without waiting for its poll.

## UI

- **New device** (extension options page, Android setup screen), in the encryption
  key step: a primary button **"Approve from another device"**. It shows
  "Open selfpush on your phone or another browser and approve this device", then the
  check code once revealed, then "Paired". Cancel deletes the request.
- **Approver** (extension popup, Android main screen + notification): a banner
  "New device wants to join: Chrome on Windows" → Accept → shows check code →
  Approve / Reject. Android shows a notification on the `"pair"` wake; tapping it opens
  the app on the banner.
