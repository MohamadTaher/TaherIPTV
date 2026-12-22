/* Checks app/js/epg.js without a TV:  node tools/epgtest.js [guide.xml.gz ...]
   Name matching, the unzipper (against Node's own), reading XMLTV in pieces, and the made-up-schedule filter.
   Real guide files given as arguments are unzipped and compared too, with the time each took. */
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), zlib = require('zlib'), crypto = require('crypto');

const box = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/js/epg.js'), 'utf8') + '\nthis.Epg = Epg;', box);
const Epg = box.Epg, M = Epg.match, R = Epg.reader(M);
let bad = 0;
function check(what, got, want) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a !== b) { bad++; console.log('FAIL', what, '\n   got ', String(a).slice(0, 300), '\n   want', String(b).slice(0, 300)); } else console.log('ok  ', what);
}

/* names */
const same = (...names) => check('same channel: ' + names.join(' = '), new Set(names.map(M.key)).size, 1);
same('PL: TVP 1 FHD', 'TVP1 HD', 'TVP 1');
same('Bein_Sport HD 1', 'Bein Sport (FHD) 1', 'beIN SPORTS 1', 'HEVC: Bein.Sport 1', 'beIN_SPORTS1_DIGITAL_Mono_AR');
same('Syria TV', 'SY: Syria TV HD');
same('Fr| CANAL+ SPORT', 'Canal+ Sport HD');
same('TV Łódź', 'tv lodz');
same('SPORT TV2 HD', 'Sport TV 2 4K');
same('Gr: NOVA SPORTS 1 HD', 'Novasports1HD', 'Novasports1');
same('Hu: Nat Geo Wild HD', 'National Geographic Wild');
same('UK : LFC TV', 'LFCTV HD');
differ('MTV', 'M');
function differ(a, b) { check('different: ' + a + ' / ' + b, M.key(a) !== M.key(b), true); }
differ('UK: Channel 4', 'TV 4');
differ('Al Jazeera', 'Al Jazeera English');
differ('beIN SPORTS 1', 'beIN SPORTS 11');
differ('beIN_SPORTS_MAX1_DIGITAL_Mono_AR', 'beIN_SPORTS_MAX1_DIGITAL_Mono_EN');
check('shifted', ['MBC 1 HD (-6/hr)', 'TVN +1', 'LB: MTV LebanonHD (-6/hr)', 'Canal+ 1', 'MBC 1', 'Rai 1 +1 HD'].map(M.shifted), [true, true, true, false, false, true]);
const region = (name, group, id) => Epg.regions({ name, group: group || '', id: id || '' })[0];
check('regions', [region('PL: TVP 1'), region('Eleven.Sports 1 HD', 'European ⚽ Championships'), region('TVP 1', 'Poland'),
  region('BBC News', 'News', 'BBCNews.uk@SD'), region('MBC 1'), region('USA| HBO HD'), region('Alarabiya', 'News', 'Alarabiya.ae@SD')],
['PL', 'PT', 'PL', 'UK', 'ARAB', 'US', 'ARAB']);

check('other names', [Epg.look({ name: 'Pt: Eleven Sports 1 4K', group: '' }), Epg.look({ name: 'TR| BeIN Sports 1 HD', group: '' }),
  Epg.look({ name: 'Eleven.Sports 1 HD', group: 'European ⚽ Championships' })],
[[['PT', 'elevensport1'], ['PT', 'dazn1']], [['TR', 'beinsport1'], ['TR', 'beinsport']], [['PT', 'elevensport1'], ['RS', 'elevensport1']]]);

/* unzipping */
function gunzip(buf) { const parts = []; R.gunzip(new Uint8Array(buf), b => parts.push(Buffer.from(b))); return Buffer.concat(parts); }
const words = Buffer.from(Array.from({ length: 400000 }, (_, i) => 'title ' + (i * 7919 % 1013) + (i % 97 ? ' ' : '\n')).join(''));
const noise = crypto.randomBytes(300000);
[['text', words], ['noise (stored blocks)', noise], ['empty', Buffer.alloc(0)], ['one letter x 3 MB', Buffer.alloc(3e6, 65)], ['mixed', Buffer.concat([words, noise, words])]]
  .forEach(([name, data]) => [1, 6, 9].forEach(level => check('unzip ' + name + ', level ' + level, gunzip(zlib.gzipSync(data, { level })).equals(data), true)));
