/**
 * Album art for the live track.
 *
 * The browser only ever loads images from our own origin, so the edge fetches
 * the thumbnail from the Cover Art Archive once and serves it from our URL.
 * Only that host is allowed, so this cannot be used as an open proxy. Tracks
 * without a MusicBrainz ID render a note instead.
 */

type Context = { request: Request };

const HOSTS = new Set(['coverartarchive.org', 'i.ytimg.com']);
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 12_000;

const AGENT = 'aniks/1.0 ( https://aniks.pages.dev )';

const fetchImage = async (url: string): Promise<Response | null> => {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': AGENT, accept: 'image/jpeg,image/png,image/webp' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const type = response.headers.get('content-type')?.split(';')[0].trim() ?? '';
    return type.startsWith('image/') ? response : null;
  } catch {
    return null;
  }
};

export const onRequest = async ({ request }: Context): Promise<Response> => {
  const target = new URL(request.url).searchParams.get('u');
  if (!target) return new Response('missing image', { status: 400 });

  let source: URL;
  try {
    source = new URL(target);
  } catch {
    return new Response('bad image', { status: 400 });
  }
  if (source.protocol !== 'https:' || !HOSTS.has(source.hostname)) {
    return new Response('blocked host', { status: 400 });
  }

  const cache = caches.default;
  const cacheKey = new Request(
    new URL(`/__now-art?u=${encodeURIComponent(source.toString())}`, request.url).toString(),
    { method: 'GET' },
  );

  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let image = await fetchImage(source.toString());

  // Some releases have no "front" image under that name. Ask CAA which image
  // they do have and use its 250px thumbnail, still served from our URL.
  if (!image) {
    const release = source.pathname.match(/^\/release\/([0-9a-f-]{36})\//i)?.[1];
    if (release) {
      try {
        const meta = await fetch(`https://coverartarchive.org/release/${release}`, {
          headers: { 'user-agent': AGENT, accept: 'application/json' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (meta.ok) {
          const data = (await meta.json()) as {
            images?: { thumbnails?: Record<string, string>; image?: string }[];
          };
          const thumb = data?.images?.[0]?.thumbnails?.['250'] ?? data?.images?.[0]?.image;
          if (thumb && /^([a-z0-9-]+\.)?archive\.org$/i.test(new URL(thumb).hostname)) {
            image = await fetchImage(thumb);
          }
        }
      } catch {
        // A missing listing is no worse than a missing front image.
      }
    }
  }

  if (!image) return new Response('no image', { status: 404 });

  const type = image.headers.get('content-type')!.split(';')[0].trim();
  const bytes = await image.arrayBuffer();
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
