/* Builds app/icons/, the channel icon lists that app/js/epg.js reads. Run once; the lists ship with the app and
   nothing refreshes them. Run it again only to pick up new channels:  node tools/icons.js

   Icons are addresses from iptv-org (https://github.com/iptv-org/database); the images stay where they are. */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');

const OUT = path.join(__dirname, '../app/icons');
const API = 'https://iptv-org.github.io/api/';
const MAX_PIXELS = 1200 * 1200;      // bigger images are slow to decode on the TV

// Families whose single channels often have no icon: how their keys start -> the iptv-org channel to borrow from,
// or an image address.
// The first match wins, so the more exact ones come first.
const BRANDS = [
  ['beinsport', 'beINSports.qa'], ['beinmovies', 'beINMovies1Premiere.qa'], ['bein', 'beINSports.qa'], ['osn', 'OSNNews.ae'],
  ['thmanyah', 'Thmanyah1.sa'], ['thmanayh', 'Thmanyah1.sa'], ['alkass', 'AlkassOne.qa'], ['rotana', 'RotanaCinemaKSA.sa'],
  ['shahidmbc', 'MBC1.ae'], ['mbc', 'MBC1.ae'], ['aljazeera', 'AlJazeera.qa'],
  ['starzplay', 'https://upload.wikimedia.org/wikipedia/commons/9/9e/STARZPLAY.png'], ['yas', 'YasTV.ae'],
  ['dazn', 'DAZN1.uk'], ['skysport', 'SkySportsMainEvent.uk'], ['skycinema', 'SkyCinemaPremiere.uk'],
  ['canalplus', 'CanalPlus.fr'], ['eleven', 'ElevenSports1.pl'], ['polsatsportpremium', 'PolsatSportPremium1.pl'],
  ['filmbox', 'FilmBox.nl'], ['arenasport', 'ArenaSport1.rs'], ['sportklub', 'SportKlub.pl'],
  ['extremesport', 'ExtremeSportsChannel.nl'], ['nationalgeographic', 'NationalGeographic.us'],
  ['bbcearth', 'BBCEarth.uk'], ['espn', 'ESPN.us'], ['hbo', 'HBO.us'], ['showtime', 'Showtime.us'], ['netflix', 'https://upload.wikimedia.org/wikipedia/commons/0/08/Netflix_2015_logo.svg']
];

const box = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/epg.js'), 'utf8') + '\nthis.Epg = Epg;', box);
const Epg = box.Epg;

async function get(name) {
  if (process.argv[2]) return JSON.parse(fs.readFileSync(path.join(process.argv[2], name)));   // a folder with saved copies
  const res = await fetch(API + name);
  if (!res.ok) throw new Error(name + ': HTTP ' + res.status);
  return res.json();
}

(async () => {
  const [channels, logos] = await Promise.all([get('channels.json'), get('logos.json')]);
  // Lower is better: in use, the channel's main version, a common format.
  const score = l => (l.in_use === false ? 4 : 0) + (l.feed ? 2 : 0) + (/^(PNG|JPEG|WebP|SVG)$/.test(l.format) ? 0 : 1);
  const best = new Map();
  logos.forEach(l => {
    if (!/^https?:\/\//.test(l.url) || l.width * l.height > MAX_PIXELS || l.format === 'AVIF') return;
    const had = best.get(l.channel);
    if (!had || score(l) < score(had)) best.set(l.channel, l);
  });

  const files = {};
  channels.sort((a, b) => (a.closed ? 1 : 0) - (b.closed ? 1 : 0));     // channels on air win a name over closed ones
  [false, true].forEach(alt => channels.forEach(c => {                  // and real names win over other names
    const l = best.get(c.id), region = Epg.regionOf(c.country);
    if (!l || !region || c.is_nsfw) return;
    const f = files[region] = files[region] || {};
    (alt ? c.alt_names : [c.name]).forEach(n => {
      const k = Epg.match.key(n);
      if (k && !Object.prototype.hasOwnProperty.call(f, k)) f[k] = l.url;
    });
  }));
  files.BRANDS = BRANDS.map(b => [b[0], /^https:/.test(b[1]) ? b[1] : (best.get(b[1]) || {}).url])
    .filter((b, i) => b[1] || console.log('no icon for', BRANDS[i][1]));

  fs.mkdirSync(OUT, { recursive: true });
  let names = 0, bytes = 0;
  Object.keys(files).sort().forEach(r => {
    const text = JSON.stringify(files[r]).replace(/","/g, '",\n"').replace(/"\],\["/g, '"],\n["');   // readable diffs
    fs.writeFileSync(path.join(OUT, r + '.json'), text + '\n');
    names += Object.keys(files[r]).length;
    bytes += text.length;
  });
  console.log(Object.keys(files).length, 'files,', names, 'names,', Math.round(bytes / 1024), 'KB');
})();
