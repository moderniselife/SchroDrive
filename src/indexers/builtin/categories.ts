/** The standard (Newznab) categories that definitions map a tracker's own onto. @module indexers/builtin/categories */

const TREE: Record<string, [number, Record<string, number>]> = {
  Console: [1000, { NDS: 1010, PSP: 1020, Wii: 1030, XBox: 1040, 'XBox 360': 1050, Wiiware: 1060, 'XBox 360 DLC': 1070, PS3: 1080, Other: 1090, '3DS': 1110, 'PS Vita': 1120, WiiU: 1130, 'XBox One': 1140, PS4: 1180 }],
  Movies: [2000, { Foreign: 2010, Other: 2020, SD: 2030, HD: 2040, UHD: 2045, BluRay: 2050, '3D': 2060, DVD: 2070, 'WEB-DL': 2080 }],
  Audio: [3000, { MP3: 3010, Video: 3020, Audiobook: 3030, Lossless: 3040, Other: 3050, Foreign: 3060 }],
  PC: [4000, { '0day': 4010, ISO: 4020, Mac: 4030, 'Mobile-Other': 4040, Games: 4050, 'Mobile-iOS': 4060, 'Mobile-Android': 4070 }],
  TV: [5000, { 'WEB-DL': 5010, Foreign: 5020, SD: 5030, HD: 5040, UHD: 5045, Other: 5050, Sport: 5060, Anime: 5070, Documentary: 5080 }],
  XXX: [6000, { DVD: 6010, WMV: 6020, XviD: 6030, x264: 6040, UHD: 6045, Pack: 6050, ImageSet: 6060, Other: 6070, SD: 6080, 'WEB-DL': 6090 }],
  Books: [7000, { Mags: 7010, EBook: 7020, Comics: 7030, Technical: 7040, Other: 7050, Foreign: 7060 }],
  Other: [8000, { Misc: 8010, Hashed: 8020 }],
};

export const CATEGORIES = Object.entries(TREE).map(([name, [id, subs]]) => ({
  id, name, subs: Object.entries(subs).map(([sub, subId]) => ({ id: subId, name: `${name}/${sub}` })),
}));

const byName = new Map(CATEGORIES.flatMap((c) => [[c.name, c.id] as const, ...c.subs.map((s) => [s.name, s.id] as const)]));

export const categoryId = (name: string | undefined): number | undefined => (name ? byName.get(name) : undefined);

/** Whether a release in `has` answers a search for `wanted`: 2000 covers all of 20xx. */
export const covers = (wanted: number, has: number): boolean =>
  wanted === has || (wanted % 1000 === 0 && Math.floor(has / 1000) * 1000 === wanted) || (has % 1000 === 0 && Math.floor(wanted / 1000) * 1000 === has);
