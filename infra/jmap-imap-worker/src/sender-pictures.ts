import { getDomain } from 'tldts';
import { HttpError } from './http';

const LOOKUP_TIMEOUT = 3_000;
const PICTURE_SIZE = 96;
const MAX_PICTURE_BYTES = 256 * 1024;
const MAX_LOGO_BYTES = 128 * 1024;
const MAX_DNS_BYTES = 16 * 1024;
const RASTER_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const SVG_TYPES = ['image/svg+xml'];
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

interface Picture { type: string; bytes: Uint8Array<ArrayBuffer> }

function contentType(response: Response): string {
  const type = (response.headers.get('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase();
  // Libravatar labels JPEG pictures image/jpg.
  return type === 'image/jpg' ? 'image/jpeg' : type;
}

async function readLimited(response: Response, maximum: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maximum) return null;
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return size ? bytes : null;
}

/** Null means the provider has no usable picture. An outage throws. */
async function lookUp(url: string, types: string[], maximum: number): Promise<Picture | null> {
  const response = await fetch(url, {
    headers: { Accept: types.join(', ') }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT),
  });
  const type = contentType(response);
  if (response.ok && types.includes(type)) {
    const bytes = await readLimited(response, maximum);
    return bytes && { type, bytes };
  }
  await response.body?.cancel();
  if (response.status === 429 || response.status >= 500) throw new Error('Picture provider unavailable');
  return null;
}

/** The published BIMI logo address, null when the domain publishes none. */
async function bimiLogoUrl(domain: string): Promise<string | null> {
  const query = new URLSearchParams({ name: `default._bimi.${domain}`, type: 'TXT' });
  const answer = await lookUp(`https://cloudflare-dns.com/dns-query?${query}`, ['application/dns-json'], MAX_DNS_BYTES);
  if (!answer) throw new Error('DNS lookup unavailable');
  const { Status, Answer } = JSON.parse(new TextDecoder().decode(answer.bytes)) as {
    Status?: number; Answer?: { type?: number; data?: string }[];
  };
  // NOERROR and NXDOMAIN are the two conclusive answers.
  if (Status !== 0 && Status !== 3) throw new Error('DNS lookup failed');
  for (const { type, data } of Answer ?? []) {
    if (type !== 16 || typeof data !== 'string') continue;
    // A long TXT record arrives as several quoted strings that form one value.
    const record = data.replace(/"\s+"/g, '').replace(/^"|"$/g, '');
    if (!/^v=BIMI1\s*(?:;|$)/i.test(record)) continue;
    const location = /(?:^|;)\s*l=\s*([^;\s]+)/i.exec(record)?.[1];
    const url = location ? URL.parse(location) : null;
    if (url?.protocol === 'https:' && !url.username && !url.password && !url.port) return url.href;
  }
  return null;
}

async function bimiLogo(domain: string): Promise<Picture | null> {
  // Private suffixes keep one tenant of a shared host from showing the host's logo.
  const organization = getDomain(domain, { allowPrivateDomains: true });
  if (!organization) return null;
  for (const name of new Set([domain, organization])) {
    const url = await bimiLogoUrl(name);
    if (url) return lookUp(url, SVG_TYPES, MAX_LOGO_BYTES);
  }
  return null;
}

/**
 * The first published picture for a sender: Gravatar, Libravatar, then the
 * domain's BIMI logo. `hash` is the SHA-256 of the lower-cased address, so
 * the address itself never reaches this Worker or a provider.
 */
export async function senderPicture(hash: string, domain: string | null): Promise<Response> {
  if (!/^[a-f0-9]{64}$/.test(hash) || !domain || !DOMAIN.test(domain)) throw new HttpError(400, 'invalid_sender');
  const sources = [
    () => lookUp(`https://gravatar.com/avatar/${hash}?s=${PICTURE_SIZE}&d=404&r=g`, RASTER_TYPES, MAX_PICTURE_BYTES),
    () => lookUp(`https://seccdn.libravatar.org/avatar/${hash}?s=${PICTURE_SIZE}&d=404`, RASTER_TYPES, MAX_PICTURE_BYTES),
    () => bimiLogo(domain),
  ];
  let unavailable = false;
  for (const source of sources) {
    try {
      const picture = await source();
      if (picture) {
        return new Response(picture.bytes, { headers: {
          'Cache-Control': 'no-store', 'Content-Type': picture.type, 'X-Content-Type-Options': 'nosniff',
          // SVG opened as a document must not run in the webmail origin.
          'Content-Disposition': 'attachment', 'Content-Security-Policy': "default-src 'none'; sandbox",
        } });
      }
    } catch {
      unavailable = true;
    }
  }
  // Only a conclusive miss may be remembered by the browser.
  if (unavailable) throw new HttpError(503, 'pictures_unavailable');
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
