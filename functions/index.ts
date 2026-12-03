/**
 * Live now-playing / last-played for the Now row.
 *
 * A visit to `/` runs this function. It reads the public ListenBrainz API and
 * swaps the block between the now:music markers. Artwork comes from the source
 * of the listen: a MusicBrainz release id when present, or the YouTube Music
 * player response's thumbnail list for listens submitted by YouTube Music
 * clients. No invented image urls, no token, no timer.
 */

type Context = {
  request: Request;
  next: () => Promise<Response>;
};

type Track = {
  artist: string;
  track: string;
  playedAt: string | null;
  art: string | null;
  originUrl: string | null;
  recordingMbid: string | null;
  playing: boolean;
};

const USER = 'anik-amd';
const PROFILE = `https://listenbrainz.org/user/${USER}`;
const ROOT = 'https://api.listenbrainz.org/1';
const API = `${ROOT}/user/${USER}`;
const AGENT = 'aniks/1.0 ( https://aniks.pages.dev )';
const CACHE_SECONDS = 30;
const PLAYING_CACHE_SECONDS = 5;
const STALE_PLAYING_MS = 8 * 60 * 1000;
const TIMEOUT_MS = 4_000;
const UUID = /^[0-9a-f-]{36}$/i;

const escape = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

const clean = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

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
    additional_info?: { origin_url?: string };
  };
};

const readListen = (entry: Listen): Track | null => {
  const meta = entry.track_metadata;
  const artist = clean(meta?.artist_name);
  const track = clean(meta?.track_name);
  if (!artist || !track) return null;

  const stamp = Number(entry.listened_at);
  const playedAt = Number.isFinite(stamp) && stamp > 0 ? new Date(stamp * 1000).toISOString() : null;
  const release = meta?.mbid_mapping?.caa_release_mbid;
  const recording = meta?.mbid_mapping?.recording_mbid;
  const origin = meta?.additional_info?.origin_url;

  return {
    artist,
    track,
    playedAt,
    art: typeof release === 'string' && UUID.test(release)
      ? `https://coverartarchive.org/release/${release}/front-250`
      : null,
    originUrl: typeof origin === 'string' ? origin : null,
    recordingMbid: typeof recording === 'string' && UUID.test(recording) ? recording : null,
    playing: !playedAt,
  };
};

const looksLikeImage = async (url: string): Promise<boolean> => {
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      headers: { 'user-agent': AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) {
      const type = response.headers.get('content-type') ?? '';
      return !type || type.startsWith('image/');
    }
    if (response.status !== 405 && response.status !== 403) return false;
  } catch {
    return false;
  }
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': AGENT, range: 'bytes=0-0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const type = response.headers.get('content-type') ?? '';
    return !type || type.startsWith('image/');
  } catch {
    return false;
  }
};

/** Limusic/Metrolist read the artwork url out of this response and resize it. */
const youtubeArtwork = async (origin: string | null): Promise<string | null> => {
  if (!origin) return null;
  let id = '';
  try {
    const url = new URL(origin);
    id = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v') ?? '';
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;

  const clients = [
    { name: 'WEB_REMIX', version: '1.20260213.01.00', id: '67' },
    { name: 'WEB', version: '2.20261101.01.00', id: '1' },
  ];

  for (const client of clients) {
    try {
      const response = await fetch('https://music.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': AGENT,
          origin: 'https://music.youtube.com',
          'x-goog-api-format-version': '1',
          'x-youtube-client-name': client.id,
          'x-youtube-client-version': client.version,
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: client.name,
              clientVersion: client.version,
              hl: 'en',
              gl: 'US',
            },
          },
          videoId: id,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) continue;

      const data = (await response.json()) as {
        videoDetails?: { thumbnail?: { thumbnails?: { url?: string; width?: number; height?: number }[] } };
      };
      const thumbs = data?.videoDetails?.thumbnail?.thumbnails ?? [];
      const square = thumbs
        .filter((item) => typeof item.url === 'string' && item.width && item.width === item.height)
        .sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0];
      const url = square?.url;
      if (url) return url.replace(/=w\d+-h\d+/, '=w256-h256').replace(/=s\d+/, '=s256');
    } catch {
      // try next client
    }
  }
  return null;
};

