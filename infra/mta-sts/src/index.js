/** MTA-STS policy for byk.im (RFC 8461 §3.2). `mx` must match its MX records. */
const POLICY = [
  'version: STSv1',
  'mode: testing',
  'mx: mail.thundermail.com',
  'max_age: 86400',
  '',
].join('\n');

export default {
  fetch(request) {
    if (new URL(request.url).pathname !== '/.well-known/mta-sts.txt') {
      return new Response('Not found\n', { status: 404 });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed\n', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    return new Response(request.method === 'HEAD' ? null : POLICY, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
