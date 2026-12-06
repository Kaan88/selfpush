# Store listing: selfpush

## Name
selfpush

## Short description (max 132 characters)
Send notes, links and files between your browsers and phone through your own end-to-end encrypted relay.

## Long description
selfpush is a self-hosted, open-source alternative to Pushbullet-style "push to device" apps.

Send a note, the current tab, a link, an image address or a file from your browser to your
phone or your other browsers, and receive pushes from them as desktop notifications.

• End-to-end encrypted: everything is encrypted with AES-256-GCM on your device. Your relay
  only stores ciphertext, and the key never leaves your devices (pair them with a QR code).
• Self-hosted: you run your own relay (a free Cloudflare Worker is enough) and sign in with
  your own OpenID Connect login provider. There is no selfpush account and no developer server.
• Click a notification to copy a note, open a link or save a file.
• Right-click to send the selected text, a link, an image or the page.
• Files up to the relay's limit, uploaded in encrypted chunks.
• History of the last 50 pushes in the popup.

Setup: deploy the relay (see the project's README), open the extension's settings, enter your
relay address, sign in, and create a key (first device) or paste/scan the pairing code from a
device that is already paired.

Source code and setup guide: https://github.com/Kaan88/selfpush

## Category
Productivity (Chrome: "Workflow & Planning"; Firefox: "Other" / "Tabs")

## Permission justifications (Chrome Web Store)
- storage: settings, device token, encryption key and the local push history.
- notifications: shows incoming pushes.
- contextMenus: "Send selection / link / image / page" right-click entries.
- downloads: saves received files.
- identity: signs in with the user's own OpenID Connect provider (launchWebAuthFlow).
- alarms: a 30-second watchdog that re-opens the relay connection after the service worker restarts.
- activeTab: read the address and title of the current tab when you click "Send this tab" in the popup. Nothing is read otherwise.
- clipboardWrite / offscreen: copies a received note to the clipboard when its notification is
  clicked, and turns a decrypted file into a download (offscreen document, Chrome only).
- Optional host permission (https://*/*): requested at setup only for the user's own relay and
  login provider addresses, which the user types in.
- Optional host permission (http://127.0.0.1/*): only for login providers that refuse
  extension redirect URLs (RFC 8252 native-app rules). The login then runs in a normal tab that
  is redirected to http://127.0.0.1/selfpush-oauth; this permission lets the extension read that
  tab's URL to pick up the login code and close the tab. Nothing is sent to 127.0.0.1.

## Single purpose (Chrome)
Send and receive end-to-end encrypted notes, links and files between the user's own devices via
the user's self-hosted relay.

## Data usage disclosure
No data is collected by the developer. See privacy-policy.md.
