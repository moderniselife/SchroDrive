import { describe, expect, test } from 'bun:test';
import { titleMatchesTorrent } from '../../../src/core/titleMatch';

describe('title matching', () => {
  test('ignores dots, case and accents', () => {
    expect(titleMatchesTorrent('The Powerpuff Girls', 'The.Powerpuff.Girls.2016.S01.1080p.WEB')).toBe(true);
    expect(titleMatchesTorrent('Amélie', 'Amelie.2001.1080p.BluRay')).toBe(true);
    expect(titleMatchesTorrent('Spider-Man: No Way Home', 'Spider.Man.No.Way.Home.2021.2160p')).toBe(true);
  });

  test('needs whole words', () => {
    expect(titleMatchesTorrent('Cars', 'Oscars.2024.Ceremony')).toBe(false);
    expect(titleMatchesTorrent('Cars', 'Cars.2006.1080p')).toBe(true);
  });

  test('an unnamed torrent matches nothing', () => {
    expect(titleMatchesTorrent('Anything', '')).toBe(false);
    expect(titleMatchesTorrent('', 'Cars.2006')).toBe(false);
  });
});

import { nonOverlapping } from '../../../src/core/utils';
describe('periodic tasks', () => {
  test('a slow run is not started again on top of itself', async () => {
    let running = 0, max = 0, runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const task = nonOverlapping(async () => { runs++; running++; max = Math.max(max, running); await gate; running--; });
    const first = task(); await task(); await task();
    release(); await first; await task();
    expect(max).toBe(1);
    expect(runs).toBe(2);
  });
});
