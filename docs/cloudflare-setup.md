# Setting up selfpush on Cloudflare

This guide deploys your own selfpush relay to your Cloudflare account. For one person
it normally stays inside Cloudflare's free tier (see [Cost](#cost)).

The relay only ever sees encrypted data. Logins come from your own OpenID Connect
provider (for example Stalwart mail server, Authentik or Keycloak).

> **Status:** the server is ready. The extension and Android app sections will be
> filled in when those are released.

## What you need

- A Cloudflare account (free).
- Node.js 20 or newer, and git.
- An OpenID Connect provider you control that knows your email address. Stalwart's
  built-in OAuth/OIDC server works.
- For the Android app (later): a free Firebase project, used only to wake the phone.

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

## 4. Register selfpush with your login provider

Create an OAuth/OIDC client in your provider with these settings:

| Setting | Value |
|---|---|
| Client type | Public (no client secret), PKCE required |
| Grant type | Authorization code |
| Scopes | `openid email` |
| Redirect URIs | the extension and app URIs, listed in the extension and Android sections below |

**Stalwart:** create the client in the web admin, under the OAuth clients settings.
Then confirm discovery works:

```sh
curl https://mail.example.com/.well-known/openid-configuration
```

The response must contain a `userinfo_endpoint`. The address before
`/.well-known/...` is your **issuer**.

## 5. Configure the relay

Edit `server/wrangler.jsonc`:

```jsonc
"vars": {
  "RETENTION_DAYS": "7",                     // pushes and files are deleted after this
  "OIDC_ISSUER": "https://mail.example.com", // your issuer from step 4
  "ALLOWED_EMAIL": "you@example.com"         // who may pair devices; comma-separate several
}
```

Only accounts in `ALLOWED_EMAIL` can pair a device, even if other people have
accounts on your provider.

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

## 7. Android notifications (Firebase)

*Needed once the Android app is released.*

1. Create a project at <https://console.firebase.google.com> and add an Android app
   with the package name given in the Android section.
2. Go to **Project settings → Service accounts → Generate new private key**. This
   downloads a JSON file.
3. Store it as a Worker secret, then delete the file:
   ```sh
   npx wrangler secret put FCM_SERVICE_ACCOUNT < service-account.json
   ```

Firebase only receives a message ID that wakes the phone. It never sees the content.

## 8. Browser extension

*Coming soon.* You will install it from the Chrome Web Store or Firefox Add-ons, enter
your relay address, and sign in. Redirect URIs to add to your OIDC client in step 4:

- Chrome / Edge: `https://<extension-id>.chromiumapp.org/`
- Firefox: `https://<id>.extensions.allizom.org/`

The extension's settings page will show the exact values.

## 9. Android app

*Coming soon.* Redirect URI: `selfpush://oauth`.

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
