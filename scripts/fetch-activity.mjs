/**
 * Refreshes src/data/activity.json and the covers it points at.
 *
 * Runs on a daily schedule in CI, never during a build: the site reads the
 * committed snapshot, so a blocked scraper can only make the snapshot older,
 * never break a deploy. Covers are self-hosted, named by content hash, and
 * pruned when nothing references them any more.
 *
 *   node scripts/fetch-activity.mjs
 *
 * Goodreads removed its RSS feeds and now answers profile and review-list
 * pages with an AWS WAF JavaScript challenge (HTTP 202, ~2 KB stub) for
 * datacentre IPs. The shelf is read in three tiers:
 *
 *   1. the profile page,
 *   2. the review-list table for the currently-reading shelf,
 *   3. the public custom-widget endpoint, which still answers 200.
 *
 * The widget returns recently reviewed books whatever shelf is asked for, so
 * it is a degraded source: it keeps the block alive and fresh, and the run
 * says so with a `::warning` annotation. If all three fail the previous
 * snapshot is kept and the run is annotated, so a frozen shelf is visible
 * instead of silent.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const FILE = new URL('../src/data/activity.json', import.meta.url);
const COVERS = new URL('../public/covers/', import.meta.url);
const LB_USER = 'anik-amd';
const GOODREADS_USER = 'anik_amd';
const GOODREADS_ID = '78184444';
const GOODREADS_ORIGIN = 'https://www.goodreads.com';
const GOODREADS_PROFILE = `${GOODREADS_ORIGIN}/${GOODREADS_USER}`;
const GOODREADS_SHELF = `${GOODREADS_ORIGIN}/review/list/${GOODREADS_ID}?shelf=currently-reading&sort=date_added&order=d`;
const GOODREADS_WIDGET = `${GOODREADS_ORIGIN}/review/custom_widget/${GOODREADS_ID}.currently-reading`;
const MAX_BOOKS = 3;
const TIMEOUT_MS = 20_000;
const MAX_IMAGE_BYTES = 400_000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
// ListenBrainz requires an identifying user-agent on every request.
const LB_UA = 'aniks/1.0 ( https://aniks.pages.dev )';

const log = (message) => console.log(message);
const warn = (message) => console.warn(`warning: ${message}`);
// Keeps the block visible in the Actions summary instead of only in the log.
const annotate = (message) => console.log(`::warning title=activity::${message}`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

/** Scraped markup is untrusted: drop tags, decode entities, collapse space. */
const clean = (value) =>
  value
    .replace(/<[^>]*>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/\s+/g, ' ')
    .trim();

// Goodreads appends series as "Title (Series Name, #1)"; keep the book title.
const bookTitle = (value) => clean(value).replace(/\s*\([^()]*#\d+[^()]*\)\s*$/, '').trim();

const get = async (url, accept = 'text/html,application/xhtml+xml') => {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response;
};

/** Goodreads' bot wall is a JS challenge, not a 403: it answers 202 with a stub. */
export class ChallengeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChallengeError';
  }
}

const CHALLENGE_MARKERS = ['awswaf', 'gokuProps', 'challenge-container', 'AwsWafIntegration'];

export const isChallenge = (html, status) =>
  (status === 202 && html.length < 20_000) ||
  CHALLENGE_MARKERS.some((marker) => html.includes(marker));

/**
 * Two browser header sets, desktop then mobile. Same bytes, different
 * fingerprint: a datacentre IP is sometimes let through on one and not the
 * other, and the second attempt costs nothing.
 */
const BROWSERS = [
  {
    'user-agent': UA,
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'upgrade-insecure-requests': '1',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'sec-fetch-user': '?1',
  },
  {
    'user-agent': UA_MOBILE,
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
  },
];

