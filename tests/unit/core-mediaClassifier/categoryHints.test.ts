import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { categoryHint, hintKey, isHintCategory, rememberCategoryHint, resetCategoryHints } from "../../../src/core/categoryHints";
import { classifyTorrent, setExtraViews } from "../../../src/core/mediaClassifier";

// other test files remember hints too (the store is shared), so start clean
beforeEach(() => resetCategoryHints());

afterEach(() => {
  setExtraViews(null);
  resetCategoryHints();
});

describe("what a media server says a release is", () => {
  test("names fold case and punctuation", () => {
    expect(hintKey("Andy.Weir_-_Project Hail Mary [MP3]")).toBe(hintKey("andy weir - project hail mary (mp3)"));
    expect(isHintCategory("audiobooks")).toBe(true);
    expect(isHintCategory("movies")).toBe(false);
  });

  test("a hint beats guessing from the name, when the extra views are on", () => {
    setExtraViews(true);
    const name = "Weir Project Hail Mary"; // nothing in the name says audiobook, so it is guessed a film
    expect(classifyTorrent(name)).toBe("movies");
    rememberCategoryHint(name, "audiobooks");
    expect(categoryHint("weir project hail mary")).toBe("audiobooks");
    expect(classifyTorrent(name)).toBe("audiobooks");
  });

  test("a hint is ignored when the extra views are off: nothing changes for existing setups", () => {
    setExtraViews(false);
    rememberCategoryHint("Some Album 320kbps", "music");
    expect(classifyTorrent("Some Album 320kbps")).toBe("movies");
  });

  test("a release nobody hinted is classified as before", () => {
    setExtraViews(true);
    expect(classifyTorrent("The Bear S02E03 1080p WEB-DL")).toBe("shows");
    expect(categoryHint("The Bear S02E03 1080p WEB-DL")).toBeNull();
  });
});
