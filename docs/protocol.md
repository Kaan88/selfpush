# selfpush client protocol

Everything a client (browser extension, Android app) needs. Server source: `server/src/`.
Reference crypto: `spec/crypto.ts`; test vectors: `spec/vectors.json` (every client must
pass them in its unit tests).

## 1. Setup and pairing

The user enters the **relay URL** (e.g. `https://selfpush.example.workers.dev`), or scans a
pairing QR code that contains it.

1. `GET {relay}/api/config` (no auth) → `{ "issuer": "https://mail.example.com", "retentionDays": 7, "vapidPublicKey": "<base64url P-256 point>" }`.
   The VAPID key is created by the relay on first use and never changes.
2. `GET {issuer}/.well-known/openid-configuration` → `authorization_endpoint`,
   `token_endpoint`, `registration_endpoint` (optional).
3. **Client ID.** If `registration_endpoint` exists, register once and cache the
   `client_id` per issuer (RFC 7591):
   ```json
   POST {registration_endpoint}
   { "client_name": "selfpush (Chrome)", "redirect_uris": ["<redirect>"],
     "token_endpoint_auth_method": "none", "grant_types": ["authorization_code", "refresh_token"],
     "response_types": ["code"] }
   → { "client_id": "...", ... }
   ```
   `refresh_token` is included because some providers (Stalwart) reject registrations
   without it; clients don't need to use refresh tokens.
   Providers that follow RFC 8252 native-app rules (Stalwart) answer
   `400 {"error":"invalid_redirect_uri"}` for https redirect URIs. The extension then
   registers the loopback redirect `http://127.0.0.1/selfpush-oauth` instead and caches
   `{client_id, mode: "identity" | "loopback"}` per issuer.
   Otherwise the user types a client ID into settings (and says whether it uses the
   loopback redirect).
4. **Login.** Authorization code + PKCE (S256), `scope=openid`, a random `state`.
   - Extension redirect: `chrome.identity.getRedirectURL()` (`https://<id>.chromiumapp.org/`
     on Chrome/Edge, `https://<hash>.extensions.allizom.org/` on Firefox), opened with
     `identity.launchWebAuthFlow`.
   - Extension, loopback mode: redirect `http://127.0.0.1/selfpush-oauth`. The
     authorization URL opens in a normal tab; the extension watches `tabs.onUpdated`
     (host permission `http://127.0.0.1/*` makes the URL visible) for the redirect, reads
     `code` and `state` from the URL and closes the tab. Nothing listens on 127.0.0.1.
   - Android redirect: `selfpush://oauth` (AppAuth or a Custom Tab plus an intent filter).
   - Exchange the code at `token_endpoint` (form-encoded `grant_type=authorization_code`,
     `code`, `redirect_uri`, `client_id`, `code_verifier`) → `access_token`.
5. **Register the device:** `POST {relay}/api/devices`
   `{ "ssoAccessToken": "<access_token>", "name": "Chrome on laptop", "kind": "browser" | "android" }`
   → `201 { "id", "token" }`. Errors: `403 {"error":"sso rejected"}` means the user isn't in
   the allow-list. Store `token` securely; drop the SSO token.
6. **Encryption key.**
   - First device ever (no key anywhere): generate 32 random bytes.
   - Other devices: scan the QR code shown by an already paired device:
     `selfpush://pair?server=<urlencoded relay>&key=<base64url, no padding>`.
   - There's no server-side way to check the key. When a pushed envelope fails to
     decrypt, show a "wrong key – re-pair" warning.
   - The extension shows the QR code in its options page (behind a "Show pairing code"
     click). Android shows it in settings too, so a phone can pair a new browser.
   - Both clients also allow pasting the pairing URI as text.
7. **Host permissions (extension).** The relay origin and the issuer's endpoint origins
   (discovery, registration, token) need optional host permissions, requested on a user click.

All later API calls use `Authorization: Bearer <device token>`. A `401` means the device was
revoked, so clear credentials and show sign-in again. A revoked device's WebSocket is closed
with code `4001`. Browsers can't see a 401 on the WebSocket handshake, so do an HTTP catch-up
before each reconnect.

