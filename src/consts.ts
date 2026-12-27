import type { LinkIcon } from './link-icons';

export const SITE = {
  url: 'https://aniks.pages.dev',
  name: 'Anik Ahmed',
  title: 'Anik Ahmed',
  description:
    'Anik Ahmed is an MSc data science student at BUET in Dhaka, working on machine learning, open-source software, and decentralized systems.',
  locale: 'en',
  ogLocale: 'en_GB',
  ogImage: '/og.png',
  repo: 'https://github.com/anik-amd/aniks',
  license: 'https://github.com/anik-amd/aniks/blob/main/LICENSE',
} as const;

export const PERSON = {
  name: 'Anik Ahmed',
  givenName: 'Anik',
  familyName: 'Ahmed',
  alternateName: 'aniks',
  jobTitle: 'MSc student in Data Science',
  city: 'Dhaka',
  country: 'Bangladesh',
  cityUrl: 'https://en.wikipedia.org/wiki/Dhaka',
  university: 'BUET',
  universityUrl: 'https://www.buet.ac.bd/',
  email: 'anikahmed0091@gmail.com',
} as const;

export type Link = {
  label: string;
  href: string;
  /** Brand mark shown before the label. */
  icon: LinkIcon;
  /** Used for the link's accessible name when the label alone is ambiguous. */
  note?: string;
};

export type Section = {
  id: string;
  title: string;
  /** Inline SVG markup for the mark shown before the title. */
  icon: string;
  lede: string;
  links: Link[];
};

export const SECTIONS: Section[] = [
  {
    id: 'research-code',
    title: 'Research & Code',
    // Angle brackets.
    icon: '<path d="M9 6 4 12l5 6M15 6l5 6-5 6" />',
    lede: 'Papers, repos & colabs.',
    links: [
      { label: 'GitHub', href: 'https://github.com/anik-amd/', icon: 'github' },
      { label: 'GitLab', href: 'https://gitlab.com/anik-amd', icon: 'gitlab' },
      { label: 'ORCID', href: 'https://orcid.org/0009-0000-5792-8991', icon: 'orcid' },
    ],
  },
  {
    id: 'contact',
    title: 'Get in Touch',
    // Envelope.
    icon: '<rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3.5 7 8.5 6 8.5-6" />',
    lede: 'Discuss a project idea or just drop a hi!',
    links: [
      { label: 'Mastodon', href: 'https://mastodon.social/@aniks', icon: 'mastodon' },
      { label: 'Facebook', href: 'https://www.facebook.com/istiak.ahmed.anik0/', icon: 'facebook' },
      { label: 'LinkedIn', href: 'https://www.linkedin.com/in/mdanik9/', icon: 'linkedin' },
      { label: 'Email', href: `mailto:${PERSON.email}`, icon: 'email' },
    ],
  },
  {
    id: 'keeps-me-up',
    title: 'What Keeps Me Up at Night',
    // Open book.
    icon: '<path d="M12 6.5C10.5 5 8.5 4.4 6 4.4H3v13h3c2.5 0 4.5.6 6 2.1 1.5-1.5 3.5-2.1 6-2.1h3v-13h-3c-2.5 0-4.5.6-6 2.1Z" /><path d="M12 6.5v13" />',
    lede: 'Books, music, and films.',
    links: [
      { label: 'ListenBrainz', href: 'https://listenbrainz.org/user/anik-amd', icon: 'listenbrainz' },
      { label: 'Goodreads', href: 'https://www.goodreads.com/anik_amd', icon: 'goodreads' },
      { label: 'Hardcover', href: 'https://hardcover.app/@anik', icon: 'hardcover' },
      { label: 'Simkl', href: 'https://simkl.com/6430675/', icon: 'simkl' },
    ],
  },
];

/** Everything listed in the Person structured-data `sameAs` field. */
export const SAME_AS = SECTIONS.flatMap((section) =>
  section.links.filter((link) => link.href.startsWith('http')).map((link) => link.href),
);

/** The profiles the Now row links out to, kept in step with SECTIONS. */
const findProfile = (label: string) =>
  SECTIONS.flatMap((section) => section.links).find((link) => link.label === label)?.href ?? '';

export const NOW_PROFILES = {
  listenbrainz: findProfile('ListenBrainz'),
  goodreads: findProfile('Goodreads'),
  // The Now shelf itself is fed by Hardcover, so its exits point there.
  hardcover: findProfile('Hardcover'),
};

export type Feature = {
  /** Short kind label, rendered as #tag. */
  tag: string;
  title: string;
  /** One or two sentences on what the work is. */
  note: string;
  /** Venue and year, or the project's one-line context. */
  meta: string;
  href: string;
};

export const FEATURED: Feature[] = [
  {
    tag: 'paper',
    title:
      'Advances in 3D and 4D printing technologies for smart wearable systems: A bibliometric and systematic analysis',
    note: 'Maps the field of 3D and 4D printing for wearables — publication trends, research clusters, and the gaps still open.',
    meta: 'Materials Today Communications · 2026',
    href: 'https://doi.org/10.1016/j.mtcomm.2026.116563',
  },
];

export const QUOTE = {
  text: 'The only way to deal with an unfree world is to become so absolutely free that your very existence is an act of rebellion.',
  author: 'Albert Camus',
} as const;
