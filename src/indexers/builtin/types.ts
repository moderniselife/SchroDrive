/** The shape of a tracker definition, as far as we use it. @module indexers/builtin/types */

import type { Filter } from './filters';

export interface Selector {
  selector?: string;
  attribute?: string;
  text?: unknown;
  optional?: boolean;
  default?: unknown;
  remove?: string;
  case?: Record<string, unknown>;
  filters?: Filter[];
}

export interface ErrorRule { selector: string; message?: Selector }
export type Inputs = Record<string, unknown>;

export interface Setting { name: string; type: string; label?: string; default?: unknown; options?: Record<string, string> }

export interface SearchPath {
  path: string;
  method?: string;
  inputs?: Inputs;
  inheritinputs?: boolean;
  categories?: Array<string | number>;
  followredirect?: boolean;
  response?: { type?: string; noResultsMessage?: string };
}

export interface Definition {
  id: string;
  name: string;
  description?: string;
  language?: string;
  type: 'public' | 'semi-private' | 'private';
  encoding?: string;
  requestDelay?: number;
  links: string[];
  legacylinks?: string[];
  replaces?: string[];
  followredirect?: boolean;
  settings?: Setting[];
  caps: {
    categorymappings?: Array<{ id: string | number; cat?: string; desc?: string; default?: boolean }>;
    categories?: Record<string, string>;
    modes?: Record<string, string[]>;
  };
  login?: {
    method?: string;
    path?: string;
    submitpath?: string;
    form?: string;
    selectors?: boolean;
    inputs?: Inputs;
    selectorinputs?: Record<string, Selector>;
    getselectorinputs?: Record<string, Selector>;
    cookies?: string[];
    headers?: Record<string, string[]>;
    captcha?: { type: string; selector: string; input: string };
    error?: ErrorRule[];
    test?: { path?: string; selector?: string };
  };
  search: {
    path?: string;
    paths?: SearchPath[];
    inputs?: Inputs;
    headers?: Record<string, string[]>;
    allowEmptyInputs?: boolean;
    keywordsfilters?: Filter[];
    error?: ErrorRule[];
    rows: Selector & {
      after?: number;
      multiple?: boolean;
      missingAttributeEqualsNoResults?: boolean;
      count?: Selector;
      dateheaders?: Selector;
    };
    fields: Record<string, Selector>;
  };
  download?: {
    method?: string;
    headers?: Record<string, string[]>;
    before?: { path?: string; pathselector?: Selector; method?: string; inputs?: Inputs };
    selectors?: Selector[];
    infohash?: { hash: Selector; title?: Selector; usebeforeresponse?: boolean };
  };
}

export interface Query {
  text: string;
  /** Newznab categories: 2000 films, 5000 TV… */
  categories?: number[];
  imdbId?: string;
  tmdbId?: string;
  season?: number;
  episode?: number;
}

export interface Release {
  title: string;
  /** The page or file to get it from, on the tracker. */
  link?: string;
  magnet?: string;
  infoHash?: string;
  details?: string;
  size: number;
  seeders: number;
  leechers: number;
  published?: string;
  categories: number[];
  imdbId?: string;
  freeleech: boolean;
  /** What has to be seeded, when the tracker says so. */
  minRatio?: number;
  minSeedMinutes?: number;
}

/** What went wrong, in words for the person running this. */
export class IndexerError extends Error {
  constructor(message: string, readonly kind: 'unreachable' | 'blocked' | 'login' | 'limit' | 'site' | 'definition' = 'site') {
    super(message);
  }
}
