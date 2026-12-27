/**
 * Offline tests for the parsers in scripts/fetch-activity.mjs.
 *
 * No network: every case runs against saved markup, including the AWS WAF
 * challenge stub Goodreads now answers a datacentre fetch with. Run with
 * `npm test` (after a build) or straight up:
 *
 *   node scripts/test-activity.mjs
 */
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isChallenge, parseBooks, normalizeWidget } from './fetch-activity.mjs';

const errors = [];
let checks = 0;

const test = (name, fn) => {
  checks += 1;
  try {
    fn();
  } catch (error) {
    errors.push(`${name}: ${error.message}`);
  }
};

const equal = (actual, expected, what) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
};

// --- The bot wall ----------------------------------------------------------
// A 202 with the challenge stub is the wall; a real page is not.
const WAF_STUB = `<!DOCTYPE html><html><head><title></title>
<script type="text/javascript">
window.gokuProps = {"key":"AQIDAHjcYu","iv":"A6xGxgDWnwAAIJ+i"};
</script>
<script src="https://ea457862827c.7e81b71c.ap-south-1.token.awswaf.com/ea457862827c/ca63136f72fb/b63fc4339d15/challenge.js"></script>
</head><body><div id="challenge-container"></div></body></html>`;

test('WAF stub at 202 is a challenge', () => {
  if (!isChallenge(WAF_STUB, 202)) throw new Error('not detected as a challenge');
});

test('short 202 body is a challenge even without markers', () => {
  if (!isChallenge('<html><body>noop</body></html>', 202)) throw new Error('short 202 missed');
});

test('a real page is not a challenge', () => {
  const page = `<html><body>${'<div>book row</div>'.repeat(2000)}</body></html>`;
  if (isChallenge(page, 200)) throw new Error('real page flagged as a challenge');
});

test('a 200 with the challenge script is still a challenge', () => {
  if (!isChallenge(WAF_STUB, 200)) throw new Error('marker not detected at 200');
});

// --- Profile / review-list markup -----------------------------------------
const PROFILE = `<div class="Updates">
  <a class="bookTitle" href="/book/show/209891170-we-ll-prescribe-you-a-cat">
    We'll Prescribe You a Cat
  </a>
  <a class="authorName" href="/author/show/1">Syou Ishida</a>
  <img src="https://i.gr-assets.com/images/S/compressed.photo.goodreads.com/books/1l/2._SY75_.jpg" />
</div>
<div class="Updates">
  <a class="bookTitle" href="/book/show/246618262-do-you-see">Do You See What I See? (Series, #2)</a>
  <a class="authorName" href="/author/show/2">Peter Swanson</a>
  <img src="https://i.gr-assets.com/images/S/compressed.photo.goodreads.com/books/3l/4._SY75_.jpg" />
</div>`;

test('profile bookTitle anchors parse', () => {
  const books = parseBooks(PROFILE);
  equal(books.length, 2, 'book count');
  equal(books[0].title, "We'll Prescribe You a Cat", 'first title');
  equal(books[0].author, 'Syou Ishida', 'first author');
  equal(books[0].url, 'https://www.goodreads.com/book/show/209891170-we-ll-prescribe-you-a-cat', 'first url');
});

test('series suffix is stripped from a title', () => {
  const books = parseBooks(PROFILE);
  equal(books[1].title, 'Do You See What I See?', 'series title');
});

test('cover thumbnail is widened to 318px', () => {
  const books = parseBooks(PROFILE);
  if (!books[0].image.includes('._SX318_.')) throw new Error(`image not enlarged: ${books[0].image}`);
});

test('more than three books are capped', () => {
  const many = Array.from(
    { length: 7 },
    (_, index) =>
      `<a class="bookTitle" href="/book/show/${index}-book-${index}">Book ${index}</a><a class="authorName">A</a>`,
  ).join('');
  equal(parseBooks(many).length, 3, 'cap');
});

