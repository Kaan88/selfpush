# Setting up selfpush on Cloudflare

This guide deploys your own selfpush relay to your Cloudflare account. For one person
it normally stays inside Cloudflare's free tier (see [Cost](#cost)).

The relay only ever sees encrypted data. Logins come from your own OpenID Connect
provider (for example Stalwart mail server, Authentik or Keycloak).

## What you need

- A Cloudflare account (free).
- Node.js 20 or newer, and git.
- An OpenID Connect provider you control that knows your email address. Stalwart's
  built-in OAuth/OIDC server works.

## 1. Get the code

```sh
git clone https://github.com/Kaan88/selfpush.git
cd selfpush/server
npm ci
```

## 2. Log in to Cloudflare

```sh
npx wrangler login
```

A browser window opens to approve access.

## 3. Create the file storage bucket

```sh
npx wrangler r2 bucket create selfpush-files
# Safety net: R2 itself deletes anything older than 8 days and stale half-uploads.
npx wrangler r2 bucket lifecycle add selfpush-files expire-all --expire-days 8 --abort-multipart-days 1
```

If you change `RETENTION_DAYS` (step 5), set `--expire-days` to that value plus one.
If you see an error about R2 not being enabled, open **R2** in the Cloudflare dashboard
once and accept the terms. R2 is free up to 10 GB but asks for a payment method.

## 4. Check your login provider

selfpush signs in with the authorization-code flow and PKCE, scope `openid`. Check that
your provider publishes its discovery document:

```sh
curl https://mail.example.com/.well-known/openid-configuration
```

The response must contain a `userinfo_endpoint`. The `issuer` value is what you'll
set in step 5.

- **If the response has a `registration_endpoint`** (Stalwart does): nothing else to do.
  The extension and the app register themselves the first time you sign in.
- **Otherwise:** create a public OAuth client yourself (no client secret, PKCE required,
  authorization-code grant). Use the redirect URIs listed in the extension and Android
  sections below, and enter the client ID in the extension and app settings.

## 5. Configure the relay

Store your provider and your email as Worker secrets. They stay out of the repository,
so you can keep your fork public:

```sh
npx wrangler secret put OIDC_ISSUER     # e.g. https://mail.example.com (the issuer from step 4)
npx wrangler secret put ALLOWED_EMAIL   # who may pair devices; comma-separate several
```

Only accounts in `ALLOWED_EMAIL` can pair a device, even if other people have
accounts on your provider. To change how long pushes are kept, edit `RETENTION_DAYS`
(default 7) in `server/wrangler.jsonc`.

If this is your very first deploy, Wrangler may ask to create the Worker first. Answer
yes, or run step 6 and then come back to this step.

## 6. Deploy

```sh
npx wrangler deploy
```

Wrangler prints your relay address, like `https://selfpush.<your-subdomain>.workers.dev`.
Check that it's running:

```sh
curl https://selfpush.<your-subdomain>.workers.dev/health   # → ok
```

**Optional custom domain:** in the dashboard go to **Workers & Pages → selfpush →
Settings → Domains & Routes** and add something like `push.example.com`.
The domain must be on Cloudflare.

## 7. Phone notifications

Nothing to set up. The relay creates its own Web Push (VAPID) key on first use, and the
Android app registers with Google’s push service using that key, without Firebase. This
is the same mechanism browsers use for web notifications. Google only ever sees an encrypted
wake-up containing a message ID.

On phones without Google Play services, the app can use a UnifiedPush distributor
(such as ntfy) or keep its own connection instead.

## 8. Browser extension

Install it from the Chrome Web Store or Firefox Add-ons, or build it yourself
(`extension/README.md`). Then open the extension's settings page:

1. **Relay:** enter your relay address (`https://selfpush.<you>.workers.dev`), or paste a
   `selfpush://pair?…` code from a paired device. Allow access to the site when asked.
2. **Sign in:** allow access to your login provider, then log in. If your provider supports
   dynamic client registration (Stalwart does), there's nothing to configure. Otherwise create
   a public OIDC client (no secret, PKCE, scope `openid`) with the redirect URL shown in the
   settings page under "Provider without dynamic client registration?", and enter its client ID:
   - Chrome / Edge: `https://<extension-id>.chromiumapp.org/`
   - Firefox: `https://<id>.extensions.allizom.org/`
   - Providers that only allow native-app redirects: `http://127.0.0.1/selfpush-oauth`
     (tick "My client uses the loopback URL"). Stalwart's dynamic registration picks this
     automatically.
