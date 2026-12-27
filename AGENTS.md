# AGENTS.md

Rules for anyone (human or agent) changing this repository.

## What this is

Personal site for Anik Ahmed, statically pre-rendered with Astro. One page today; a
Markdown blog and project pages are planned.

## Constraints

- **Zero client JS in the source.** The only scripts the repo ships are the inline theme
  switcher and the tiny inline now-playing poller (polls `/__now-music`, swaps the Now
  fragment, no deps). Anything else needs a reason. The host may append a cookieless
  analytics beacon at the edge; that is configured outside the repo and never vendored here.
- **Two self-hosted fonts, no analytics libraries, no remote images.** Fraunces for the name and
  the quote, IBM Plex Sans for everything else. Both are subset to Latin and live in
  `public/fonts/` with their OFL licences. Nothing is fetched from a font CDN and no third
  family is added. Raster assets are `public/og.png` and the cover thumbnails in
  `public/covers/`. Covers are downloaded by the daily snapshot, named by content hash and
  never hotlinked from Hardcover, ListenBrainz or the Cover Art Archive.

## Stack

- Astro 7, static output, no adapter, no integrations
- Plain CSS in `src/styles/global.css` (no Tailwind, no CSS framework)
- Node >= 22.23.4 (Astro 7 requires it)

## Layout

```
src/consts.ts          site metadata, every link, the quote
src/data/activity.json the daily Now snapshot (bot-maintained)
src/data/activity.ts   validates that snapshot, drops anything malformed
src/data/github.json   the daily GitHub heatmap and commits snapshot (bot-maintained)
src/data/github.ts     validates that snapshot, drops anything malformed
src/layouts/Base.astro <head>, theme bootstrap, masthead, footer
src/components/        ThemeToggle
src/pages/index.astro  the single page
src/pages/404.astro    error page
src/styles/global.css  all styling
scripts/               fetch-activity.mjs, fetch-github.mjs (network), check-build.mjs (CI)
functions/             index.ts (live track swap), now-art.ts (art proxy)
public/covers/         hash-named cover thumbnails, refreshed daily
public/                robots.txt, sitemap.xml, _headers, favicon.svg, og.png
```

Links and copy live in `src/consts.ts`. Adding a link means editing that file, not the page.

## Snapshots

Both snapshots are read at build time; nothing fetches ListenBrainz, Hardcover or GitHub during
a build. CI runs `scripts/fetch-activity.mjs` and `scripts/fetch-github.mjs` once a day at 18:17
UTC (00:17 Asia/Dhaka), plus manual dispatch. Each snapshot carries `updated` (last real content
change) and `checkedAt` (a heartbeat written even when nothing changed), so a quiet shelf still
proves the refresh ran. Neither script ever fails a run — a blocked or broken source leaves the
previous snapshot in place. The build check warns when `checkedAt` is over 30 hours old and fails
past 60, so a stopped refresh is never silent for two days.

GitHub's `schedule` trigger is best-effort: this repo has seen slots arrive 7–17 hours late and
skip outright. `worker/` is the backstop. It wakes at 20:17 UTC, reads the two public snapshots
from raw.githubusercontent.com, and dispatches `ci.yml` with `persist: true` only when a
`checkedAt` is over 18 hours old. Anything unreadable means no dispatch, so a broken fetch never
starts a blind run. The refresh, the commit and the deploy still happen in GitHub Actions; the
Worker only knocks. Its `REFRESH_TOKEN` is a fine-grained PAT with `actions: write` on this repo
alone, synced from the `REFRESH_DISPATCH_TOKEN` secret by the deploy job, and it never touches
contents. `POST /run?force=1` on the Worker is the one-off proof that a real dispatch fires.

### Now

The Now section reads `src/data/activity.json`. Books come from Hardcover's GraphQL API
(`HARDCOVER_USERNAME` / `HARDCOVER_TOKEN`), asking only for the currently-reading shelf; an empty
shelf clears the list, which hides the Reading block. Music comes from the public ListenBrainz
listens endpoint for `anik-amd`, with no key. The same run downloads album art and book covers
into
`public/covers/`, names each file by a hash of its bytes and deletes any cover nothing points
at. That is why a cover path in the snapshot is always `/covers/<hash>.<ext>` and never a
remote URL.

### GitHub

The Latest commits block reads `src/data/github.json`: a contribution heatmap and the four most
recent active days of own public commits, grouped by date then repo, with bot and merge commits
excluded. Only the newest day's two commits show until the small "Show all" control is used;
that disclosure is CSS only. `scripts/fetch-github.mjs` uses `GITHUB_TOKEN` for the REST calls
and, when the `GH_CONTRIB_TOKEN` Actions secret is set (a classic PAT with `read:user`), GraphQL
for private plus public contribution levels. Without that secret it falls back to GitHub's
public contributions fragment. Only `{ date, level }` entries and public commit titles are
stored — never private repo names or messages.

