# MTA-STS policy host for byk.im

Serves `https://mta-sts.byk.im/.well-known/mta-sts.txt`, the policy that
tells sending mail servers to require encryption when they deliver to
`byk.im` ([RFC 8461](https://datatracker.ietf.org/doc/rfc8461/)).

Three DNS records work together with it:

| Record | Purpose |
| --- | --- |
| `_mta-sts.byk.im` TXT | Announces the policy. Its `id` tells senders when to fetch it again. |
| `mta-sts.byk.im` | This host. The deploy creates its DNS record and certificate. |
| `_smtp._tls.byk.im` TXT | Sets where TLS reports are sent. |

## Deploy

```bash
cd infra/jmap-bridge && npm ci
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
  npx wrangler deploy --config ../mta-sts/wrangler.toml
curl -i https://mta-sts.byk.im/.well-known/mta-sts.txt
```

## Changing the policy

The policy is in [`src/index.js`](src/index.js).

`mode: testing` reports failures without blocking mail. Change it to
`mode: enforce` once TLS reports show the `sts` policy with no failures.

After every change, deploy the Worker first and then set a new `id` in the
`_mta-sts.byk.im` TXT record.

`mx` must match the MX records of `byk.im`. In enforce mode, senders stop
delivering to a mail server that the policy does not list, so update the
policy before moving to another mail host.
