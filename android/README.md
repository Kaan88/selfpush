# selfpush for Android

Kotlin + Jetpack Compose client for the selfpush relay. Client contract: [`../docs/protocol.md`](../docs/protocol.md).

## Build

Requirements: JDK 17+ (21 tested) and the Android SDK (compileSdk 37 platform; build-tools are picked by AGP).
Point Gradle at the SDK with `ANDROID_HOME` or `android/local.properties` (`sdk.dir=...`, gitignored).

```sh
cd android
./gradlew assembleDebug          # app/build/outputs/apk/debug/app-debug.apk (id io.github.kaan88.selfpush.debug)
./gradlew testDebugUnitTest      # spec/vectors.json, streaming file crypto, RFC 8291 Appendix A
./gradlew assembleRelease        # minified; unsigned unless keystore.properties exists
./gradlew lintDebug
```

## Release signing

Create `android/keystore.properties` (gitignored); paths are relative to `android/`:

```properties
storeFile=selfpush-release.jks
storePassword=...
keyAlias=selfpush
keyPassword=...
```

Without the file `assembleRelease` produces `app-release-unsigned.apk`.

## How it works

| Piece | Where |
|---|---|
| Crypto (port of `spec/crypto.ts`), streaming file chunks | `crypto/Crypto.kt`, `crypto/FileStreams.kt` |
| Web Push decryption (RFC 8291 / 8188) | `crypto/WebPush.kt` |
| Sign-in: `/api/config`, OIDC discovery, dynamic client registration (cached per issuer, manual client ID fallback), PKCE in a Custom Tab, `io.github.kaan88.selfpush:/oauth` | `Account.kt`, `auth/Oidc.kt`, `ui/OAuthActivity.kt` |
| Secrets (device token, E2E key, Web Push private key) | `data/Store.kt` – AES-GCM with a non-exportable Android Keystore key |
| Wake-ups | `push/Wakeups.kt` (see below) |
| Push handling (dedupe, clipboard, notifications) | `push/PushHandler.kt` |
| Chunked upload / streaming download (WorkManager, foreground) | `work/UploadWorker.kt`, `work/DownloadWorker.kt` |
| Share target, QS tile, UI | `ui/` |

### Wake-ups

1. **Push through Google, without Firebase** (default). The app asks Play services for a token by intent
   (`com.google.android.c2dm.intent.REGISTER` / `com.google.iid.TOKEN_REQUEST` / bound messenger), with the
   relay's VAPID public key (`vapidPublicKey` from `/api/config`) as sender. The endpoint is
   `https://fcm.googleapis.com/fcm/send/<token>`; the app's own P-256 key and auth secret are sent with
   `PATCH /api/devices/me {"webPush": {...}}`. Messages arrive as `c2dm.intent.RECEIVE` broadcasts and are
   decrypted by the app (`{"pushId"}` only). No Google library is linked. The registration code is the one from
   the kweb mail app (`push/GoogleRegistration.kt`).
2. **UnifiedPush** (only if 1 fails and a distributor such as ntfy is installed), via `org.unifiedpush.android:connector`.
3. **Direct connection** (opt-in in Settings): a foreground service holding the relay WebSocket.

The app also catches up with `GET /api/pushes?since=` whenever it is opened.

### Clipboard from the background

Android 10+ restricts *reading* the clipboard to the focused app / default IME, but *writing*
(`ClipboardManager.setPrimaryClip`) is not restricted, so received notes/links are copied directly from the
push receiver's thread (posted to the main looper). Android 13+ shows its own "copied" confirmation.
The "Send clipboard" tile needs to *read*, so it starts a transparent activity (`ClipboardActivity`) that reads
the clipboard once it has window focus, sends it and closes.

### Files

Received files go to `Downloads/selfpush/` through MediaStore (Android 10+, no permission). On Android 8–9 they go to
the app's own external `Download/selfpush/` folder (no storage permission requested) and are opened through a FileProvider.
Files to send are first copied into the app cache (so the upload does not depend on a temporary URI grant), then
uploaded in 8 MiB encrypted parts, at most 3 in flight, each retried up to 3 times.

## F-Droid

- Single build, no flavors. No Google Play services / Firebase library: Play services is only talked to by
  Android intents when it is installed. All dependencies come from Maven Central and Google's Maven
  (AndroidX), all Apache-2.0/MIT-style: OkHttp, kotlinx.serialization, UnifiedPush connector (pulls in Tink),
  ZXing core and zxing-android-embedded.
- The dependency-info block is disabled (`dependenciesInfo`), and the Gradle wrapper distribution is pinned with a checksum.
- Metadata: `fastlane/metadata/android/en-US/` (versionCode 1, versionName 0.1.0).
- F-Droid may flag the "push through Google" path as an anti-feature (`NonFreeNet`); the app works without it
  (UnifiedPush or direct connection).
