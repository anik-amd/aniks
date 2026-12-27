/**
 * Refreshes src/data/activity.json and the covers it points at.
 *
 * Runs on a daily schedule in CI, never during a build: the site reads the
 * committed snapshot, so a broken source can only make the snapshot older,
 * never break a deploy. Covers are self-hosted, named by content hash, and
 * pruned when nothing references them any more.
 *
 *   node scripts/fetch-activity.mjs
 *
 * Music comes from the public ListenBrainz endpoint for `anik-amd`, no key.
 * Books come from the Hardcover GraphQL API with a personal access token
 * (`HARDCOVER_TOKEN`) for the account named by `HARDCOVER_USERNAME`. Hardcover
 * is asked only for the currently-reading shelf (status_id 2), and answers an
 * empty list when nothing is being read, which is what hides the Reading block
 * on the site.
 *
 * Either source failing keeps the previous value in place and annotates the
 * run, so a frozen row is visible instead of silent.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const FILE = new URL('../src/data/activity.json', import.meta.url);
const COVERS = new URL('../public/covers/', import.meta.url);
const LB_USER = 'anik-amd';
const HARDCOVER_ENDPOINT = 'https://api.hardcover.app/v1/graphql';
const HARDCOVER_ORIGIN = 'https://hardcover.app';
const MAX_BOOKS = 3;
const TIMEOUT_MS = 20_000;
const MAX_IMAGE_BYTES = 400_000;
// ListenBrainz requires an identifying user-agent on every request.
const LB_UA = 'aniks/1.0 ( https://aniks.pages.dev )';
// Hardcover asks scripts to identify themselves too.
const HC_UA = 'aniks/1.0 ( https://aniks.pages.dev )';

const log = (message) => console.log(message);
const warn = (message) => console.warn(`warning: ${message}`);
// Keeps the block visible in the Actions summary instead of only in the log.
const annotate = (message) => console.log(`::warning title=activity::${message}`);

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

/** Remote text is untrusted: drop tags, decode entities, collapse space. */
const clean = (value) =>
  String(value ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/\s+/g, ' ')
    .trim();

