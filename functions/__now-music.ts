import { musicPayload } from './_now';

type Context = { request: Request };

export const onRequest = async ({ request }: Context): Promise<Response> => {
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
  }

  const url = new URL(request.url);
  try {
    const payload = await musicPayload(url);
    const body = payload
      ? {
          fragment: payload.fragment,
          state: payload.state,
          key: `${payload.state}:${payload.track.artist}:::${payload.track.track}:::${payload.track.playedAt ?? ''}`,
        }
      : { fragment: null, state: 'static', key: 'static' };

    return new Response(JSON.stringify(body), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return new Response(JSON.stringify({ fragment: null, state: 'static', key: 'error' }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
};