check('unzip fixed codes', gunzip(zlib.gzipSync(words, { strategy: zlib.constants.Z_FIXED })).equals(words), true);
// Every way a copy can meet the end of the 1 MB buffer.
const edge = n => Buffer.concat([noise.subarray(0, n), Buffer.alloc((1 << 20) - n + (n % 3) - 1, 65), words.subarray(0, 5000)]);
check('unzip across the buffer edge', Array.from({ length: 300 }, (_, n) => gunzip(zlib.gzipSync(edge(n), { level: 1 })).equals(edge(n))).indexOf(false), -1);
check('unzip two files in one', gunzip(Buffer.concat([zlib.gzipSync(words), zlib.gzipSync(noise)])).equals(Buffer.concat([words, noise])), true);
const throws = fn => { try { fn(); return false; } catch (e) { return true; } };
const zipped = zlib.gzipSync(words);
check('cut-off file is refused', [10, zipped.length >> 1, zipped.length - 4].map(n => throws(() => gunzip(zipped.subarray(0, n)))), [true, true, true]);
check('a web page instead of a file is refused', throws(() => gunzip(Buffer.from('<html>blocked</html>'))), true);

/* reading XMLTV */
const now = Date.UTC(2026, 11, 21, 18, 0) / 60000;
const p = (ch, start, stop, title) => `<programme start="${start}" stop="${stop}" channel="${ch}">\n<title lang="x">${title}</title><desc>a &lt; b</desc></programme>\n`;
const xml = '<?xml version="1.0"?><tv>' +
  '<channel id="a.pl"><display-name>TVP 1 HD</display-name><display-name>Jedynka</display-name></channel>' +
  '<channel id="b.pl"><display-name>Polsat</display-name></channel><channel id="c.pl"><display-name>One Title</display-name></channel>' +
  p('a.pl', '20261221180000 +0100', '20261221190000 +0100', 'Before') +
  p('a.pl', '20261221190000 +0100', '20261221200000 +0100', 'Tom &amp; Jerry &#322;') +
  p('a.pl', '20261221203000 +0100', '20261221210000 +0100', '<![CDATA[After a <gap>]]>') +
  p('a.pl', '20261201180000 +0100', '20261201190000 +0100', 'Long ago') +
  p('b.pl', '20261221130000 -0500', '20261221140000 -0500', 'Offset') + p('b.pl', '20261221190000 +0000', '20261221200000 +0000', 'Next') +
  p('c.pl', '20261221180000 +0000', '20261221190000 +0000', 'Same') + p('c.pl', '20261221190000 +0000', '20261221200000 +0000', 'Same') + '</tv>';
function read(text, size) {
  const x = R.xmltv(now), ch = {};
  for (let i = 0; i < text.length; i += size) x.feed(text.slice(i, i + size));
  R.merge(ch, x.done(), 'PL1');
  return ch;
}
const want = [now - 60, 'Before', now, 'Tom & Jerry ł', now + 60, '', now + 90, 'After a <gap>', now + 120, ''];
const whole = read(xml, 1e9);
check('programmes, time zones, gap, second name', [whole.tvp1, whole.jedynka], [want, want]);
check('offset -0500', whole.polsat, [now, 'Offset', now + 60, 'Next', now + 120, '']);
check('one title all day is left out', whole.onetitle, undefined);
check('the same in pieces of 1 to 200 letters', Array.from({ length: 200 }, (_, i) => JSON.stringify(read(xml, i + 1)) === JSON.stringify(whole)).indexOf(false), -1);

const twin = (name, title) => ({ names: [name], list: [[now, now + 30, title], [now + 30, now + 60, 'x']] });
function kept(source, list) { const ch = {}; R.merge(ch, list, source); return Object.keys(ch); }
check('made-up schedules in the strict file', kept('AE1', [twin('CNN', 'News'), twin('France 24', 'News'), twin('MBC 1', 'Film'),
  twin('en: Yas', 'Race'), twin('ar: قناة ياس', 'Race')]).slice(0, 2), ['mbc1', 'yas']);
check('twins elsewhere stay', kept('GR1', [twin('Magenta Sport 1', 'Match'), twin('COSMOTE Sport 1 HD', 'Match')]), ['magentasport1', 'cosmotesport1']);
check('big groups go everywhere', kept('GR1', ['Alpha', 'Beta', 'Gamma', 'Delta'].map(n => twin(n, 'Match'))), []);

process.argv.slice(2).forEach(f => {
  const buf = fs.readFileSync(f), t = Date.now(), got = gunzip(buf), ms = Date.now() - t;
  check(path.basename(f) + ' ' + Math.round(got.length / 1e6) + ' MB in ' + ms + ' ms', got.equals(zlib.gunzipSync(buf)), true);
});
console.log(bad ? bad + ' FAILED' : 'all checks pass');
process.exit(bad ? 1 : 0);