const get = async (url, accept = 'text/html,application/xhtml+xml') => {
  const response = await fetch(url, {
    headers: { 'user-agent': LB_UA, accept },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response;
};

/** One GraphQL round trip. Returns `data`, or throws with the API's message. */
export const hardcoverQuery = async (query, variables, token) => {
  const response = await fetch(HARDCOVER_ENDPOINT, {
    method: 'POST',
    headers: {
      'user-agent': HC_UA,
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = body?.error_description || body?.error || body?.message || '';
    throw new Error(`Hardcover ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    throw new Error(`Hardcover query failed: ${body.errors[0]?.message ?? 'unknown error'}`);
  }
  return body?.data ?? null;
};

/**
 * Hardcover's `user_books` rows into the shape the page renders.
 *
 * The author is the first contribution, and the cover is the book image at the
 * largest size the API offers. Anything without a title and a slug is dropped,
 * because a book card with no link is useless.
 */
export const parseHardcover = (rows) => {
  if (!Array.isArray(rows)) return [];
  const books = [];
  const seen = new Set();

  for (const row of rows) {
    const book = row?.book ?? row;
    const title = clean(book?.title);
    const slug = clean(book?.slug);
    if (!title || !slug) continue;

    const url = `${HARDCOVER_ORIGIN}/books/${slug}`;
    if (seen.has(url)) continue;
    seen.add(url);

    const contributions = Array.isArray(book?.contributions) ? book.contributions : [];
    const author = contributions
      .map((entry) => clean(entry?.author?.name))
      .find((name) => name.length > 0);

    // `image.url` is relative on some rows, absolute on others.
    const raw = clean(book?.image?.url) || clean(book?.cached_image);
    const image = raw ? (raw.startsWith('http') ? raw : `${HARDCOVER_ORIGIN}${raw}`) : '';

    books.push({ title, author: author ?? '', url, image });
    if (books.length === MAX_BOOKS) break;
  }

  return books;
};

/**
 * Resolves the account's numeric id, which `user_books` is keyed by.
 *
 * The `username` column is `citext`, which Hasura refuses to compare against a
 * `String!` variable. The name is validated and quoted into the query instead,
 * which is the form Hardcover's own docs use.
 */
const hardcoverUserId = async (username, token) => {
  if (!/^[A-Za-z0-9_]+$/.test(username)) throw new Error(`invalid Hardcover username: ${username}`);
  const data = await hardcoverQuery(
    `{ users(where: {username: {_eq: "${username}"}}) { id } }`,
    {},
    token,
  );
  const id = data?.users?.[0]?.id;
  if (!Number.isInteger(id)) throw new Error(`no Hardcover account named ${username}`);
  return id;
};

/**
 * The currently-reading shelf. An empty shelf is a real answer, not an error:
 * it means nothing is being read, and the page hides the block.
 */
const readBooks = async () => {
  const username = process.env.HARDCOVER_USERNAME ?? '';
  const token = process.env.HARDCOVER_TOKEN ?? '';
  if (!username || !token) throw new Error('HARDCOVER_USERNAME or HARDCOVER_TOKEN is not set');

  const userId = await hardcoverUserId(username, token);
  const data = await hardcoverQuery(
    `query($id: Int!) {
      user_books(
        where: {user_id: {_eq: $id}, status_id: {_eq: 2}}
        order_by: {updated_at: desc}
        limit: ${MAX_BOOKS}
      ) {
        book {
          title
          slug
          image { url }
          contributions { author { name } }
        }
      }
    }`,
    { id: userId },
    token,
  );

  const books = parseHardcover(data?.user_books);
  log(`books: ${books.length} currently reading on Hardcover`);
  return books;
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

  // A failed fetch keeps the previous shelf; an empty shelf is a real answer
  // and clears it, which is how the Reading block hides when nothing is open.
  // Previous entries from the old Goodreads snapshot are not kept: the page
  // rejects them, so carrying them forward would only poison the build.
  const rawBooks = await readBooks().catch((error) => {
    warn(`books: ${error.message}`);
    annotate(`books: ${error.message}`);
    return (previous?.books ?? []).filter((book) =>
      /^https:\/\/(?:[a-z0-9-]+\.)?hardcover\.app\//.test(book?.url ?? ''),
    );
  });

  const books = [];
  for (const book of rawBooks) {
    const cover = book.image ? await storeImage(book.image, 'book') : (book.cover ?? null);
    books.push({ title: book.title, author: book.author, url: book.url, cover });
  }

  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const next = { updated: previous?.updated ?? null, checkedAt: now, music, books };
  const keep = new Set(
    [music?.art, ...books.map((book) => book.cover)]
      .filter(Boolean)
      .map((path) => path.split('/').pop()),
  );

  // Content comparison ignores both timestamps. `updated` records the last real
  // change; `checkedAt` is a once-a-day heartbeat so a quiet shelf still leaves
  // a trail the build can check freshness against.
  const comparable = (value) =>
    JSON.stringify({ ...value, updated: undefined, checkedAt: undefined });
  if (previous && comparable(previous) === comparable(next)) {
    await pruneCovers(keep);
    if ((previous.checkedAt ?? previous.updated ?? '').slice(0, 10) === today) {
      log('snapshot unchanged');
      return;
    }
    next.updated = previous.updated ?? null;
    await writeFile(FILE, `${JSON.stringify(next, null, 2)}\n`);
    log(`snapshot checked at ${next.checkedAt}`);
    return;
  }

  if (!music && books.length === 0) {
    warn('nothing to write, keeping the snapshot');
    return;
  }

  next.updated = now;
  await writeFile(FILE, `${JSON.stringify(next, null, 2)}\n`);
  await pruneCovers(keep);
  log(`snapshot updated at ${next.updated}`);
};

// Importing this file (the parser test does) must not touch the network.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
