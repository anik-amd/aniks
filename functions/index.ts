/**
 * Live now-playing / last-played for the Now row.
 *
 * A visit to `/` runs this function. It reads the public ListenBrainz API —
 * `playing-now` first, then `listens` only if nothing is playing — and swaps
 * the contents between the now:music markers. The fragment is cached for 30
 * seconds at the edge, so a burst of visits is one API call. Nothing runs on a
 * timer. Any failure serves the static snapshot untouched.
 */

type Env = { LISTENBRAINZ_TOKEN?: string };
type Context = {
  request: Request;
  env: Env;
  next: () => Promise<Response>;
};

type Track = {
  artist: string;
  track: string;
  playedAt: string | null;
  art: string | null;
  artReason: string;
  recordingMbid: string | null;
  playing: boolean;
};

const USER = 'anik-amd';
const PROFILE = `https://listenbrainz.org/user/${USER}`;
const ROOT = `https://api.listenbrainz.org/1`;
const API = `${ROOT}/user/${USER}`;
const AGENT = 'aniks/1.0 ( https://aniks.pages.dev )';
const CACHE_SECONDS = 30;
const PLAYING_CACHE_SECONDS = 5;
const TIMEOUT_MS = 2_000;

const escape = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

const clean = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

/** Absolute, in the same timezone the build uses, so the two never disagree. */
const formatPlayed = (iso: string): string =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Dhaka',
  }).format(new Date(iso));

type Listen = {
  listened_at?: number;
  track_metadata?: {
    artist_name?: string;
    track_name?: string;
    mbid_mapping?: { caa_release_mbid?: string };
    additional_info?: {
      release_mbid?: string;
      recording_mbid?: string;
      origin_url?: string;
    };
  };
};

const UUID = /^[0-9a-f-]{36}$/i;
const caaUrl = (release: unknown): string | null =>
  typeof release === 'string' && UUID.test(release)
    ? `https://coverartarchive.org/release/${release}/front-250`
    : null;

/** YouTube Music listens carry the video url but no MusicBrainz id. */
const youtubeArt = (origin: unknown): string | null => {
  if (typeof origin !== 'string') return null;
  try {
    const url = new URL(origin);
    const id =
      url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v') ?? '';
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : null;
  } catch {
    return null;
  }
};

const readListen = (entry: Listen): Track | null => {
  const meta = entry.track_metadata;
  const artist = clean(meta?.artist_name);
  const track = clean(meta?.track_name);
  if (!artist || !track) return null;

  const stamp = Number(entry.listened_at);
  const playedAt = Number.isFinite(stamp) && stamp > 0 ? new Date(stamp * 1000).toISOString() : null;
  const release = meta?.mbid_mapping?.caa_release_mbid ?? meta?.additional_info?.release_mbid;
  const recording = meta?.mbid_mapping?.recording_mbid ?? meta?.additional_info?.recording_mbid;
  const youtube = youtubeArt(meta?.additional_info?.origin_url);

  return {
    artist,
    track,
    playedAt,
    art: caaUrl(release) ?? youtube,
    artReason: release ? 'listen' : youtube ? 'youtube' : 'none',
    recordingMbid: typeof recording === 'string' && UUID.test(recording) ? recording : null,
    playing: !playedAt,
  };
};

const getListens = async (path: string, params: Record<string, string> = {}): Promise<Listen[]> => {
  const url = new URL(`${API}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const response = await fetch(url.toString(), {
    headers: { 'user-agent': AGENT, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} from ListenBrainz`);

  const data = (await response.json()) as { payload?: { listens?: Listen[] } };
  const list = data?.payload?.listens;
  return Array.isArray(list) ? list : [];
};

/**
 * A listen often carries a recording id but no release id. The public metadata
 * endpoint fills that gap; unmapped listens need the token-gated name lookup.
 */
