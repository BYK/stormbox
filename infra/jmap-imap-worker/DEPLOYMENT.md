# Cloudflare deployment

The `stormbox-jmap-imap` Worker serves a JMAP endpoint on `workers.dev` and the
Attention inbox API on the web app's own hostname. The examples use
`webmail.example.com` for the app and `example.com` for its Cloudflare zone.

## Configure and deploy the Worker

From this directory in the development container, use an authenticated Wrangler
session with Workers Scripts edit access and the correct Cloudflare account.
The app's route also requires Zone read and Workers Routes edit access.

```sh
npm ci
npm run typecheck
npm test
npm run build
npx wrangler deploy --var PUBLIC_ORIGIN:https://webmail.example.com
npx wrangler secret put RELAY_ACCESS_TOKEN
npx wrangler secret put IMAP_ACCOUNTS
npx wrangler secret put IMAP_ACCOUNT_ENCRYPTION_KEY
npx wrangler secret put RELAY_SESSION_KEY
npx wrangler deploy --route "webmail.example.com/api/imap/v1/*" --route "webmail.example.com/api/push/*"
```

`PUBLIC_ORIGIN` is the exact origin of the web app. Wrangler keeps the value
from the first deploy, so later deploys do not need `--var`.

The generic JMAP endpoint uses a relay access token of at least 32 random
characters. With a [self-hosted JMAP bridge](../jmap-bridge/README.md#self-hosted-bridge),
the bridge authorizes Attention from the current owner's sign-in.
Set the same randomly generated, base64-encoded 32-byte `RELAY_SESSION_KEY`
on both Workers. Existing browser pairings and push subscriptions created
before the signing key was configured need to be established again.
Self-hosted installations without a session issuer can enter the relay
access token to pair the browser.

Set `IMAP_ACCOUNT_ENCRYPTION_KEY` separately to a random, base64-encoded 32-byte
value. Keep that key stable across deployments so Workers can read passwords
for accounts added in Attention. Managed account credentials are encrypted in
the account registry Durable Object. They remain available to paired browsers
until the account is removed. The deployment represents one operator trust
boundary. Paired browsers on the same deployment share its managed accounts.

Set optional `IMAP_ACCOUNTS` to a JSON array of operator-configured accounts.
Passwords for those accounts stay in the Worker secret.

```json
[
  {
    "id": "work",
    "email": "you@example.net",
    "name": "Work",
    "imap": {
      "host": "imap.example.net",
      "port": 993,
      "mode": "tls",
      "user": "you@example.net",
      "password": "app-password"
    }
  }
]
```

Use `"mode": "starttls"` and the server's explicit-TLS port when appropriate.
Use a public IMAP hostname with a publicly trusted certificate. Keep account
IDs stable for the same mailbox login so the gateway continues to use its
existing Durable Object. Use a new ID when changing the provider or login.
Accounts added from Attention use TLS on port 993 or STARTTLS on port 143.
Gmail uses `imap.gmail.com` on port 993 and a Google app password. Changes to
an existing account's login endpoint require removing and adding the account
again. A new app password can replace an existing password in place.

### Google Workspace IMAP with OAuth

Create a **Web application** OAuth client in [Google Auth Platform](https://console.cloud.google.com/auth/clients).
For a Workspace-only client, use an Internal app in the organization's Google
Cloud project. The Workspace administrator can control whether the client can
access Gmail. [Google OAuth app states and administrator controls](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)
For a personal Google Cloud project, use an External audience and add the
Workspace address as a test user. External apps in Testing receive
seven-day refresh tokens for this mail scope. The Workspace policy
still governs access. [Google OAuth token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

Register this authorized redirect URI, with the app's own origin.

```text
https://webmail.example.com/api/imap/v1/oauth/google/callback
```

Authorize the `openid`, `email`, and `https://mail.google.com/` scopes.
Google requires the full mail scope for user-authorized IMAP connections.
[Gmail XOAUTH2 documentation](https://developers.google.com/workspace/gmail/imap/xoauth2-protocol)

Set `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` as secrets on
`stormbox-jmap-imap`. The account manager offers **Connect with Google** when
the Worker has both values and supports the existing encrypted account registry.
The Worker stores the refresh token in that registry and exchanges it for
short-lived access tokens for IMAP. **Reconnect Google** obtains a fresh
grant for the same account. Gmail app passwords remain available in the
account manager.

For Web Push, set `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, and
`WEB_PUSH_VAPID_SUBJECT`. Configure the `/api/push/*` route when the Worker is
ready to serve it. When adding this route with Wrangler, pass both routes
in the same deployment command so the existing IMAP route remains bound.
Deploy the Worker and web app together when moving from generic new-mail
alerts to Smart Inbox notifications. After the first Inbox snapshot, the
Worker sends an encrypted sender, subject, and message excerpt only when new
IMAP mail adds a Needs attention bundle. Browsers using the optional local
model receive only rule-confirmed actions. Primary JMAP mail continues to
refresh through the app's JMAP connection while the app is open.

## Publish the app

Build the web app with `npm run build` and publish `dist` on the origin set in
`PUBLIC_ORIGIN`.

Route `webmail.example.com/api/imap/v1/*` to `stormbox-jmap-imap` in the app's
zone. The route applies only to that path prefix, so the static host continues
to serve mail and the PWA. The JMAP server continues to serve the primary
account and Sieve rules.

The same route serves sender pictures at `/api/imap/v1/sender-pictures/*`.
Deploy the Worker before the web app. Each new sender costs one Worker
request and at most five provider lookups, and the browser keeps the answer
for days. The lookup needs no binding, secret, or paid feature.

Check the published app and API paths:

```sh
curl --silent --show-error --head https://webmail.example.com/
curl --silent --show-error --include https://webmail.example.com/api/imap/v1/health
curl --silent --show-error --include https://webmail.example.com/api/imap/v1/accounts
```

The app returns HTML, the health endpoint returns JSON, and the accounts
endpoint requires a bearer token or a paired browser. Open **Attention → IMAP accounts**
to add an account and open a message from it. Attention can update IMAP stars and
read state. Delete requires an IMAP server that advertises `MOVE` and a
mailbox marked `\Trash`. Independent JMAP clients can use
`/.well-known/jmap` on the `workers.dev` URL emitted by Wrangler with the relay
access token as a bearer credential. The preview covers mailbox and message
reads for operator-configured accounts.

A paired browser can discover its linked accounts at `GET /api/imap/v1/jmap/session`.
The session points to `POST /api/imap/v1/jmap` for mailbox and message methods,
including `Email/set` updates to `$seen`, `$flagged`, and supported IMAP
keywords. Send one keyword patch per message and include the paired cookie
and the webmail origin. Stormbox's offline outbox uses the existing relay
adapter for mailbox moves and other mail operations.
