# selfpush web client

A web page that does what the extension does, for browsers where the extension can't be installed:
sign in, get the key (approve-to-pair or a pairing code), send notes, links, files and folders,
receive while the tab is open, download and decrypt files, follow key rotations.

The relay serves it at `/` (`server/wrangler.jsonc` → `assets`); `npx wrangler deploy` and
`wrangler dev` build it first with `node ../web/build.mjs`. It reuses the extension's modules
(`extension/src`), with `src/platform.ts` standing in for the extension APIs (storage is
`localStorage`). It needs no packages of its own: the build uses the esbuild that `server/` or
`extension/` installed.

Limits compared with the extension: nothing runs while the tab is closed (it catches up on
open), there is no clipboard auto-copy or context menu, it can't approve other devices yet,
and login needs a provider that accepts the page's https redirect (on Stalwart, a client created
by hand: see `docs/cloudflare-setup.md`, step 8b). The page is served by your
relay, so the relay is trusted with the code that handles the key.

Type checks run with the extension's (`extension/tsconfig.json` includes `../web/src`).