test('duplicate books collapse to one entry', () => {
  const twice = `<a class="bookTitle" href="/book/show/1-x">X</a><a class="authorName">A</a>
    <a class="bookTitle" href="/book/show/1-x">X</a><a class="authorName">A</a>`;
  equal(parseBooks(twice).length, 1, 'dedupe');
});

test('microdata anchors are the fallback', () => {
  const micro = `<a href="/book/show/5-y" itemprop="name">Y</a><a class="authorName">B</a>`;
  const books = parseBooks(micro);
  equal(books.length, 1, 'microdata count');
  equal(books[0].title, 'Y', 'microdata title');
});

test('the WAF stub parses to no books', () => {
  equal(parseBooks(WAF_STUB).length, 0, 'stub books');
});

// --- Widget markup --------------------------------------------------------
// The widget ships a JavaScript string with escaped quotes and tags.
const WIDGET = `  var widget_code = '  <div class=\\"gr_custom_container_\\">\\n    <div class=\\"gr_custom_each_container_\\">\\n          <div class=\\"gr_custom_book_container_\\">\\n            <a title=\\"Do You See What I See?\\" href=\\"https://www.goodreads.com/review/show/9195502242?utm_medium=api\\"><img alt=\\"Do You See What I See?\\" src=\\"https://i.gr-assets.com/images/S/compressed.photo.goodreads.com/books/1771865720l/246618262._SY75_.jpg\\" /><\\/a>\\n<\\/div>\\n          <div class=\\"gr_custom_title_\\">\\n            <a href=\\"https://www.goodreads.com/review/show/9195502242?utm_medium=api\\">Do You See What I See?<\\/a>\\n          <\\/div>\\n          <div class=\\"gr_custom_author_\\">\\n            by <a href=\\"https://www.goodreads.com/author/show/7142445.Peter_Swanson\\">Peter  Swanson<\\/a>\\n          <\\/div>\\n      <\\/div>\\n      <div class=\\"gr_custom_each_container_\\">\\n          <div class=\\"gr_custom_title_\\">\\n            <a href=\\"https://www.goodreads.com/review/show/9093864008?utm_medium=api\\">Exoplanet<\\/a>\\n          <\\/div>\\n          <div class=\\"gr_custom_author_\\">\\n            by <a href=\\"https://www.goodreads.com/author/show/215907.Benjamin_Percy\\">Benjamin Percy<\\/a>\\n          <\\/div>\\n      <\\/div>\\n  <\\/div>\\n'`;

test('widget escapes are normalised', () => {
  const plain = normalizeWidget(WIDGET);
  if (plain.includes('\\"') || plain.includes('<\\/')) throw new Error('escapes survived');
  if (!plain.includes('class="gr_custom_title_"')) throw new Error('title class not unescaped');
});

test('widget books parse with title, author and url', () => {
  const books = parseBooks(WIDGET);
  equal(books.length, 2, 'widget book count');
  equal(books[0].title, 'Do You See What I See?', 'widget first title');
  equal(books[0].author, 'Peter Swanson', 'widget first author (by stripped, spaces collapsed)');
  equal(books[0].url, 'https://www.goodreads.com/review/show/9195502242', 'widget url without query');
  if (!books[0].image.includes('._SX318_.')) throw new Error('widget cover not enlarged');
  equal(books[1].title, 'Exoplanet', 'widget second title');
});

test('an empty page parses to no books', () => {
  equal(parseBooks('<html><body><p>nothing here</p></body></html>').length, 0, 'empty');
});

// --- The script itself stays importable and offline ------------------------
const script = new URL('./fetch-activity.mjs', import.meta.url).href;
await new Promise((resolve) => {
  execFile(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(script)}); console.log('ok')`],
    (error, stdout) => {
      checks += 1;
      if (error) errors.push(`import test: ${error.message.split('\n')[0]}`);
      else if (!String(stdout).includes('ok')) errors.push('import test: module did not load cleanly');
      resolve();
    },
  );
});

if (errors.length > 0) {
  console.error(`activity tests: ${errors.length} failed of ${checks}`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`activity tests: ${checks} passed`);
