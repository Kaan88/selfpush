# selfpush

Self-hosted, end-to-end encrypted push between your Android phone and your browsers.
It's a small replacement for Pushbullet's messaging, running on infrastructure you own.

- Send **notes, links and files** from your phone to your browsers and back.
- Text arriving on the phone is **copied to the clipboard automatically**.
- **End-to-end encrypted** (AES-256-GCM). The relay stores only ciphertext and
  **deletes everything after a set number of days** (7 by default).
- **Sign in with your own OpenID Connect provider** (Stalwart, Authentik, Keycloak, …).
  No accounts held by anyone else.
- Runs on **Cloudflare Workers, Durable Objects and R2**: no server to maintain, and
  typically free for personal use.
- Large files are uploaded in encrypted 8 MiB chunks (up to 4 GiB). Send several files or a whole
  folder at once; an upload that stops carries on where it stopped. Pictures come with a small preview.
- A **web client** at your relay's address works in any browser, no extension needed.

## Status

| Part | State |
|---|---|
| Relay server (`server/`) | ✅ ready |
| Browser extension, Chrome/Edge/Firefox (`extension/`) | ✅ working; store listings pending |
| Android app (`android/`) | ✅ working; APK on GitHub Releases, F-Droid later |
| Web client (`web/`), served by the relay | ✅ new; for browsers without the extension |

## Setup

See **[docs/cloudflare-setup.md](docs/cloudflare-setup.md)**.

## How it works

```
 Android app ──HTTPS──► Cloudflare Worker ──► Durable Object (devices, encrypted pushes)
     ▲                                          │ WebSocket
     └── Web Push wake-up (push ID only)        ▼
                                   R2 (encrypted file chunks)   Browser extensions
```

- Each device signs in once through your OIDC provider. The relay then gives it its
  own token, which you can revoke on its own.
- The encryption key never touches the relay or your login provider. The first device
  creates it, and other devices receive it by scanning a QR code.

The full design, encryption format and API are in [docs/design.md](docs/design.md).

## Self-hosting outside Cloudflare

Not supported yet. The server keeps Cloudflare-specific code thin so that a
Docker/Node version can be added later. Contributions are welcome.

## License

MIT