### Approve-to-pair

After signing in, a new device can request the encryption key from a paired device.
The user compares a six-digit check code before approving the encrypted key transfer.
See [Approve-to-pair](pairing.md) for the API, state machine and cryptographic format.
Pairing wakes use `{"t":"pair","id":"<request id>"}` over WebSocket, Web Push and FCM.

## 2. API

| Method | Path | Body / result |
|---|---|---|
| GET | `/api/devices` | `[{id, name, kind, created, keyPub, keyId, keyMac}]` (the last three are `null` until the device publishes a device key) |
| PATCH | `/api/devices/me` | `{name?, webPush?: {endpoint, p256dh, auth}\|null, fcmToken?: string\|null, deviceKey?: {pub, keyId, mac}\|null}` (`unifiedPush` is accepted as an old name for `webPush`; `deviceKey`: [key-rotation.md](key-rotation.md)) |
| DELETE | `/api/devices/:id` (or `me`) | revoke (also drops new keys waiting for that device) |
| POST | `/api/keys` | `{rid, oldKeyId, newKeyId, boxes: [{device, epub, box, mac}]}`: a new key sealed for each remaining device (201; `409` if `rid` was used) |
| GET | `/api/keys` | new keys waiting for this device: `[{rid, sender, created, oldKeyId, newKeyId, epub, box, mac}]`, oldest first |
| DELETE | `/api/keys/:rid` | this device has taken (or rejected) that key |
| POST | `/api/pushes` | `{target?: deviceId\|null, envelope, fileId?}` → push (201). `409` if `fileId` is already used by another push (upload each file once per push); the same sender posting the same `fileId` again gets its existing push back (200), so a retry after a lost response is safe |
| GET | `/api/pushes?since=<ms>` | pushes visible to this device, oldest first, max 500 |
| GET | `/api/pushes/:id` | one push (used after a phone wake-up) |
| DELETE | `/api/pushes/:id` | deletes the push and its file everywhere (any of the user's devices may delete any push) |
| POST | `/api/files` | `{size}` (total **ciphertext** bytes) → `{fileId}` |
| PUT | `/api/files/:id/parts/:n` | raw body = encrypted chunk `n-1` (parts are **1-based**) |
| GET | `/api/files/:id/parts` | `{size, completed, parts: [n…]}`: the parts an unfinished upload already has, to resume it |
| POST | `/api/files/:id/complete` | after all parts are uploaded |
| GET | `/api/files/:id` | ciphertext, `Range` supported |
| DELETE | `/api/files/:id` | abort an upload (`409` once a push uses the file; delete the push instead) |

A push object looks like `{id, created (ms), sender (deviceId), target, envelope, file_id}`.
A push is visible to a device when `target` is null, or equals that device, or the device
sent it. Clients ignore pushes they sent when deciding whether to notify.

`created` is strictly increasing (unique per push), so `?since=<last created>` never skips one.

Limits: envelope ≤ 64 KiB (base64 text); file ≤ 4 GiB of ciphertext; each part > 0 bytes and
≤ 64 MiB; at most 10,000 parts.

Ciphertext size of a file with plaintext size `S` and chunk size `C`:
`S + 16 * ceil(S / C)` (a 0-byte file is one empty chunk of 16 bytes).
Upload parts in order. Retry a failed part up to 3 times. Up to 3 parts may be in flight at
once. When an upload stops (network gone, app closed), keep `fileId` and `noncePrefix` and resume later:
`GET /api/files/:id/parts`, then encrypt and send only the missing parts (the same key, prefix and index
give the same ciphertext). The relay deletes an unfinished upload after 24 hours.

## 3. Live updates

- **Browser:** WebSocket to `wss://{relay host}/ws` with subprotocols `["pb", "auth.<token>"]`.
  Messages are JSON: `{"t":"push","push":{...}}`, `{"t":"delete","id":"..."}`, `{"t":"pair","id":"..."}`
  and `{"t":"key"}` (a new key is waiting: `GET /api/keys`).
  Send the text `ping` every 20 s (the server answers `pong`); this also keeps an MV3
  service worker alive. On close, reconnect with backoff (1 s → 30 s), then catch up with
  `GET /api/pushes?since=<last created>`.
- **Android:** wake-ups go through **Google's push service, without Firebase**. This is
  the same route Chrome uses for Web Push: no Firebase project and no Google library, so
  F-Droid accepts it.
  1. Register with Play services: send `com.google.android.c2dm.intent.REGISTER` to
     `com.google.android.gms` with sender = `vapidPublicKey` (base64url, no padding) and a
     subtype `wp:<applicationId>#<uuid>`. The reply broadcast carries the token.
  2. The endpoint is `https://fcm.googleapis.com/fcm/send/<token>`. Generate a P-256 key pair
     and a 16-byte auth secret on the phone, then send
     `PATCH /api/devices/me {"webPush":{"endpoint","p256dh","auth"}}` (base64url).
  3. The relay sends Web Push (RFC 8291 aes128gcm, RFC 8292 VAPID, `Urgency: high`, so it
     arrives during Doze). The `c2dm.intent.RECEIVE` broadcast carries `rawData`; decrypt it
     to `{"pushId":"..."}`, fetch `GET /api/pushes/:id`, then decrypt the envelope. Other wake-ups
     are `{"t":"pair","id":"..."}` and `{"t":"key"}` (catch up, opening waiting keys first).
  4. Catch up with `?since=` whenever the app opens.

  Working reference: Kaan88/kweb-mail-for-stalwart (`GoogleRegistration.kt`).
  - **Fallbacks**, only without Play services: UnifiedPush (same `webPush` field) if a
    distributor is installed, otherwise an opt-in foreground service holding the WebSocket.
  - `fcmToken` (Firebase SDK) is only for custom builds with their own Firebase project.

## 4. Encryption

Key: 32 bytes, AES-256-GCM. All base64 is **standard with padding** unless marked base64url.

- **Envelope** = base64( iv[12 random] ‖ AES-GCM(key, iv, utf8(JSON(payload))) ), no AAD.
- **Payload** (JSON, `v: 1`):
  - `{v, type:"note", title?, body}`
  - `{v, type:"link", title?, body?, url}`
  - `{v, type:"file", title?, body?, file:{name, mime, size, chunkSize, noncePrefix}}`
    (`size` = plaintext bytes, `noncePrefix` = base64 of 8 random bytes). Images may add
    `thumb`: base64 of a JPEG preview, at most 320 px on its longest side and 24 KiB, which clients
    show in history and notifications. Clients check it starts like a JPEG and ignore it otherwise.
    Several files sent together are one push each, all with `group: {id, index, count}` (`id` random
    base64url, `index` 0-based); receivers may show and notify them as one item. Files from a folder
    also carry `path`, the relative path with `/` (e.g. `Photos/2026/a.jpg`); receivers save them under
    that path, after cleaning each part, and never outside their download folder.
- **File chunk i** (0-based, plaintext `chunkSize` = 8 MiB, the last one may be shorter):
  `AES-GCM(key, iv = noncePrefix ‖ uint32be(i), aad = [1 if last else 0])`, output ct‖tag.
  Upload chunk i as part `i+1`. Decrypt streaming: when downloading, split the ciphertext at
  `chunkSize + 16`.
- For a file push: upload and complete the file first, then `POST /api/pushes` with
  `fileId` and a `type:"file"` envelope.
- **Key rotation** (a new key after a device is revoked): [key-rotation.md](key-rotation.md). Clients keep
  up to 5 earlier keys and try them, newest first, on pushes the current key can't open.

## 5. Behaviour

- **Android, on receive:** note → copy `body` to the clipboard. Link → copy `url`. Show a
  notification either way (tap: open link / share text). File → download, decrypt into
  `Downloads/selfpush/`, notify (tap: open).
- **Browser, on receive:** a notification. Clicking it copies a note / opens a link /
  saves a file. Keep the last 50 items in local history in the popup; all files of one group count as one item (at most 1000 stored), so a whole received folder stays saveable.
- **Sending:** note, link (current tab), file. Optional target device (default: all).
- **Deleting** from history calls `DELETE /api/pushes/:id`.