3. **Key:** on your first device, click *This is my first device*. On every other device paste
   (or, on the phone, scan) the pairing code from *Show pairing code* on a paired device.

The settings page also lists your devices (revoke) and lets you sign out. Click the toolbar
icon to send a note, the current tab or a file; right-click a selection, link, image or page to
send it.

## 8b. Web client (any browser, no extension)

The relay also serves a web version of selfpush at its own address,
`https://selfpush.<you>.workers.dev/`. `npx wrangler deploy` builds it from `web/` each time.
Use it on a computer where you can't or don't want to install the extension.

1. Open the relay's address. It connects to that relay by itself.
2. **Sign in.** The page first tries dynamic client registration. If your provider refuses it, or
   has none, create a public client (no secret, PKCE, scope `openid`) whose redirect URL is the
   relay's address with a trailing `/`, and enter its client ID under "My login provider needs a
   client ID".
   - **Stalwart:** its dynamic registration accepts only loopback and app redirects, so it
     refuses the page's `https://` address. Create the client by hand in the web admin: add an
     OAuth client (a directory entry of type *OAuth client*) with an ID such as `selfpush-web`,
     the redirect URL `https://selfpush.<you>.workers.dev/` (with the trailing `/`) and no
     secret. Stalwart allows the page's calls from another origin (CORS) by default.
   - A provider that accepts only loopback redirects for every client can't be used by the web client.
3. **Key:** click *Ask to be approved* and approve the browser from your phone or another
   browser after checking that both show the same code, or paste a pairing code.

It sends and receives while its tab is open and catches up on everything when you open it again.
It can show system notifications while the tab is in the background (menu → Show notifications).
Because the page comes from your relay, you are trusting the relay with the code that handles
your key; the extension and the Android app don't need that trust.

## 9. Android app

Install the APK from [GitHub Releases](https://github.com/Kaan88/selfpush/releases), build it from `android/` (see `android/README.md`), or install it from F-Droid once it is listed.

1. In your login provider, if it does not support dynamic client registration, create a public
   client (no secret, PKCE) with the redirect URI `io.github.kaan88.selfpush:/oauth`, and enter its client ID under
   **Advanced** on the app's sign-in screen. With dynamic registration nothing needs to be set up.
2. Open the app, enter your relay URL (or scan the pairing code shown by a browser that is
   already set up), and sign in.
3. Encryption key: on your first device choose **create a new key**; on every other device scan
   the pairing code. The phone shows its own pairing code under **Settings → Show pairing code**,
   so you can pair a browser from it.
4. Wake-ups: on phones with Google Play services, pushes arrive through Google's push service
   using the relay's VAPID key, with no Firebase project and no Google library in the app. Google
   only sees an encrypted message ID. Without Play services, install a UnifiedPush distributor
   (for example ntfy) or turn on **Direct connection** in the app's settings.

Received notes and links are copied to the clipboard; files are saved to `Downloads/selfpush`.

## Updating

```sh
git pull
cd server && npm ci && npx wrangler deploy
```

Your data and paired devices stay in place.

## Cost

| Part | Free allowance | Above the allowance |
|---|---|---|
| Workers requests | 100,000 / day | $5/month plan |
| Durable Objects (SQLite) | included in the free plan | $5/month plan |
| R2 storage | 10 GB stored at any time | $0.015 per GB per month |
| R2 downloads | always free | — |

Because pushes are deleted after `RETENTION_DAYS`, you only pay for what was sent
within that window. For example, 1 GB a week with 7-day retention is about 1 GB stored: free.

## Troubleshooting

- **`sso rejected` when pairing:** the email your provider returns from `userinfo`
  isn't in `ALLOWED_EMAIL`, or it's marked unverified. Watch the live logs while
  pairing with `npx wrangler tail`.
- **Pairing fails with a 500 error:** the Worker can't reach
  `OIDC_ISSUER/.well-known/openid-configuration`. The provider must be reachable
  from the public internet.
