import { describe, expect, test, it } from "bun:test";
import {
  classifyTorrent,
  filterByCategory,
  isMediaView,
  onlyBiggestFile,
} from "../../../src/core/mediaClassifier";

describe("media classification", () => {
  test("prioritises anime CRC releases over show episode markers", () => {
    expect(classifyTorrent("[SubsPlease] One Piece S01E01 [AB12CD34].mkv")).toBe("anime");
    expect(classifyTorrent("Anime Collection", ["Season 1/01 [AB12CD34].mkv"])).toBe("anime");
  });

  test("recognises common show naming formats", () => {
    for (const name of ["The Bear S2E3", "Planet Earth 1x01", "Show Complete Series", "Show Season 1"]) {
      expect(classifyTorrent(name)).toBe("shows");
    }
  });

  test("uses movies as the safe catch-all", () => {
    expect(classifyTorrent("Inception 2010 1080p BluRay")).toBe("movies");
  });

  test("filters entries without changing their object identity", () => {
    const movie = { name: "Arrival 2016" };
    const show = { name: "Severance S01E01" };
    expect(filterByCategory([movie, show], "movies")).toEqual([movie]);
    expect(filterByCategory([movie, show], "movies")[0]).toBe(movie);
  });

  test("validates media views and keeps only the largest file", () => {
    expect(isMediaView("__all__")).toBe(true);
    expect(isMediaView("music")).toBe(false);
    const files = [{ name: "sample.mkv", size: 5 }, { name: "movie.mkv", size: 100 }, { name: "sub.srt", size: 10 }];
    expect(onlyBiggestFile(files)).toEqual([files[1]]);
    expect(onlyBiggestFile([files[0]])).toEqual([files[0]]);
  });
});

describe('packs without episode numbers in the name', () => {
  it('are shows when several videos are numbered episodes', () => {
    expect(classifyTorrent('Friends 1080p', ['Friends/S01E01.mkv', 'Friends/S01E02.mkv', 'Friends/S01E02.nfo'])).toBe('shows');
    expect(classifyTorrent('Family Guy', ['Family Guy 1x01 Death Has a Shadow.avi', 'Family Guy 1x02.avi'])).toBe('shows');
  });
  it('stay movies with one episode-like video or extras', () => {
    expect(classifyTorrent('Inception 2010', ['Inception.2010.mkv', 'Sample/S01E01-sample.txt'])).toBe('movies');
    expect(classifyTorrent('Up 2009', ['Up.2009.mkv'])).toBe('movies');
  });
});