/** Fetches HTML, retrying once per header set, and names the wall it hit. */
const fetchShelf = async (url) => {
  let lastError = null;
  for (const [index, headers] of BROWSERS.entries()) {
    if (index > 0) await sleep(1200);
    try {
      const response = await fetch(url, {
        headers: {
          ...headers,
          'accept-language': 'en-US,en;q=0.9',
          accept: 'text/html,application/xhtml+xml',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const html = await response.text();
      if (isChallenge(html, response.status)) {
        throw new ChallengeError(`AWS WAF challenge (${response.status}, ${html.length} bytes)`);
      }
      if (!response.ok) throw new Error(`${response.status} for ${url}`);
      return html;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error(`no response from ${url}`);
};

const toAbsolute = (href) => {
  try {
    const url = new URL(href, GOODREADS_ORIGIN);
    return url.hostname.endsWith('goodreads.com') ? url.href : '';
  } catch {
    return '';
  }
};

/** The biggest cover the shelf ships is a thumbnail; ask for 318px wide. */
const enlarge = (src) => src.replace(/\._S[XY]\d+_/, '._SX318_').replace(/\._SY\d+_/, '._SX318_');

const pushBook = (found, seen, book) => {
  if (!book.title || !book.url || seen.has(book.url)) return;
  seen.add(book.url);
  found.push(book);
};

/**
 * The widget endpoint returns a JavaScript string with escaped quotes and
 * escaped closing tags. Unescape it so the same markup rules apply.
 */
export const normalizeWidget = (html) =>
  html.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/<\\\//g, '</');

/**
 * Book entries from whichever markup is available.
 *
 *  - `updates`: `bookTitle` anchors on the profile and the review-list table.
 *  - `microdata`: `itemprop="name"` anchors, when those classes are renamed.
 *  - `widget`: `gr_custom_each_container_` blocks from the custom widget.
 *
 * Each anchor borrows its author and cover from a bounded window after it, so
 * an unrelated book cannot leak in.
 */
export const parseBooks = (html) => {
  const found = [];
  const seen = new Set();

  const anchorSources = [
    { name: 'updates', pattern: /<a\b[^>]*class="[^"]*\bbookTitle\b[^"]*"[^>]*>([\s\S]*?)<\/a>/g },
    { name: 'microdata', pattern: /<a\b[^>]*href="(\/book\/show\/[^"]+)"[^>]*itemprop="name"[^>]*>([\s\S]*?)<\/a>/g },
  ];

  for (const { name, pattern } of anchorSources) {
    pattern.lastIndex = 0;
    for (const match of html.matchAll(pattern)) {
      const href = name === 'microdata' ? match[1] : match[0].match(/href="([^"]+)"/)?.[1];
      const label = name === 'microdata' ? match[2] : match[1];
      const url = toAbsolute(href ?? '');
      const title = bookTitle(label ?? '');
      if (!url || !title) continue;

      // The author and the cover follow the title in every layout we have seen.
      const window = html.slice(match.index, match.index + 3000);
      const author = window.match(/<a\b[^>]*class="[^"]*\bauthorName\b[^"]*"[^>]*>([\s\S]*?)<\/a>/);
      const image = window.match(
        /(?:src|data-src)="(https:\/\/[^"]*?(?:images|books)[^"]*?\.(?:jpg|jpeg|png|webp)[^"]*)"/,
      );

      pushBook(found, seen, {
        title,
        author: author ? clean(author[1]) : '',
        url,
        image: image ? enlarge(image[1]) : '',
      });
      if (found.length === MAX_BOOKS) break;
    }
    if (found.length > 0) return found;
  }

  // Widget markup: one container per book, title, author and cover inside it.
  const blocks = normalizeWidget(html).split('gr_custom_each_container_').slice(1);
  for (const block of blocks) {
    const title = block.match(/gr_custom_title_"[\s\S]*?<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!title) continue;

    const author = block.match(/gr_custom_author_"[\s\S]*?<a\b[^>]*>([\s\S]*?)<\/a>/);
    const image = block.match(/<img\b[^>]*src="([^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/);

    pushBook(found, seen, {
      title: bookTitle(title[2]),
      author: author ? clean(author[1]).replace(/^by\s+/i, '') : '',
      url: toAbsolute(title[1].replace(/&amp;/g, '&')).split('?')[0],
      image: image ? enlarge(image[1]) : '',
    });
    if (found.length === MAX_BOOKS) break;
  }

  return found;
};

/**
 * Reads the currently-reading shelf. The profile and the review-list table are
 * authoritative; the widget is a last resort that keeps the block alive when
 * the bot wall closes both. A walled run never overwrites a good shelf.
 */
const readBooks = async () => {
  const shelfSources = [
    [GOODREADS_PROFILE, 'profile'],
    [GOODREADS_SHELF, 'shelf list'],
  ];

  let walled = false;
  const errors = [];

  for (const [url, label] of shelfSources) {
    let html;
    try {
      html = await fetchShelf(url);
    } catch (error) {
      if (error instanceof ChallengeError) walled = true;
      errors.push(`${label}: ${error.message}`);
      continue;
    }

    const books = parseBooks(html);
    if (books.length > 0) {
      log(`books: ${books.length} from the ${label}`);
      return books;
    }
    errors.push(`${label}: markup parsed to no books (${html.length} bytes)`);
  }

  // The widget does not honour the shelf parameter, so these are the latest
  // reviewed books rather than a verified reading shelf. Say so out loud.
  try {
    const html = await fetchShelf(GOODREADS_WIDGET);
    const books = parseBooks(html);
    if (books.length > 0) {
      const note = `reading shelf not readable (${errors.join('; ')}); using the widget fallback, which lists recently reviewed books`;
      warn(note);
      annotate(note);
      log(`books: ${books.length} from the widget fallback`);
      return books;
    }
    errors.push(`widget: markup parsed to no books (${html.length} bytes)`);
  } catch (error) {
    if (error instanceof ChallengeError) walled = true;
    errors.push(`widget: ${error.message}`);
  }

  throw new Error(
    `${walled ? 'blocked by the Goodreads bot wall' : 'no books found'}; keeping the previous shelf (${errors.join('; ')})`,
  );
};

const readMusic = async () => {
  const url = new URL(`https://api.listenbrainz.org/1/user/${LB_USER}/listens`);
  url.searchParams.set('limit', '5');

  const response = await fetch(url.toString(), {
    headers: { 'user-agent': LB_UA, accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} from ListenBrainz`);

  const data = await response.json();
  const list = Array.isArray(data?.payload?.listens) ? data.payload.listens : [];
  const entry = list.find((item) => Number(item?.listened_at) > 0);
  if (!entry) throw new Error('ListenBrainz returned no recent listen');

  const meta = entry.track_metadata ?? {};
  const track = clean(meta.track_name);
  const artist = clean(meta.artist_name);
  if (!track || !artist) throw new Error('ListenBrainz returned a listen without a name');

  // Cover Art Archive is keyed by MusicBrainz release IDs carried in the listen.
  const release = meta.mbid_mapping?.caa_release_mbid ?? meta.additional_info?.release_mbid;
  const image =
    typeof release === 'string' && /^[0-9a-f-]{36}$/i.test(release)
      ? `https://coverartarchive.org/release/${release}/front-250`
      : '';

  return {
    artist,
    track,
    playedAt: new Date(Number(entry.listened_at) * 1000).toISOString(),
    image,
  };
};

/**
 * Downloads one image and stores it under a content hash, so the same bytes
 * keep the same name and an unchanged day commits nothing. Returns the public
 * path, or null when the image is missing, too big, or not a format we serve.
 */
const storeImage = async (url, label) => {
  if (!url) return null;
  try {
    const response = await get(url, 'image/jpeg,image/png,image/webp');
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim();
    const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type];
    if (!extension) {
      warn(`cover: ${type || 'unknown type'} for ${label}`);
      return null;
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength < 1000 || bytes.byteLength > MAX_IMAGE_BYTES) {
      warn(`cover: ${bytes.byteLength} bytes for ${label}, skipped`);
      return null;
    }

    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 10);
    const name = `${label}-${hash}.${extension}`;
    await mkdir(COVERS, { recursive: true });
    await writeFile(new URL(name, COVERS), bytes);
    return `/covers/${name}`;
  } catch (error) {
    warn(`cover: ${error.message}`);
    return null;
  }
};

const readSnapshot = async () => {
  try {
    return JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    return null;
  }
};

/** Drops covers that nothing in the snapshot points at any more. */
const pruneCovers = async (keep) => {
  const files = await readdir(COVERS).catch(() => []);
  for (const file of files) {
    if (!keep.has(file)) {
      await rm(new URL(file, COVERS), { force: true });
      log(`pruned covers/${file}`);
    }
  }
};

const main = async () => {
  const previous = await readSnapshot();

  let music = previous?.music ?? null;
  music = await readMusic().catch((error) => {
    warn(`music: ${error.message}`);
    annotate(`music: ${error.message}`);
    return previous?.music ?? null;
  });

  if (music?.image) {
    music.art = await storeImage(music.image, 'art');
  } else if (music && music.art === undefined) {
    music.art = null;
  }
  if (music) delete music.image;

  const rawBooks = await readBooks().catch((error) => {
    warn(`books: ${error.message}`);
    annotate(`books: ${error.message}`);
    return previous?.books ?? [];
  });

  const books = [];
  for (const book of rawBooks) {
    const cover = book.image ? await storeImage(book.image, 'book') : (book.cover ?? null);
    books.push({ title: book.title, author: book.author, url: book.url, cover });
  }

  const next = { updated: previous?.updated ?? null, music, books };
  const keep = new Set(
    [music?.art, ...books.map((book) => book.cover)]
      .filter(Boolean)
      .map((path) => path.split('/').pop()),
  );

  // Compare without the timestamp so an unchanged day writes nothing.
  const comparable = (value) => JSON.stringify({ ...value, updated: undefined });
  if (previous && comparable(previous) === comparable(next)) {
    await pruneCovers(keep);
    log('snapshot unchanged');
    return;
  }

  if (!music && books.length === 0) {
    warn('nothing to write, keeping the snapshot');
    return;
  }

  next.updated = new Date().toISOString();
  await writeFile(FILE, `${JSON.stringify(next, null, 2)}\n`);
  await pruneCovers(keep);
  log(`snapshot updated at ${next.updated}`);
};

// Importing this file (the parser test does) must not touch the network.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
