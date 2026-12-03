/**
 * Artwork proxy.
 *
 * The browser only loads images from our own origin. The edge fetches the url
 * that the music source supplied — a Cover Art Archive release, or a
 * googleusercontent url from the YouTube Music player response — and serves it
 * from here. Hosts are fixed, so this cannot be used as an open proxy.
 */

type Context = { request: Request };

const HOSTS = new Set([
  'coverartarchive.org',
  'yt3.googleusercontent.com',
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
  'ggpht.com',
]);

const allowedHost = (host: string): boolean =>
  HOSTS.has(host) || host.endsWith('.ggpht.com') || host.endsWith('.mzstatic.com');
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 12_000;
const AGENT = 'aniks/1.0 ( https://aniks.pages.dev )';

export const onRequest = async ({ request }: Context): Promise<Response> => {
  const target = new URL(request.url).searchParams.get('u');
  if (!target) return new Response('missing image', { status: 400 });

  let source: URL;
  try {
    source = new URL(target);
  } catch {
    return new Response('bad image', { status: 400 });
  }
  const host = source.hostname.toLowerCase();
  if (source.protocol !== 'https:' || !allowedHost(host)) {
    return new Response('blocked host', { status: 400 });
  }

  const cache = caches.default;
  const cacheKey = new Request(
    new URL(`/__now-art?u=${encodeURIComponent(source.toString())}`, request.url).toString(),
    { method: 'GET' },
  );

  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let upstream: Response;
  try {
    upstream = await fetch(source.toString(), {
      headers: { 'user-agent': AGENT, accept: 'image/jpeg,image/png,image/webp' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return new Response('no image', { status: 502 });
  }

  const type = upstream.headers.get('content-type')?.split(';')[0].trim() ?? '';
  if (!upstream.ok || !type.startsWith('image/')) return new Response('no image', { status: 404 });

  const bytes = await upstream.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) {
    return new Response('no image', { status: 404 });
  }

  const response = new Response(bytes, {
    headers: {
      'content-type': type,
      'cache-control': 'public, max-age=86400, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
  try {
    await cache.put(cacheKey, response.clone());
  } catch {
    // Serving the bytes matters more than filling the cache.
  }
  return response;
};
