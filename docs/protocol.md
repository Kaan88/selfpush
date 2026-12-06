# selfpush client protocol

Everything a client (browser extension, Android app) needs. Server source: `server/src/`.
Reference crypto: `spec/crypto.ts`; test vectors: `spec/vectors.json` (every client must
pass them in its unit tests).

## 1. Setup and pairing

The user enters the **relay URL** (e.g. `https://selfpush.example.workers.dev`), or scans a
pairing QR code that contains it.

1. `GET {relay}/api/config` (no auth) → `{ "issuer": "https://mail.example.com", "retentionDays": 7 }`
2. `GET {issuer}/.well-known/openid-configuration` → `authorization_endpoint`,
   `token_endpoint`, `registration_endpoint` (optional).
3. **Client ID.** If `registration_endpoint` exists, register once and cache the
   `client_id` per issuer (RFC 7591):
   ```json
   POST {registration_endpoint}
   { "client_name": "selfpush (Chrome)", "redirect_uris": ["<redirect>"],
     "token_endpoint_auth_method": "none", "grant_types": ["authorization_code"],
     "response_types": ["code"] }
   → { "client_id": "...", ... }
   ```
   Otherwise the user types a client ID into settings.
4. **Login.** Authorization code + PKCE (S256), `scope=openid`, a random `state`.
   - Extension redirect: `chrome.identity.getRedirectURL()` (`https://<id>.chromiumapp.org/`
     on Chrome/Edge, `https://<hash>.extensions.allizom.org/` on Firefox), opened with
     `identity.launchWebAuthFlow`.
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

All later API calls use `Authorization: Bearer <device token>`. A `401` means the device was
revoked, so clear credentials and show sign-in again.

## 2. API

| Method | Path | Body / result |
|---|---|---|
| GET | `/api/devices` | `[{id, name, kind, created}]` |
| PATCH | `/api/devices/me` | `{name?, fcmToken?: string\|null, unifiedPush?: {endpoint, p256dh, auth}\|null}` |
| DELETE | `/api/devices/:id` (or `me`) | revoke |
| POST | `/api/pushes` | `{target?: deviceId\|null, envelope, fileId?}` → push (201) |
| GET | `/api/pushes?since=<ms>` | pushes visible to this device, oldest first, max 500 |
| GET | `/api/pushes/:id` | one push (used after a phone wake-up) |
| DELETE | `/api/pushes/:id` | deletes the push and its file everywhere |
| POST | `/api/files` | `{size}` (total **ciphertext** bytes) → `{fileId}` |
| PUT | `/api/files/:id/parts/:n` | raw body = encrypted chunk `n-1` (parts are **1-based**) |
| POST | `/api/files/:id/complete` | after all parts are uploaded |
| GET | `/api/files/:id` | ciphertext, `Range` supported |
| DELETE | `/api/files/:id` | abort an upload |

A push object looks like `{id, created (ms), sender (deviceId), target, envelope, file_id}`.
A push is visible to a device when `target` is null, or equals that device, or the device
sent it. Clients ignore pushes they sent when deciding whether to notify.

Ciphertext size of a file with plaintext size `S` and chunk size `C`:
`S + 16 * ceil(S / C)` (a 0-byte file is one empty chunk of 16 bytes).
Upload parts in order. Retry a failed part up to 3 times. Up to 3 parts may be in flight at
once.

## 3. Live updates

- **Browser:** WebSocket to `wss://{relay host}/ws` with subprotocols `["pb", "auth.<token>"]`.
  Messages are JSON: `{"t":"push","push":{...}}` and `{"t":"delete","id":"..."}`.
  Send the text `ping` every 20 s (the server answers `pong`); this also keeps an MV3
  service worker alive. On close, reconnect with backoff (1 s → 30 s), then catch up with
  `GET /api/pushes?since=<last created>`.
- **Android:** wake-ups via **UnifiedPush** (any distributor, e.g. the ntfy app).
  Register, then send `PATCH /api/devices/me` with `unifiedPush` =
  `{endpoint, p256dh, auth}` (Web Push keys, base64url). The relay sends an RFC 8291
  encrypted body `{"pushId":"..."}`. Fetch `GET /api/pushes/:id`, then decrypt. Also catch
  up with `?since=` when the app opens.
  - **Fallback** when no distributor is installed: an opt-in foreground service holding
    the same WebSocket as the browser (with a permanent notification).
  - Firebase (FCM) is deliberately not used: FCM tokens only work with the publisher's
    Firebase project, which self-hosters don't have. `fcmToken` stays in the API for
    custom builds.

## 4. Encryption

Key: 32 bytes, AES-256-GCM. All base64 is **standard with padding** unless marked base64url.

- **Envelope** = base64( iv[12 random] ‖ AES-GCM(key, iv, utf8(JSON(payload))) ), no AAD.
- **Payload** (JSON, `v: 1`):
  - `{v, type:"note", title?, body}`
  - `{v, type:"link", title?, body?, url}`
  - `{v, type:"file", title?, body?, file:{name, mime, size, chunkSize, noncePrefix}}`
    (`size` = plaintext bytes, `noncePrefix` = base64 of 8 random bytes)
- **File chunk i** (0-based, plaintext `chunkSize` = 8 MiB, the last one may be shorter):
  `AES-GCM(key, iv = noncePrefix ‖ uint32be(i), aad = [1 if last else 0])`, output ct‖tag.
  Upload chunk i as part `i+1`. Decrypt streaming: when downloading, split the ciphertext at
  `chunkSize + 16`.
- For a file push: upload and complete the file first, then `POST /api/pushes` with
  `fileId` and a `type:"file"` envelope.

## 5. Behaviour

- **Android, on receive:** note → copy `body` to the clipboard. Link → copy `url`. Show a
  notification either way (tap: open link / share text). File → download, decrypt into
  `Downloads/selfpush/`, notify (tap: open).
- **Browser, on receive:** a notification. Clicking it copies a note / opens a link /
  saves a file. Keep the last 50 items in local history in the popup.
- **Sending:** note, link (current tab), file. Optional target device (default: all).
- **Deleting** from history calls `DELETE /api/pushes/:id`.
