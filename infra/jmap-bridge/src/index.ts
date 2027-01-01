/**
 * stormbox-jmap-bridge: single Cloudflare Worker that fronts both
 * halves of Stormbox's JMAP transport on the jmap.* bridge hostnames.
 *
 *   jmap.*.thundermail.com    → HTTP /jmap/* + /.well-known/jmap
 *                                proxy with first-party CORS, plus
 *                                /jmap/ws WebSocket upgrade auth bridge
 *                                (credential-on-URL → Authorization)
 *   BRIDGE_ORIGIN             → same bridge for a self-hosted deployment
 *
 * The two halves share the same Cloudflare account, the same trust
 * boundary, the same observability-off requirement (Authorization
 * material flows on every request), and the same upstream selection
 * by hostname. Keeping them as one Worker keeps the auth-fronting
 * layer in a single auditable place — one wrangler.toml, one set of
 * routes, one set of strip-cookie / disable-logging knobs to verify.
 *
 * Dispatch is by request shape on the selected route: WebSocket
 * upgrades reach `ws.ts`; all other requests reach `http.ts`.
 * `*.workers.dev` is supported as a test mode and follows the same
 * dispatch rule so smoke tests can exercise either path from one
 * deployment.
 *
 * What this Worker does NOT do:
 *   - It is not same-origin with the SPA. The HTTP half handles
 *     CORS itself (preflight short-circuit + Allow-Origin echo for
 *     allowlisted origins). The paired SPAs remain separate deployments.
 *   - No logging. Observability is disabled in wrangler.toml so the
 *     bearer-bearing WebSocket upgrade URLs and the Authorization-
 *     bearing HTTP requests never land in Cloudflare Logs.
 *   - No caching. Streaming passthrough except for the small session
 *     document, which is parsed only to rewrite URLs back at us.
 *   - Upstream authentication comes from the caller's Thundermail session.
 */

import { classifyHost, selectRoute, type CustomRouteConfig } from './routes';
import { handleWebSocketUpgrade } from './ws';
import { handleHttpProxy } from './http';
import type { RelaySessionConfig } from './relay-session';

export default {
  async fetch(request: Request, env?: RelaySessionConfig & CustomRouteConfig & { BROWSER_SESSION_KEY?: string }): Promise<Response> {
    const url = new URL(request.url);
    const route = selectRoute(request, env);
    if (!route) {
      return new Response('Unknown host', { status: 404 });
    }

    const isUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';

    switch (classifyHost(url.hostname)) {
      case 'jmap':
      case 'workers-dev':
        return isUpgrade
          ? handleWebSocketUpgrade(request, route, env?.BROWSER_SESSION_KEY)
          : handleHttpProxy(request, route, env?.BROWSER_SESSION_KEY, env);
      default:
        return new Response('Unknown host', { status: 404 });
    }
  },
};
