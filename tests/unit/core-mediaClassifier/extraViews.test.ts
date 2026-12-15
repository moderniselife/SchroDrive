import { afterEach, describe, expect, test } from "bun:test";
import { classifyExtra, classifyTorrent, isMediaView, mediaViews, setExtraViews } from "../../../src/core/mediaClassifier";

afterEach(() => setExtraViews(null));

describe("music, audiobooks and books (MEDIA_EXTRA_VIEWS)", () => {
  test("off by default: nothing changes for existing setups", () => {
    setExtraViews(false);
    expect(classifyTorrent("Radiohead - OK Computer (1997) [FLAC]")).toBe("movies");
    expect(mediaViews()).toEqual(["__all__", "anime", "shows", "movies"]);
    expect(isMediaView("music")).toBe(false);
  });

  test("on: albums, audiobooks and books get views of their own", () => {
    setExtraViews(true);
    expect(classifyTorrent("Radiohead - OK Computer (1997) [FLAC]")).toBe("music");
    expect(classifyTorrent("Pink Floyd Discography 320kbps")).toBe("music");
    expect(classifyTorrent("Dune - Frank Herbert (Unabridged Audiobook)")).toBe("audiobooks");
    expect(classifyTorrent("Project Hail Mary", ["Project Hail Mary.m4b"])).toBe("audiobooks");
    expect(classifyTorrent("Some Novel EPUB")).toBe("books");
    expect(classifyTorrent("Album", ["01 - Intro.flac", "02 - Song.flac", "cover.jpg"])).toBe("music");
    expect(mediaViews()).toContain("music");
    expect(isMediaView("audiobooks")).toBe(true);
  });

  test("on: video stays video, even when it mentions audio formats", () => {
    setExtraViews(true);
    expect(classifyTorrent("Inception 2010 1080p BluRay FLAC 5.1")).toBe("movies");
    expect(classifyTorrent("The Bear S02E03 1080p WEB-DL")).toBe("shows");
    expect(classifyExtra("Concert", ["Concert.mkv", "Concert.flac"])).toBeNull();
    expect(classifyTorrent("Arrival 2016")).toBe("movies");
  });
});
