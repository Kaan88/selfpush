# Setting up selfpush with Docker

This guide runs your own selfpush relay on a server you control, with Docker, instead of on
Cloudflare. It is the same relay with the same API: the browser extension, the Android app and
the web client work with either. State lives in SQLite and uploaded files sit on disk, both in one
volume.

The relay only ever sees encrypted data. Logins come from your own OpenID Connect provider (for
example Stalwart mail server, Authentik or Keycloak).

## What you need

- A server with Docker and Docker Compose, reachable from the internet (your phone has to reach it
  from outside your home network, and so does Google's push service for wake-ups).
- A domain name for it, such as `push.example.com`, and an HTTPS reverse proxy (Caddy, nginx,
  Traefik). The apps only talk to a relay over HTTPS.
- An OpenID Connect provider you control that knows your email address.
- Disk space for what you send within the retention window (7 days by default).

## 1. Get the code

```sh
git clone https://github.com/Kaan88/selfpush.git
cd selfpush
```

## 2. Check your login provider

This is the same as for Cloudflare: see
[step 4 of the Cloudflare guide](cloudflare-setup.md#4-check-your-login-provider). Your provider's
discovery document must have a `userinfo_endpoint`, and its `issuer` is what you set below.

## 3. Configure the relay

Edit `compose.yaml`:

| Setting | What it is |
|---|---|
| `OIDC_ISSUER` | Your login provider's issuer, for example `https://mail.example.com`. |
| `ALLOWED_EMAIL` | Who may add devices. Comma-separate several addresses. |
| `RETENTION_DAYS` | Days before pushes and their files are deleted (default 7). |

Optional:

| Setting | What it is |
|---|---|
| `PORT` | Port inside the container (default 8787). |
| `FCM_SERVICE_ACCOUNT_FILE` | Only for custom Android builds that use Firebase. Mount the service account JSON and give its path. |
| `WEB_DIR` | Set it to an empty value to turn off the web client at `/`. |

Only accounts in `ALLOWED_EMAIL` can add a device, even if other people have accounts on your
provider.

## 4. Start it

```sh
docker compose up -d --build
curl http://127.0.0.1:8787/health   # → ok
```

The relay listens on `127.0.0.1:8787` on the server, so only the reverse proxy can reach it.

## 5. Put HTTPS in front

The proxy has to pass WebSocket upgrades through (`/ws`) and allow request bodies of at least
9 MB (files are uploaded in 8 MiB parts). Give the relay its own (sub)domain: it expects `/api/` and `/ws`
at the root, so under a path such as `example.com/selfpush` the proxy has to strip that prefix.

**Caddy** gets a certificate by itself and passes WebSockets through without extra settings:

```
push.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

**nginx:**

```nginx
server {
    listen 443 ssl;
    server_name push.example.com;
    # ssl_certificate and ssl_certificate_key as usual

    client_max_body_size 64m;
    proxy_request_buffering off;
    proxy_buffering off;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 1h;
    }
}
```

Check it from another machine:

```sh
curl https://push.example.com/health   # → ok
```

## 6. Add your devices

From here on it is the same as for Cloudflare, with your own address as the relay URL:
[phone notifications](cloudflare-setup.md#7-phone-notifications),
[browser extension](cloudflare-setup.md#8-browser-extension),
[web client](cloudflare-setup.md#8b-web-client-any-browser-no-extension) (at
`https://push.example.com/`) and [Android app](cloudflare-setup.md#9-android-app).

## Updating

```sh
git pull
docker compose up -d --build
```

Your data and paired devices stay in the `selfpush-data` volume.

## Backups and moving

Everything is in the volume: `selfpush.db` (devices, pushes, the relay's Web Push key) and the
encrypted files. To back it up, stop the relay and copy the volume:

```sh
docker compose stop
docker run --rm -v selfpush_selfpush-data:/data -v "$PWD":/backup busybox tar czf /backup/selfpush-data.tgz -C /data .
docker compose start
```

Keep the volume when you move to another server: phones registered for wake-ups with the relay's
Web Push key, and a new key would mean registering them again (Settings → Register for wake-ups
again in the app).

There is no way to move data between a Cloudflare relay and a Docker relay. To switch, set up the
new relay and add your devices to it again; pushes are short-lived anyway.

## Running without Docker

The relay needs only Node.js 24 or newer, with no packages installed:

```sh
node web/build.mjs     # optional, for the web client (needs npm ci in server/ or extension/ first)
cd server
OIDC_ISSUER=https://mail.example.com ALLOWED_EMAIL=you@example.com DATA_DIR=/var/lib/selfpush npm start
```

## Troubleshooting

- **`sso rejected` when adding a device:** the email your provider returns from `userinfo` isn't in
  `ALLOWED_EMAIL`, or it's marked unverified. See the relay's log with `docker compose logs -f`.
- **Adding a device fails with a 500 error:** the relay can't reach
  `OIDC_ISSUER/.well-known/openid-configuration` from inside the container.
- **Pushes arrive only when an app is opened:** the WebSocket doesn't get through the proxy (check
  the `Upgrade` and `Connection` headers), or on Android the phone can't get wake-ups (see the
  app's Settings → Wake-ups).
- **Large files fail:** raise the proxy's body size limit (`client_max_body_size` in nginx).
