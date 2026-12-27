/**
 * Offline tests for the parsers in scripts/fetch-activity.mjs.
 *
 * No network: every case runs against saved shapes, so a change to the
 * Hardcover normalization is caught without a token and without a request.
 * Run with `npm test` (after a build) or straight up:
 *
 *   node scripts/test-activity.mjs
 */
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseHardcover } from './fetch-activity.mjs';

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

// --- Hardcover rows --------------------------------------------------------
const row = (overrides = {}) => ({
  book: {
    title: 'Do You See What I See?',
    slug: 'do-you-see-what-i-see',
    image: { url: 'https://assets.hardcover.app/books/123/456.jpg' },
    contributions: [{ author: { name: 'Peter Swanson' } }],
    ...overrides,
  },
});

test('a row becomes title, author, url and image', () => {
  const books = parseHardcover([row()]);
  equal(books.length, 1, 'book count');
  equal(
    books[0],
    {
      title: 'Do You See What I See?',
      author: 'Peter Swanson',
      url: 'https://hardcover.app/books/do-you-see-what-i-see',
      image: 'https://assets.hardcover.app/books/123/456.jpg',
    },
    'normalized book',
  );
});

test('an empty shelf parses to no books', () => {
  equal(parseHardcover([]), [], 'empty shelf');
});

test('a missing or malformed payload parses to no books', () => {
  equal(parseHardcover(null), [], 'null payload');
  equal(parseHardcover(undefined), [], 'undefined payload');
  equal(parseHardcover('nope'), [], 'string payload');
});

test('a row without a slug is dropped, because it has no link', () => {
  equal(parseHardcover([row({ slug: null })]).length, 0, 'slugless row');
});

test('a row without a title is dropped', () => {
  equal(parseHardcover([row({ title: null })]).length, 0, 'titleless row');
});

test('markup in a title is stripped, not rendered', () => {
  const books = parseHardcover([row({ title: '<b>We&rsquo;ll</b> Prescribe You a Cat' })]);
  equal(books[0].title, 'We\u2019ll Prescribe You a Cat', 'title cleaned');
});

test('a relative image path is made absolute', () => {
  const books = parseHardcover([row({ image: { url: '/books/123/456.jpg' } })]);
  equal(books[0].image, 'https://hardcover.app/books/123/456.jpg', 'absolute image');
});

test('a row without an image keeps no image', () => {
  const books = parseHardcover([row({ image: null })]);
  equal(books[0].image, '', 'no image');
});

test('the first contribution is the author', () => {
  const books = parseHardcover([
    row({
      contributions: [
        { author: { name: '' } },
        { author: { name: 'Benjamin Percy' } },
      ],
    }),
  ]);
  equal(books[0].author, 'Benjamin Percy', 'author skips empty names');
});

test('more than three books are capped', () => {
  const many = Array.from({ length: 6 }, (_, index) => row({ slug: `book-${index}`, title: `Book ${index}` }));
  equal(parseHardcover(many).length, 3, 'cap');
});

test('duplicate books collapse to one entry', () => {
  equal(parseHardcover([row(), row()]).length, 1, 'dedupe');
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
