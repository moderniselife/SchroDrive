/**
 * What a media server said a release is. Tachyon sends `category` ("music", "audiobooks" or
 * "books") with the releases it requests, so they land in the right view even when the
 * torrent name gives nothing away (an MP3 audiobook without "audiobook" in its name would
 * otherwise be filed as music). Only used when `MEDIA_EXTRA_VIEWS` is on; remembered across
 * restarts, newest {@link MAX_HINTS} releases.
 */
import { getCacheEntry, setCacheEntry } from './db';

export type HintCategory = 'music' | 'audiobooks' | 'books';

const KEY = 'media:category-hints';
const MAX_HINTS = 5000;
const FOREVER = () => Date.now() + 10 * 365 * 24 * 60 * 60 * 1000;

let hints: Map<string, HintCategory> | null = null;

/** The torrent name folded the same way on both sides: case, punctuation and spacing don't matter. */
export function hintKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function isHintCategory(value: unknown): value is HintCategory {
  return value === 'music' || value === 'audiobooks' || value === 'books';
}

function load(): Map<string, HintCategory> {
  if (hints) return hints;
  hints = new Map();
  try {
    const raw = getCacheEntry(KEY);
    if (raw) {
      for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
        if (isHintCategory(v)) hints.set(k, v);
      }
    }
  } catch {
    /* no database yet, or unreadable: start empty */
  }
  return hints;
}

/** Remembers that `name` is `category`. */
export function rememberCategoryHint(name: string, category: HintCategory): void {
  const key = hintKey(name);
  if (!key) return;
  const map = load();
  map.delete(key);
  map.set(key, category);
  while (map.size > MAX_HINTS) map.delete(map.keys().next().value as string);
  try {
    setCacheEntry(KEY, JSON.stringify(Object.fromEntries(map)), FOREVER());
  } catch {
    /* best effort: the hint still works until a restart */
  }
}

/** What a media server said `name` is, if it did. */
export function categoryHint(name: string): HintCategory | null {
  const key = hintKey(name);
  return key ? load().get(key) ?? null : null;
}

/** For tests: forget every hint, the saved copy too (otherwise the next lookup reloads it). */
export function resetCategoryHints(): void {
  hints = new Map();
  try {
    setCacheEntry(KEY, '{}', FOREVER());
  } catch {
    /* no database: memory is enough */
  }
}