const itunesArtwork = async (artist: string, track: string): Promise<string | null> => {
  try {
    const term = `${artist} ${track}`.trim();
    if (!term) return null;
    const url = new URL('https://itunes.apple.com/search');
    url.searchParams.set('term', term);
    url.searchParams.set('media', 'music');
    url.searchParams.set('entity', 'song');
    url.searchParams.set('limit', '3');

    const response = await fetch(url.toString(), {
      headers: { 'user-agent': AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      results?: { artworkUrl100?: string; trackName?: string; artistName?: string }[];
    };
    const needleTrack = track.toLowerCase();
    const needleArtist = artist.toLowerCase();
    const results = Array.isArray(data?.results) ? data.results : [];
    const pick =
      results.find(
        (r) =>
          r.artworkUrl100 &&
          r.trackName?.toLowerCase().includes(needleTrack.slice(0, 12)) &&
          r.artistName?.toLowerCase().includes(needleArtist.slice(0, 6)),
      ) ?? results.find((r) => r.artworkUrl100);
    const art = pick?.artworkUrl100;
    if (typeof art !== 'string') return null;
    return art.replace(/\/\d+x\d+bb\./, '/600x600bb.');
  } catch {
    return null;
  }
};

const musicbrainzArtwork = async (artist: string, track: string): Promise<string | null> => {
  try {
    const query = `recording:"${track.replace(/"/g, '')}" AND artist:"${artist.replace(/"/g, '')}"`;
    const url = new URL('https://musicbrainz.org/ws/2/recording/');
    url.searchParams.set('query', query);
    url.searchParams.set('fmt', 'json');
    url.searchParams.set('limit', '5');

    const response = await fetch(url.toString(), {
      headers: { 'user-agent': AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      recordings?: { releases?: { id?: string }[] }[];
    };
    const releases = (data?.recordings ?? []).flatMap((r) => r.releases ?? []);
    for (const release of releases.slice(0, 5)) {
      if (typeof release.id !== 'string' || !UUID.test(release.id)) continue;
      const art = `https://coverartarchive.org/release/${release.id}/front-250`;
      if (await looksLikeImage(art)) return art;
    }
  } catch {
    // best-effort
  }
  return null;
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

const listenbrainzRecordingArt = async (recordingMbid: string | null): Promise<string | null> => {
  if (!recordingMbid) return null;
  try {
    const url = new URL(`${ROOT}/metadata/recording/${recordingMbid}`);
    url.searchParams.set('inc', 'release');
    const response = await fetch(url.toString(), {
      headers: { 'user-agent': AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Record<string, any>;
    const entry = data?.[recordingMbid] ?? data?.[recordingMbid.toLowerCase()];
    const release = entry?.release?.caa_release_mbid ?? entry?.release?.mbid;
    if (typeof release !== 'string' || !UUID.test(release)) return null;
    const art = `https://coverartarchive.org/release/${release}/front-250`;
    return (await looksLikeImage(art)) ? art : null;
  } catch {
    return null;
  }
};

const artCacheKey = (url: URL, track: Track): Request =>
  new Request(
    new URL(`/__now-art-cache?t=${encodeURIComponent(`${track.artist}:::${track.track}`.toLowerCase())}`, url).toString(),
    { method: 'GET' },
  );

const readCachedArt = async (url: URL, track: Track): Promise<string | null> => {
  try {
    const hit = await caches.default.match(artCacheKey(url, track));
    if (!hit) return null;
    const value = (await hit.text()).trim();
    return value || null;
  } catch {
    return null;
  }
};

const writeCachedArt = async (url: URL, track: Track, art: string): Promise<void> => {
  try {
    await caches.default.put(
      artCacheKey(url, track),
      new Response(art, { headers: { 'Cache-Control': 'public, max-age=86400' } }),
    );
  } catch {
    // cache miss is tolerable
  }
};

const resolveArt = async (url: URL, track: Track): Promise<string | null> => {
  if (track.art && (await looksLikeImage(track.art))) {
    await writeCachedArt(url, track, track.art);
    return track.art;
  }

  const lb = await listenbrainzRecordingArt(track.recordingMbid);
  if (lb) {
    await writeCachedArt(url, track, lb);
    return lb;
  }

  const yt = await youtubeArtwork(track.originUrl);
  if (yt) {
    await writeCachedArt(url, track, yt);
    return yt;
  }

  const itunes = await itunesArtwork(track.artist, track.track);
  if (itunes) {
    await writeCachedArt(url, track, itunes);
    return itunes;
  }

  const mb = await musicbrainzArtwork(track.artist, track.track);
  if (mb) {
    await writeCachedArt(url, track, mb);
    return mb;
  }

  return readCachedArt(url, track);
};

const playingSeenKey = (url: URL, track: Track): Request =>
  new Request(
    new URL(`/__now-playing-seen?t=${encodeURIComponent(`${track.artist}:::${track.track}`.toLowerCase())}`, url).toString(),
    { method: 'GET' },
  );

const readPlayingSeen = async (url: URL, track: Track): Promise<number | null> => {
  try {
    const hit = await caches.default.match(playingSeenKey(url, track));
    if (!hit) return null;
    const value = Number((await hit.text()).trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
};

const writePlayingSeen = async (url: URL, track: Track, seenAt: number): Promise<void> => {
  try {
    await caches.default.put(
      playingSeenKey(url, track),
      new Response(String(seenAt), { headers: { 'Cache-Control': 'public, max-age=1800' } }),
    );
  } catch {
    // stale guard is best-effort
  }
};

const stalePlaying = async (url: URL, track: Track): Promise<boolean> => {
  const now = Date.now();
  const seen = await readPlayingSeen(url, track);
  if (seen === null) {
    await writePlayingSeen(url, track, now);
    return false;
  }
  if (now - seen <= STALE_PLAYING_MS) return false;
  return true;
};

const currentTrack = async (url: URL): Promise<Track | null> => {
  const now = await getListens('playing-now');
  const playing = now.length > 0 ? readListen(now[0]) : null;

  let chosen: Track | null = playing;
  if (chosen?.playing && (await stalePlaying(url, chosen))) {
    chosen = null;
  }

  if (!chosen) {
    const recent = await getListens('listens', { limit: '5' });
    for (const entry of recent) {
      const listen = readListen(entry);
      if (!listen?.playedAt) continue;
      if (!chosen || (playing && listen.artist === playing.artist && listen.track === playing.track)) {
        chosen = listen;
        if (playing && listen.artist === playing.artist && listen.track === playing.track) break;
      }
    }
    if (!chosen && playing) {
      // Stale now-playing with no recent match: show it as last seen, not actively playing.
      chosen = { ...playing, playing: false, playedAt: null };
    }
  }

  if (!chosen) return null;
  const art = await resolveArt(url, chosen);
  return { ...chosen, art };
};

/** Same markup the page builds, plus bars only while a track plays. */
const render = (track: Track): string => {
  const label = track.playing ? 'Now playing' : 'Last played';
  const aria = `${track.track} by ${track.artist}, ${label.toLowerCase()}. Open my ListenBrainz profile`;
  const art = track.art
    ? `<img class="now-art" src="/now-art?u=${encodeURIComponent(track.art)}" alt="" width="64" height="64" loading="lazy" decoding="async">`
    : `<span class="now-art now-art-empty" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M9 17.5V6l10-2v11.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg></span>`;
  const badge = track.playing
    ? '<span class="now-play is-playing" aria-hidden="true"><i></i><i></i><i></i></span>'
    : '<span class="now-play" aria-hidden="true"><svg viewBox="0 0 12 12" fill="currentColor" focusable="false"><path d="M3 1.8v8.4L10 6z"/></svg></span>';
  const state = track.playing || !track.playedAt
    ? ''
    : `<span class="now-state"><time datetime="${escape(track.playedAt)}">${escape(formatPlayed(track.playedAt))}</time></span>`;

  return `<a class="now-player${track.playing ? ' is-playing' : ''}" data-now="${track.playing ? 'playing' : 'live'}" href="${PROFILE}" target="_blank" rel="noopener noreferrer" aria-label="${escape(aria)}"><span class="now-label">${label}</span><span class="now-row"><span class="now-art-wrap">${art}${badge}</span><span class="now-copy"><span class="now-track">${escape(track.track)}</span><span class="now-artist">${escape(track.artist)}</span>${state}</span></span></a>`;
};

const musicFragment = async (url: URL): Promise<string | null> => {
  const cache = caches.default;
  const cacheKey = new Request(new URL('/__now-music', url).toString(), { method: 'GET' });

  const hit = await cache.match(cacheKey);
  if (hit) return hit.text();

  const track = await currentTrack(url);
  if (!track) return null;

  const fragment = render(track);
  let ttl = track.playing ? PLAYING_CACHE_SECONDS : CACHE_SECONDS;
  if (!track.art) ttl = Math.min(ttl, 5);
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

export const onRequest = async ({ request, next }: Context): Promise<Response> => {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.pathname !== '/') return next();

  const response = await next();
  if (!response.headers.get('content-type')?.includes('text/html')) return response;

  let html = await response.text();
  let state = 'static';
  let reason = 'no-listen';

  try {
    const fragment = await musicFragment(url);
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