The daily bot commit is the single exception to "never ship unreviewed work": it touches only
`src/data/activity.json`, `src/data/github.json` and `public/covers/`, and the same run builds,
tests and deploys the bytes it commits.

## Live track

`functions/index.ts` is a Pages Function on `/`. On a visit it reads ListenBrainz — `playing-now`
first, then `listens` unless something is playing — and swaps the block between the `now:music`
markers, caching the fragment for 30 seconds at the edge (5 while playing, so the state clears
quickly). `functions/__now-music.ts` serves the same fragment as JSON for the tiny client poller,
so an open page can pick up track changes without a full reload. Nothing runs on a timer; visits
and polls are the trigger. A playing track says "Now playing"; the triangle on the album art becomes
three CSS equalizer bars. Otherwise the line says "Last played" with the time. If ListenBrainz fails,
the static block is served untouched. The function writes `data-now` = `playing|live|static` and
appends `<!--now:edge-->` so the deploy smoke test can prove it ran.

`functions/now-art.ts` proxies the artwork url so the browser still loads images only from our
origin. It allows Cover Art Archive, YouTube Music googleusercontent hosts, and Apple mzstatic
artwork hosts; caches for a day; refuses anything over 1 MB.

Artwork resolution is a fallback chain: mapped CAA release, ListenBrainz recording metadata,
YouTube Music `/youtubei/v1/player` `videoDetails.thumbnail.thumbnails` (same shape Limusic/Metrolist
read, resized like those apps), iTunes Search artwork, then MusicBrainz recording search -> CAA.
No YouTube video-frame thumbnails, no guessed URLs.

Both deploy jobs check the repository out, because `wrangler pages deploy` bundles
`functions/` from the working directory. CI runs `wrangler pages functions build` before
uploading `dist`, so a broken function fails the build rather than the deploy.

## Commands

```
npm install
npm run build     # writes dist/
npm test          # scripts/check-build.mjs, checks dist/
```

## Pipeline

A pull request is built, tested and deployed as a preview. Once the preview is approved,
the pull request is merged and the same build ships. Never ship unreviewed work.

## Design contract

- Palette is driven by CSS custom properties. Do not hardcode colours; add a token and
  define it in all three blocks (`:root`, `:root[data-theme='dark']`, and the
  `prefers-color-scheme` media query). `light-dark()` is deliberately avoided — it
  resolved inconsistently across elements and broke contrast.
- Theme states are `system`, `light`, `dark`, stored in `localStorage` under `theme`.
  `system` means no `data-theme` attribute on `<html>`. The inline script in `Base.astro`
  must keep running before first paint to avoid a flash. One icon button cycles the three
  states: half-filled circle for system, sun for light, crescent for dark. The glyphs sit in
  one grid cell and cross-fade.
- Two families, no more: `--display` (Fraunces) carries the name, the quote and the 404;
  `--font` (IBM Plex Sans) carries body copy, headings and UI. Weight and size do the
  rest. Measure stays under ~65 characters.
- The name is the page's one large thing. Sections are separated by space, not by rules;
  section titles hang in a left column with their links in the right one. The quote is
  the page's one full-bleed field of colour (`--panel`), opened by an accent quotation mark.
- Latest commits is a full-width block between Now and Featured, opening with the same tiny
  11px sentence-case label as Now's groups; that label opens the GitHub profile. Dates hang in
  their own column on a single spine with an accent dot per day, and each day's repos and
  commits hang from CSS elbows. Commit items butt together so the spine never breaks between
  them. The list starts at the newest day's two commits; a small "Show more" pill sits on the
  left and unfolds the rest with a CSS-only height/opacity transition (a hidden checkbox, no
  script), and once open a "More on GitHub" exit appears on the right. The heatmap sits under it.
- Now is a coda to the intro, not a section: it starts close to the bio and stays one
  left-aligned cluster of two groups, each a tiny 11px sentence-case label over its
  content. The labels are also the exits — "Last played" opens the ListenBrainz profile (the
  whole player does), "Reading" opens the Hardcover profile — so there is no separate
  "See more" link. A lone book shows its cover, title and author; two or three show
  covers only and scroll sideways. Album art and covers share one shadow token and read
  as objects, not pictures in frames; covers lift on hover. Covers are the only images
  besides `og.png`, and the quote stays the page's only full-bleed panel.
- Links sit in a wrapped row with generous gaps and no separator glyph; underlines use
  the accent.
- Motion is CSS only: a 320ms colour fade on theme change, a 180ms icon swap, one colour-only
  `light-sweep` across the letters on first load (ListenBrainz flair, 2s, 0.1s stagger, never
  repeats), a slow 4.2s pulse on the 6px accent rule beside the name (`cursor-blink`), a 200ms
  lift on covers, and equalizer bars only while a track plays. Everything is disabled under
  `prefers-reduced-motion`.

## SEO invariants

Keep these intact when editing: canonical URL, `og:*` and `twitter:*` tags, JSON-LD
`Person` with `sameAs`, `public/sitemap.xml`, `public/robots.txt`, and a real 404 page
(without one, unknown paths answer 200).
