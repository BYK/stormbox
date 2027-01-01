/**
 * Upstream routing + CORS allowlist shared by every code path in
 * `stormbox-jmap-bridge`.
 *
 * The Worker terminates on production hostnames as Workers Custom
 * Domains:
 *
 *   jmap.stage-thundermail.com     → handle HTTP /jmap/* + /.well-known/jmap and /jmap/ws
 *   jmap.thundermail.com           → handle HTTP /jmap/* + /.well-known/jmap and /jmap/ws
 *   the host of BRIDGE_ORIGIN       → optional self-hosted deployment, set by Worker variables
 *
 * The Thunderbird-hosted SPA lives at `webmail.*.thundermail.com`
 * (plus the production-configured `alpha-app.thundermail.com`), and a
 * self-hosted SPA lives at `WEBMAIL_ORIGIN`. Because each SPA and its
 * bridge are NOT same-origin, the HTTP half handles CORS itself:
 * preflights are answered directly, and `Access-Control-*` headers
 * are merged into every response. The allowlist per route is the
 * SPA's webmail origin(s) plus localhost for vite dev hitting stage.
 */

export interface Route {
  /** Origin to forward upstream requests to. */
  upstream: string;
  /**
   * Externally-advertised origin Stalwart bakes into the JMAP
   * session document (apiUrl, uploadUrl, downloadUrl, eventSourceUrl,
   * WS capability URL). Rewritten on the response stream so the
   * SPA's subsequent calls go back through the bridge instead of
   * dereferencing the raw Stalwart hostname.
   */
  stalwartOrigin: string;
  /** Bridge origin for HTTP fields in the session document. */
  httpBridgeOrigin: string;
  /** Bridge origin for the WebSocket capability URL. */
  wsBridgeOrigin: string;
  /**
   * Origins permitted by `Access-Control-Allow-Origin`. The Worker
   * echoes back the request's `Origin` only when it is in this set;
   * otherwise CORS headers are omitted entirely (browser will
   * block the response from the JS context, which is the desired
   * behaviour for unrecognised origins).
   */
  allowedOrigins: ReadonlySet<string>;
  /**
   * The one origin that may exchange an app password for a session
   * cookie. Absent on the Thunderbird-hosted routes, which use OIDC.
   */
  browserSessionOrigin?: string;
}

/** Worker variables that configure a self-hosted bridge. */
export interface CustomRouteConfig {
  /** Public origin of this Worker. Its hostname must start with `jmap.`. */
  BRIDGE_ORIGIN?: string;
  /** Origin of the SPA paired with this bridge. */
  WEBMAIL_ORIGIN?: string;
  /** Origin of the JMAP server behind this bridge. */
  UPSTREAM_ORIGIN?: string;
}

const STAGE_DEV_ORIGINS = [
  'https://localhost:3000',
  'http://localhost:3000',
];

export const STAGE_ROUTE: Route = {
  upstream: 'https://mail.stage-thundermail.com',
  stalwartOrigin: 'https://mail.stage-thundermail.com',
  httpBridgeOrigin: 'https://jmap.stage-thundermail.com',
  wsBridgeOrigin: 'wss://jmap.stage-thundermail.com',
  allowedOrigins: new Set([
    'https://webmail.stage-thundermail.com',
    // Vite dev origins; lets devs run a local SPA build against
    // stage Stalwart through the bridge.
    ...STAGE_DEV_ORIGINS,
  ]),
};

export const PROD_ROUTE: Route = {
  upstream: 'https://mail.thundermail.com',
  stalwartOrigin: 'https://mail.thundermail.com',
  httpBridgeOrigin: 'https://jmap.thundermail.com',
  wsBridgeOrigin: 'wss://jmap.thundermail.com',
  // Prod allowlist is strict: the hosted prod-configured SPAs only,
  // no dev origins. alpha-app is the auto-deployed main build that
  // talks to the production backends.
  allowedOrigins: new Set([
    'https://webmail.thundermail.com',
    'https://alpha-app.thundermail.com',
  ]),
};

function isHttpsOrigin(value: string | undefined): value is string {
  return value !== undefined && URL.canParse(value)
    && new URL(value).protocol === 'https:' && new URL(value).origin === value;
}

/**
 * Route for a self-hosted deployment. Returns null unless all three
 * variables are exact https origins, so a partial or mistyped
 * configuration serves nothing.
 */
export function customRoute(config: CustomRouteConfig | undefined): Route | null {
  const { BRIDGE_ORIGIN: bridge, WEBMAIL_ORIGIN: webmail, UPSTREAM_ORIGIN: upstream } = config ?? {};
  if (!isHttpsOrigin(bridge) || !isHttpsOrigin(webmail) || !isHttpsOrigin(upstream)) return null;
  return {
    upstream,
    stalwartOrigin: upstream,
    httpBridgeOrigin: bridge,
    wsBridgeOrigin: bridge.replace(/^https:/, 'wss:'),
    allowedOrigins: new Set([webmail]),
    browserSessionOrigin: webmail,
  };
}

/**
 * Header that lets smoke tests against `*.workers.dev` pick the
 * prod upstream. Only honoured when the request reached the Worker
 * on a `*.workers.dev` hostname; bound production routes never
 * inspect it.
 */
export const TEST_UPSTREAM_HEADER = 'x-jmap-bridge-test-upstream';

export function selectRoute(request: Request, config?: CustomRouteConfig): Route | null {
  const host = new URL(request.url).hostname;
  if (host === 'jmap.thundermail.com') {
    return PROD_ROUTE;
  }
  if (host === 'jmap.stage-thundermail.com') {
    return STAGE_ROUTE;
  }
  if (host.endsWith('.workers.dev')) {
    const which = request.headers.get(TEST_UPSTREAM_HEADER)?.toLowerCase();
    return which === 'prod' ? PROD_ROUTE : STAGE_ROUTE;
  }
  const custom = customRoute(config);
  return custom && new URL(custom.httpBridgeOrigin).hostname === host ? custom : null;
}

export type HostKind = 'jmap' | 'workers-dev' | 'unknown';

export function classifyHost(host: string): HostKind {
  if (host.startsWith('jmap.')) return 'jmap';
  if (host.endsWith('.workers.dev')) return 'workers-dev';
  return 'unknown';
}
