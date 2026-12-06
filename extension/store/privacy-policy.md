# selfpush privacy policy

_Last updated: 2026-12-07_

selfpush is a browser extension that sends notes, links and files between your own devices
through a relay server that **you** run.

## What the developer collects
Nothing. The developer of selfpush does not operate any server for the extension, does not
receive any of your data, and the extension contains no analytics, telemetry, advertising or
remotely loaded code.

## Where your data goes
- **Your own relay.** The content of every push (notes, links, page titles, files) is
  end-to-end encrypted on your device with AES-256-GCM before it is sent. The relay you
  configured stores only this ciphertext, plus technical metadata it needs to route it
  (device names, timestamps, sizes, which device sent a push to which). Pushes are deleted
  by the relay after its retention period (7 days by default) or when you delete them.
- **Your own login provider.** To register this browser with your relay, the extension signs
  you in with the OpenID Connect provider that your relay is configured with. That provider
  sees a normal login. The login token is sent once to your relay to verify it's you, and is
  then discarded.

The encryption key is stored only in the extension's local storage on your devices and is
shared between your devices only by a pairing code that you copy or scan yourself. Neither
the relay nor the developer can read your pushes.

## Stored on your computer
The relay address, a device token, the encryption key, and the last 50 pushes (decrypted, for
the history list) are kept in the extension's local storage. Signing out or removing the
extension deletes them.

## Permissions
Host access is requested only for the relay and login provider addresses you enter.

## Contact
Questions: open an issue at https://github.com/Kaan88/selfpush/issues