const fillArt = async (track: Track, token?: string): Promise<Track> => {
  if (track.art) return track;

  if (track.recordingMbid) {
    try {
      const url = new URL(`${ROOT}/metadata/recording/${track.recordingMbid}`);
      url.searchParams.set('inc', 'release');
      const response = await fetch(url.toString(), {
        headers: { 'user-agent': AGENT, accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) {
        const data = (await response.json()) as Record<string, any>;
        const entry = data?.payload?.[track.recordingMbid!];
        const art = caaUrl(entry?.release?.caa_release_mbid ?? entry?.release?.mbid);
        if (art) return { ...track, art, artReason: 'metadata' };
      }
    } catch {
      // An extra lookup is best-effort; the note is a fine fallback.
    }
  }

  if (!token) return { ...track, artReason: 'no-token' };
  try {
    const url = new URL(`${ROOT}/metadata/lookup/`);
    url.searchParams.set('artist_name', track.artist);
    url.searchParams.set('recording_name', track.track);
    url.searchParams.set('metadata', 'true');
    url.searchParams.set('inc', 'release');
    const response = await fetch(url.toString(), {
      headers: {
        'user-agent': AGENT,
        accept: 'application/json',
        authorization: `Token ${token}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { ...track, artReason: `lookup-${response.status}` };
    const data = (await response.json()) as Record<string, any>;
    const payload = data?.payload ?? data ?? {};
    const art = caaUrl(
      payload.release?.caa_release_mbid ??
        payload.metadata?.release?.caa_release_mbid ??
        payload.release_mbid,
    );
    return art ? { ...track, art, artReason: 'lookup' } : { ...track, artReason: 'lookup-empty' };
  } catch {
    return { ...track, artReason: 'lookup-error' };
  }
};

const currentTrack = async (token?: string): Promise<Track | null> => {
  const now = await getListens('playing-now');
  if (now.length > 0) {
    const playing = readListen(now[0]);
    if (playing) return fillArt({ ...playing, playing: true }, token);
  }

  const recent = await getListens('listens', { limit: '5' });
  for (const entry of recent) {
    const listen = readListen(entry);
    if (listen?.playedAt) return fillArt(listen, token);
  }
  return null;
};

/** Same markup the page builds, plus bars only while a track is playing. */
const render = (track: Track): string => {
  const label = track.playing ? 'Now playing' : 'Last played';
  const aria = `${track.track} by ${track.artist}, ${label.toLowerCase()}. Open my ListenBrainz profile`;
  const art = track.art
    ? `<img class="now-art" src="/now-art?u=${encodeURIComponent(track.art)}" alt="" width="64" height="64" loading="lazy" decoding="async">`
    : `<span class="now-art now-art-empty" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M9 17.5V6l10-2v11.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg></span>`;
  const badge = track.playing
    ? '<span class="now-play is-playing" aria-hidden="true"><i></i><i></i><i></i></span>'
    : '<span class="now-play" aria-hidden="true"><svg viewBox="0 0 12 12" fill="currentColor" focusable="false"><path d="M3 1.8v8.4L10 6z"/></svg></span>';
  const state = track.playing
    ? ''
    : `<span class="now-state"><time datetime="${escape(track.playedAt!)}">${escape(formatPlayed(track.playedAt!))}</time></span>`;

  return `<a class="now-player${track.playing ? ' is-playing' : ''}" data-now="${track.playing ? 'playing' : 'live'}" data-art="${track.artReason}" href="${PROFILE}" target="_blank" rel="noopener noreferrer" aria-label="${escape(aria)}"><span class="now-label">${label}</span><span class="now-row"><span class="now-art-wrap">${art}${badge}</span><span class="now-copy"><span class="now-track">${escape(track.track)}</span><span class="now-artist">${escape(track.artist)}</span>${state}</span></span></a>`;
};

const musicFragment = async (url: URL, token?: string): Promise<string | null> => {
  const cache = caches.default;
  const cacheKey = new Request(new URL('/__now-music', url).toString(), { method: 'GET' });

  const hit = await cache.match(cacheKey);
  if (hit) return hit.text();

  const track = await currentTrack(token);
  if (!track) return null;

  const fragment = render(track);
  // Playing state goes stale the moment the client stops, so cache it briefly.
  const ttl = track.playing ? PLAYING_CACHE_SECONDS : CACHE_SECONDS;
  try {
    await cache.put(
      cacheKey,
      new Response(fragment, { headers: { 'Cache-Control': `public, max-age=${ttl}` } }),
    );
  } catch {
    // A failed cache write still leaves a usable fragment for this request.
  }
  return fragment;
};

export const onRequest = async ({ request, env, next }: Context): Promise<Response> => {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== '/') return next();

  const response = await next();
  if (!response.headers.get('content-type')?.includes('text/html')) return response;

  let html = await response.text();
  let state = 'static';
  let reason = 'no-listen';

  // Cloudflare kept a trailing space in the dashboard variable name; trim it.
  const token =
    env.LISTENBRAINZ_TOKEN ??
    Object.entries(env).find(([key]) => key.trim() === 'LISTENBRAINZ_TOKEN')?.[1];

  try {
    const fragment = await musicFragment(url, token);
    if (fragment) {
      const patched = html.replace(
        /<!--now:music-->[\s\S]*?<!--\/now:music-->/,
        `<!--now:music-->${fragment}<!--/now:music-->`,
      );
      if (patched !== html) {
        html = patched;
        state = fragment.includes('data-now="playing"') ? 'playing' : 'live';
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
