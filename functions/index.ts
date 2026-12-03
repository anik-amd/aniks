/**
 * Live now-playing / last-played for the Now row.
 *
 * A visit to `/` runs this function. It reads the public ListenBrainz API and
 * swaps the block between the now:music markers. Artwork comes from the source
 * of the listen: a MusicBrainz release id when present, or the YouTube Music
 * player response's thumbnail list for listens submitted by YouTube Music
 * clients. No invented image urls, no token, no timer.
 */

import { musicPayload } from './_now';

type Context = {
  request: Request;
  next: () => Promise<Response>;
};

export const onRequest = async ({ request, next }: Context): Promise<Response> => {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== '/') return next();

  const response = await next();
  if (!response.headers.get('content-type')?.includes('text/html')) return response;

  let html = await response.text();
  let state = 'static';
  let reason = 'no-listen';

  try {
    const payload = await musicPayload(url);
    if (payload) {
      const patched = html.replace(
        /<!--now:music-->[\s\S]*?<!--\/now:music-->/,
        `<!--now:music-->${payload.fragment}<!--/now:music-->`,
      );
      if (patched !== html) {
        html = patched;
        state = payload.state;
        reason = state;
      }
    }
  } catch {
    // A broken edge call must never take the page down: keep the snapshot.
    reason = 'error';
  }

  if (state === 'static') {
    html = html.replace('<a class="now-player"', '<a class="now-player" data-now="static"');
  }
  html = html.replace('</body>', '<!--now:edge--></body>');

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('etag');
  headers.set('cache-control', 'public, max-age=0, must-revalidate');
  headers.set('x-now', state);
  headers.set('x-now-reason', reason);

  return new Response(html, { status: response.status, headers });
};
