/* Channel icons and the programme guide (now / next) from public sources, for providers that send no guide
   and dead icon links.

   Icons: app/icons/<REGION>.json, { key: imageUrl }, packaged with the app and never downloaded again.
   tools/icons.js built them once from iptv-org. app/icons/BRANDS.json, [[key start, imageUrl], ...], covers
   channel families whose single channels have no icon.

   Guide: the TV reads epgshare01.online itself (one zipped XMLTV file per country, 0.05-9 MB, made daily).
   A worker does it in the background: only the countries of channels on screen, at most every FRESH_MS, and
   it keeps the result in IndexedDB. No server of ours is involved. In a browser the site is out of reach
   (it sends no CORS header), so the guide is empty there unless the page is opened with
   ?guide=http://127.0.0.1:8766/epg/ (tools/mock_xtream.py).

   Channels are matched by name: key(name) drops quality words, punctuation and spaces, so 'PL: TVP 1 FHD' and
   'TVP1 HD' both become 'tvp1'. regions(ch) picks the country from the name ('PL: '), the tvg-id ('TVP1.pl')
   or the category; without any of these the channel counts as Arabic ('ARAB', all Arab countries together).

   node tools/epgtest.js checks the matching, the unzipping and the parsing. */
var Epg = (function () {
  'use strict';

  /* ---------- names (page and worker) ---------- */

  function matcher() {
    var DROP = {};
    ('hd fhd uhd qhd hq sd 4k 8k 1080p 720p 2160p 3840p hdr hevc h265 h264 x265 raw vip digital mono live backup ar f4k')
      .split(' ').forEach(function (w) { DROP[w] = 1; });
    var LETTERS = { 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ı': 'i', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe' };
    var PREFIX = /^[^a-z0-9]*([a-z]{2,5})\s*[:|]\s*/;

    function plain(s) {
      return String(s).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[łøđıßæœ]/g, function (c) { return LETTERS[c]; });
    }

    function key(name) {
      var words = plain(name).replace(PREFIX, '')
        .replace(/\[.*?\]|\(.*?\)/g, ' ').replace(/\+/g, ' plus ').replace(/&/g, ' and ')
        .replace(/[^a-z0-9\u0370-\u03ff\u0400-\u04ff\u0621-\u064a]+/g, ' ')
        .replace(/(\d)(u?hd|fhd|sd)(?= |$)/g, '$1').replace(/\b(tv|channel)(\d+)(?= |$)/g, '$1 $2').replace(/\bnat geo\b/g, 'national geographic')
        .split(' ').filter(function (w) { return w && !DROP[w]; });
      // 'TV' and 'Channel' are left out ('Syria TV' = 'Syria') unless only a number would remain ('Channel 4').
      var short = words.filter(function (w) { return w !== 'tv' && w !== 'channel'; }).join('');
      if (/^\d*$/.test(short)) short = words.join('');
      return short.replace(/sports/g, 'sport').replace(/^(.{3,})tv$/, '$1');
    }

    // The country mark at the start of a name: 'PL: TVP 1' -> 'pl'.
    function prefix(name) { var m = PREFIX.exec(plain(name)); return m ? m[1] : ''; }

    // The same channel some hours later ('MBC 1 (-6/hr)', 'TVN +1'): its icon fits, the guide times do not.
    function shifted(name) { return /[+-]\s?\d+\s?\/?\s?h(r|our)?s?\b|(^|\s)\+[1-9]\b/i.test(name); }

    return { key: key, prefix: prefix, shifted: shifted };
  }

  /* ---------- reading guides (worker) ---------- */

  function reader(M) {
    var SITE = 'https://epgshare01.online/epgshare01/';
    // Region -> its files, best first: a channel found in an earlier file wins. Others have one, '<REGION>1'.
    var SOURCES = {
      ARAB: ['BEIN1', 'ALJAZEERA1', 'SA2', 'AE1'], RO: ['RO1', 'RO2'], TR: ['TR3', 'TR1'], US: ['US2', 'US_SPORTS1'],
      BE: ['BE2'], CA: ['CA2'], ARG: ['AR1'], PH: ['PH2']
    };
    /* Some files give unrelated channels one and the same made-up schedule (226 in the UAE file on 2026-12-21,
       and pairs like CNN = France 24). A wrong guide is worse than none, so a schedule shared by channels whose
       names start in this many different ways is dropped. Elsewhere small groups are real twins
       ('Magenta Sport 1' = 'COSMOTE Sport 1'). */
    var STRICT = { AE1: 2 }, LOOSE = 4;
    var PAST = 3 * 60, AHEAD = 60 * 60;     // minutes of guide kept around now
    var FRESH_MS = 20 * 3600000, RETRY_MS = 10 * 60000;
    var MAX_TITLE = 90, CHUNK = 1 << 20;
    var NO_INFO = /not available|no (information|programme|program|data|epg)|^(tba|tbd|to be announced|n\/a|unknown|-+)$/i;

    /* Unzips a gzip file (Uint8Array) and calls emit(bytes) for each piece; the piece is only valid during the call.
       Used where the TV has no DecompressionStream (before Chromium 80, so Tizen 6). */
    var LEN = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    var LEN_X = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    var DST = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
      8193, 12289, 16385, 24577];
    var ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

    // Code lengths -> lookup table: the next bits give symbol << 4 | length.
    function table(lens) {
      var count = new Uint16Array(16), next = new Uint16Array(16), max = 1, i, code = 0;
      for (i = 0; i < lens.length; i++) { count[lens[i]]++; if (lens[i] > max) max = lens[i]; }
      count[0] = 0;
      for (i = 1; i <= 15; i++) { code = (code + count[i - 1]) << 1; next[i] = code; }
      var t = new Uint16Array(1 << max);
      for (i = 0; i < lens.length; i++) {
        var l = lens[i];
        if (!l) continue;
        var c = next[l]++, r = 0;
        for (var b = 0; b < l; b++) { r = (r << 1) | (c & 1); c >>= 1; }
        for (; r < t.length; r += 1 << l) t[r] = i << 4 | l;
      }
      return { t: t, mask: t.length - 1 };
    }

    function gunzip(src, emit) {
      var WIN = 32768, out = new Uint8Array(WIN + CHUNK), op = WIN, ip = 0, bits = 0, n = 0, total = 0;
      var fixedL = null, fixedD = null;

      function need(k) {
        while (n < k) {
          if (ip > src.length + 4) throw new Error('file cut off');
          bits |= src[ip++] << n;
          n += 8;
        }
      }
      function take(k) { need(k); var v = bits & ((1 << k) - 1); bits >>>= k; n -= k; return v; }
      function sym(h) {
        need(15);
        var e = h.t[bits & h.mask], l = e & 15;
        if (!l) throw new Error('bad data');
        bits >>>= l;
        n -= l;
        return e >> 4;
      }
      function flush() {
        emit(out.subarray(WIN, op));
        total += op - WIN;
        out.copyWithin(0, op - WIN, op);
        op = WIN;
      }

      while (src[ip] === 0x1f && src[ip + 1] === 0x8b) {
        var flags = src[ip + 3], last = 0, i;
        ip += 10;
        if (flags & 4) ip += 2 + (src[ip] | src[ip + 1] << 8);
        if (flags & 8) while (src[ip++]) { /* file name */ }
        if (flags & 16) while (src[ip++]) { /* comment */ }
        if (flags & 2) ip += 2;
        bits = n = total = 0;

        while (!last) {
          last = take(1);
          var type = take(2), L, D;
          if (type === 0) {
            ip -= n >> 3;             // give whole unread bytes back
            bits = n = 0;
            var len = src[ip] | src[ip + 1] << 8;
            ip += 4;
            if (ip + len > src.length) throw new Error('file cut off');
            for (i = 0; i < len; i++) { out[op++] = src[ip++]; if (op === out.length) flush(); }
            continue;
          }
          if (type === 1) {
            if (!fixedL) {
              var fl = new Uint8Array(288);
              fl.fill(8, 0, 144); fl.fill(9, 144, 256); fl.fill(7, 256, 280); fl.fill(8, 280, 288);
              fixedL = table(fl);
              fixedD = table(new Uint8Array(30).fill(5));
            }
            L = fixedL; D = fixedD;
          } else if (type === 2) {
            var nl = take(5) + 257, nd = take(5) + 1, nc = take(4) + 4, cl = new Uint8Array(19), lens = new Uint8Array(nl + nd);
            for (i = 0; i < nc; i++) cl[ORDER[i]] = take(3);
            var C = table(cl);
            for (i = 0; i < nl + nd;) {
              var s = sym(C);
              if (s < 16) { lens[i++] = s; continue; }
              var v = s === 16 ? lens[i - 1] : 0, rep = s === 16 ? 3 + take(2) : s === 17 ? 3 + take(3) : 11 + take(7);
              while (rep--) lens[i++] = v;
            }
            L = table(lens.subarray(0, nl));
            D = table(lens.subarray(nl));
          } else throw new Error('bad data');

          for (;;) {
            var c = sym(L);
            if (c < 256) { out[op++] = c; if (op === out.length) flush(); continue; }
            if (c === 256) break;
            c -= 257;
            var size = LEN[c] + (LEN_X[c] ? take(LEN_X[c]) : 0), d = sym(D);
            var x = d < 4 ? 0 : (d >> 1) - 1, from = op - (DST[d] + (x ? take(x) : 0));
            if (from < 0) throw new Error('bad data');
            if (op + size >= out.length) {       // the copy reaches the end: flushing moves both places
              from -= op - WIN;
              flush();
            }
            while (size--) out[op++] = out[from++];
          }
        }
        flush();
        ip -= n >> 3;
        var want = (src[ip + 4] | src[ip + 5] << 8 | src[ip + 6] << 16 | src[ip + 7] << 24) >>> 0;
        if (ip + 8 > src.length || want !== total >>> 0) throw new Error('file cut off');
        ip += 8;
      }
      if (!ip) throw new Error('not a gzip file');
    }

    function text(s) {
      if (s.indexOf('<') !== -1) s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
      if (s.indexOf('&') !== -1) {
        s = s.replace(/&#(\d+);/g, function (m, c) { return String.fromCharCode(+c); })
          .replace(/&#x([0-9a-f]+);/gi, function (m, c) { return String.fromCharCode(parseInt(c, 16)); })
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
      }
      return s.replace(/\s+/g, ' ').trim();
    }

    // '20261221180000 +0100' -> minutes since 1970 (UTC)
    function minutes(s) {
      var off = s.length >= 20 ? (s.charAt(15) === '-' ? -1 : 1) * (s.substr(16, 2) * 60 + +s.substr(18, 2)) : 0;
      return Date.UTC(+s.substr(0, 4), s.substr(4, 2) - 1, +s.substr(6, 2), +s.substr(8, 2), +s.substr(10, 2)) / 60000 - off;
    }

    function attr(tag, name) {
      var i = tag.indexOf(name + '="');
      if (i < 0) return '';
      i += name.length + 2;
      return tag.slice(i, tag.indexOf('"', i));
    }

    // Reads XMLTV piece by piece: feed(string) as often as needed, then done() -> [{ names, list: [[start, end, title]] }].
    function xmltv(now) {
      var from = now - PAST, to = now + AHEAD, left = '', names = new Map(), shows = new Map(), strings = new Map();
      // A short text cut out of a piece keeps the whole piece in memory; this makes a real copy, once per text.
      function keep(s) {
        var c = strings.get(s);
        if (c === undefined) { c = s.split('').join(''); strings.set(c, c); }
        return c;
      }
      function channel(tag, body) {
        var found = [], re = /<display-name[^>]*>([\s\S]*?)<\/display-name>/g, m;
        while ((m = re.exec(body))) found.push(keep(text(m[1])));
        names.set(keep(attr(tag, 'id')), found.filter(Boolean));
      }
      function programme(tag, body) {
        var start = minutes(attr(tag, 'start')), end = minutes(attr(tag, 'stop'));
        if (!(end > start) || end <= from || start >= to) return;
        var i = body.indexOf('<title'), j = body.indexOf('</title>', i);
        if (i < 0 || j < 0) return;
        var title = text(body.slice(body.indexOf('>', i) + 1, j)).slice(0, MAX_TITLE);
        if (!title || NO_INFO.test(title)) return;
        var id = attr(tag, 'channel'), list = shows.get(id);
        if (!list) shows.set(keep(id), list = []);
        list.push([start, end, keep(title)]);
      }
      return {
        feed: function (piece) {
          var s = left + piece, pos = 0, a = 0, b = 0;
          for (;;) {
            // Search again only for the one just used: channels and programmes come in long separate runs.
            if (a !== -1 && a <= pos) a = s.indexOf('<programme', pos);
            if (b !== -1 && b <= pos) b = s.indexOf('<channel', pos);
            var isChan = b !== -1 && (a === -1 || b < a), i = isChan ? b : a;
            if (i === -1) break;
            var end = isChan ? '</channel>' : '</programme>', j = s.indexOf(end, i);
            if (j === -1) { pos = i; break; }
            var gt = s.indexOf('>', i);
            (isChan ? channel : programme)(s.slice(i, gt), s.slice(gt + 1, j));
            pos = j + end.length;
          }
          // An unfinished element starts at pos. A tag cut off in its name ('<progr') is in the last few letters.
          left = s.slice(i === -1 ? Math.max(pos, s.length - 12) : pos);
        },
        done: function () {
          var all = [];
          shows.forEach(function (list, id) {
            var n = names.get(id);
            if (n && n.length) all.push({ names: n, list: list.sort(function (x, y) { return x[0] - y[0]; }) });
          });
          return all;
        }
      };
    }

    function dropShared(channels, limit) {
      var same = new Map();
      channels.forEach(function (c) {
        var sig = c.list.map(function (p) { return p[0] + p[2]; }).join('|');
        if (same.has(sig)) same.get(sig).push(c); else same.set(sig, [c]);
      });
      var kept = [];
      same.forEach(function (group) {
        var starts = {};
        // 'ar: ...' is the Arabic name of the 'en: ...' channel next to it.
        group.forEach(function (c) { if (!/^ar:/.test(c.names[0])) starts[M.key(c.names[0]).slice(0, 3)] = 1; });
        if (Object.keys(starts).length < limit) kept = kept.concat(group);
      });
      return kept;
    }

    // [[start, end, title], ...] -> [start, title, start, title, ..., end, '']; '' is a gap, overlaps are cut.
    function pack(list) {
      var flat = [], end = 0;
      list.forEach(function (p) {
        var start = Math.max(p[0], end);
        if (p[1] <= start) return;
        if (end && start > end) flat.push(end, '');
        flat.push(start, p[2]);
        end = p[1];
      });
      flat.push(end, '');
      return flat;
    }

    // Adds a file's channels to ch, { key: packed list }.
    function merge(ch, channels, source) {
      dropShared(channels, STRICT[source] || LOOSE).forEach(function (c) {
        var first = c.list[0][2];
        if (c.list.every(function (p) { return p[2] === first; })) return;    // one title all day says nothing
        var packed = pack(c.list);
        c.names.forEach(function (name) {
          var k = M.key(name);
          if (k && !M.shifted(name) && !Object.prototype.hasOwnProperty.call(ch, k)) ch[k] = packed;
        });
      });
    }

    /* ----- the worker: answers { id, look: [[region, key], ...] } with { id, list, failed } ----- */

    function serve(self) {
      var site = SITE, data = {}, asks = [], old = [], busy = false, db = null;

      function open() {
        return db || (db = new Promise(function (resolve) {
          try {
            var r = self.indexedDB.open('epg', 1);
            r.onupgradeneeded = function () { r.result.createObjectStore('guide'); };
            r.onsuccess = function () { resolve(r.result); };
            r.onerror = function () { resolve(null); };
          } catch (e) { resolve(null); }
        }));
      }
      function stored(region) {
        return open().then(function (d) {
          if (!d || site !== SITE) return null;
          return new Promise(function (resolve) {
            var r = d.transaction('guide').objectStore('guide').get(region);
            r.onsuccess = function () { resolve(r.result || null); };
            r.onerror = function () { resolve(null); };
          });
        }).catch(function () { return null; });
      }
      function store(region, value) {
        open().then(function (d) {
          if (d && site === SITE) d.transaction('guide', 'readwrite').objectStore('guide').put(value, region);
        }).catch(function () { /* it is only a cache */ });
      }

      function read(source, now) {
        return self.fetch(site + 'epg_ripper_' + source + '.xml.gz').then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.arrayBuffer();
        }).then(function (buf) {
          var x = xmltv(now), dec = new self.TextDecoder();
          if (!self.DecompressionStream) {
            gunzip(new Uint8Array(buf), function (bytes) { x.feed(dec.decode(bytes, { stream: true })); });
            return x.done();
          }
          var stream = new self.Response(buf).body.pipeThrough(new self.DecompressionStream('gzip')).getReader();
          return (function next() {
            return stream.read().then(function (r) {
              if (r.done) return x.done();
              x.feed(dec.decode(r.value, { stream: true }));
              return next();
            });
          })();
        });
      }

      // One region from the site. Files are read one after another to keep memory low; one that fails is left out.
      function fetchRegion(region) {
        var ch = {}, ok = 0, t0 = Date.now(), now = Math.floor(t0 / 60000), chain = Promise.resolve();
        (SOURCES[region] || [region + '1']).forEach(function (source) {
          chain = chain.then(function () { return read(source, now); })
            .then(function (channels) { merge(ch, channels, source); ok++; }, function () { /* left out */ });
        });
        return chain.then(function () {
          if (!ok) throw new Error('no guide');
          var got = { at: Date.now(), ch: ch, ms: Date.now() - t0 };
          store(region, got);
          return got;
        });
      }

      function load(region) {
        return stored(region).then(function (d) {
          if (d) { data[region] = d; return null; }
          return fetchRegion(region).then(function (got) { data[region] = got; });
        }).catch(function () { data[region] = { at: 0, ch: {}, retry: Date.now() + RETRY_MS }; });
      }

      // The first region that has the channel wins; false while one before it is not loaded yet.
      function answer(a) {
        var failed = false;
        for (var i = 0; i < a.look.length; i++) {
          var r = a.look[i][0], d = data[r];
          if (d && d.retry && d.retry < Date.now()) d = data[r] = null;
          if (!d) return false;
          if (d.retry) failed = true;
          else if (Date.now() - d.at > FRESH_MS && old.indexOf(r) === -1) old.push(r);
          var k = a.look[i][1];
          if (Object.prototype.hasOwnProperty.call(d.ch, k)) { self.postMessage({ id: a.id, list: d.ch[k] }); return true; }
        }
        self.postMessage({ id: a.id, list: null, failed: failed });
        return true;
      }

      function pump() {
        if (busy) return;
        asks = asks.filter(function (a) { return !answer(a); });
        var job = null;
        if (asks.length) {              // the newest question first: it is the channel on screen
          job = load(asks[asks.length - 1].look.filter(function (l) { return !data[l[0]]; })[0][0]);
        } else if (old.length) {        // then yesterday's guides, which were shown meanwhile
          var region = old.shift();
          job = fetchRegion(region).then(function (got) { data[region] = got; self.postMessage({ renewed: region }); },
            function () { data[region].at = Date.now() - FRESH_MS + RETRY_MS; });
        }
        if (!job) return;
        busy = true;
        job.then(function () { busy = false; pump(); });
      }

      self.onmessage = function (e) {
        if (e.data.site) { site = e.data.site; data = {}; return; }
        if (e.data.stats) {
          self.postMessage({ stats: Object.keys(data).map(function (r) {
            return { region: r, channels: data[r] ? Object.keys(data[r].ch).length : 0, ms: data[r] && data[r].ms, at: data[r] && data[r].at };
          }) });
          return;
        }
        asks.push(e.data);
        pump();
      };
    }

    return { gunzip: gunzip, xmltv: xmltv, merge: merge, serve: serve };
  }

  /* ---------- regions ---------- */

  var M = matcher();

  // Region: name prefixes, then words found in category names.
  var REGIONS = {
    ARAB: ['ar uae sy lb eg iq ps jo kw qa sa ksa bh om ye ly tn dz mor mr sd', 'arab|emirates|syria|lebanon|egypt|iraq|palestine|jordan|kuwait|qatar|saudi|bahrain|oman|yemen|libya|tunisia|algeria|morocco|mauritania|sudan'],
    AF: ['afg', 'afghanistan'], AL: ['al alb', 'albania'], AM: ['arm', 'armenia'], ARG: ['arg', 'argentina'], AT: ['at aut', 'austria'],
    AU: ['au aus', 'australia'], AZ: ['az aze', 'azerbaijan'], BA: ['ba bih', 'bosnia'], BE: ['be bel', 'belgium'],
    BG: ['bg bu bul', 'bulgaria'], BR: ['br bra', 'brazil'], CA: ['ca can', 'canada'], CH: ['ch sw swi', 'switzerland'],
    CO: ['co col', 'colombia'], CZ: ['cz cze', 'czech'], DE: ['de ger', 'germany'], DK: ['dk den', 'denmark'],
    ES: ['es esp', 'spain'], FI: ['fi fin', 'finland'], FR: ['fr fra', 'france'], GE: ['ge geo', 'georgia'],
    GR: ['gr gre', 'greece'], HR: ['hr cro', 'croatia'], HU: ['hu hun', 'hungary'], ID: ['id', 'indonesia'],
    IE: ['ie ire irl', 'ireland'], IL: ['is il isr', 'israel'], IN: ['in ind', 'india'], IR: ['ir', '\\biran'],
    IT: ['it ita', 'italy'], MK: ['mk mkd', 'macedonia'], MX: ['mx mex latin', 'mexico|latino'], NL: ['nl ned', 'netherland'],
    NO: ['no nor', 'norway'], PE: ['peru', 'peru'], PH: ['ph', 'philippines'], PK: ['pk pak', 'pakistan'],
    PL: ['pl pol', 'poland'], PT: ['pt por', 'portugal'], RO: ['ro rom', 'romania'], RS: ['rs srb ser', 'serbia'],
    RU: ['ru rus', 'russia'], SE: ['se swe', 'sweden'], SI: ['slo', 'slovenia'], TR: ['tr tur', 'turkey'],
    UA: ['ua ukr', 'ukraine'], UK: ['uk gb eng', 'united kingdom|\\buk\\b|england'], US: ['us usa', '\\busa?\\b|united states'],
    UZ: ['uz', 'uzbekistan']
  };
  // Regions the guide site has no usable file for.
  var NO_GUIDE = 'AF AM AZ GE IR MK PK RU SI UZ'.split(' ');
  // Other names of the same channel, tried after its own name.
  var ALIAS = {
    ARAB: [[/^aljazeera$/, 'aljazeeraarabic'], [/^thmanayh/, 'thmanyah'], [/^adsport/, 'abudhabisport']],
    PL: [[/^polsatsportpremiumppv/, 'polsatsportpremium']],
    PT: [[/^elevensport/, 'dazn']],                       // renamed in 2024
    RS: [[/^arenasportpremium/, 'arenapremium']],
    TR: [[/^(bein|s)sport1$/, '$1sport']]
  };
  // Categories that mix countries, and regions whose channels are often listed under a neighbour.
  var MIXED = [[/european/i, ['PT', 'RS']]];
  var ALSO = { IE: ['UK'], CA: ['US'], AT: ['DE'], BA: ['RS', 'HR'], HR: ['RS'], MK: ['RS'], SI: ['HR', 'RS'] };
  // Country codes that belong to a region with another name (tvg-ids and icons).
  var CODES = { GB: 'UK', AR: 'ARG' };
  'AE SA EG QA LB SY JO KW IQ BH OM PS YE LY TN DZ MA MR SD'.split(' ').forEach(function (c) { CODES[c] = 'ARAB'; });

  var byPrefix = {}, byWord = [];
  Object.keys(REGIONS).forEach(function (r) {
    REGIONS[r][0].split(' ').forEach(function (p) { byPrefix[p] = r; });
    byWord.push([new RegExp(REGIONS[r][1], 'i'), r]);
  });

  // 'PL' -> 'PL', 'GB' -> 'UK', 'SY' -> 'ARAB'; '' for a country without a region.
  function regionOf(code) { code = code.toUpperCase(); return CODES[code] || (REGIONS[code] ? code : ''); }
  function withNeighbours(r) { return [r].concat(ALSO[r] || []); }

  function regions(ch) {
    var r = byPrefix[M.prefix(ch.name)], i;
    if (r) return withNeighbours(r);
    var m = /\.([a-z]{2})(@|$)/i.exec(ch.id || '');
    if (m && regionOf(m[1])) return withNeighbours(regionOf(m[1]));
    for (i = 0; i < MIXED.length; i++) if (MIXED[i][0].test(ch.group)) return MIXED[i][1];
    for (i = 0; i < byWord.length; i++) if (byWord[i][0].test(ch.group)) return withNeighbours(byWord[i][1]);
    return ['ARAB'];
  }

  var known = new WeakMap(), own = Object.prototype.hasOwnProperty;
  function info(ch) {
    var k = known.get(ch);
    if (!k) known.set(ch, k = { key: M.key(ch.name), look: look(ch), shifted: M.shifted(ch.name), guide: null });
    return k;
  }

  // Where to look a channel up, in order: [[region, key], ...].
  function look(ch) {
    var key = M.key(ch.name), out = [], where = regions(ch);
    // In a mixed category the country is a guess, too weak for other names on top.
    var sure = MIXED.every(function (m) { return m[1] !== where; });
    where.forEach(function (r, i) {
      out.push([r, key]);
      if (!i && sure) (ALIAS[r] || []).forEach(function (a) { if (a[0].test(key)) out.push([r, key.replace(a[0], a[1])]); });
    });
    return out;
  }

  var listeners = [], timer = 0;
  function changed() {      // several files often land together: redraw once
    clearTimeout(timer);
    timer = setTimeout(function () { listeners.forEach(function (fn) { fn(); }); }, 50);
  }

  /* ---------- icons ---------- */

  var icons = {};           // file name -> its data; null while it loads

  function iconFile(name) {
    if (icons[name] !== undefined) return icons[name];
    icons[name] = null;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', 'icons/' + name + '.json');
    xhr.onloadend = function () {
      icons[name] = {};
      try { icons[name] = JSON.parse(xhr.responseText); } catch (e) { /* no icons for this region */ }
      changed();
    };
    xhr.send();
    return null;
  }

  // Image address for a live channel, or ''.
  function logo(ch) {
    var c = info(ch), i;
    if (!c.key) return '';
    for (i = 0; i < c.look.length; i++) {
      var f = iconFile(c.look[i][0]);
      if (!f) return '';
      if (own.call(f, c.look[i][1])) return f[c.look[i][1]];
    }
    var brands = iconFile('BRANDS') || [];
    for (i = 0; i < brands.length; i++) if (c.key.indexOf(brands[i][0]) === 0) return brands[i][1];
    return '';
  }

  /* ---------- guide ---------- */

  var ASK_MS = 600;               // a channel only passed by while scrolling is not asked for
  var AGAIN_MS = 30 * 60000;      // ask the worker again: it may have a newer guide
  var worker = null, asked = {}, lastId = 0, askTimer = 0, wanted = null, stats = null;
  var version = 0;                // counts renewed guides: answers from before are asked again, and shown meanwhile

  function start() {
    var src = 'var R=(' + reader + ')((' + matcher + ')());R.serve(self);';
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    var m = /[?&]guide=([^&]+)/.exec(location.search);
    if (m) worker.postMessage({ site: decodeURIComponent(m[1]) });
    worker.onmessage = function (e) {
      var d = e.data;
      if (d.stats) { stats = d.stats; return; }
      if (d.renewed) { version++; changed(); return; }
      var c = asked[d.id];
      delete asked[d.id];
      if (!c) return;
      c.guide = { list: d.list, version: version, at: Date.now() - (d.failed ? AGAIN_MS - 10 * 60000 : 0) };
      c.asking = false;
      changed();
    };
  }

  // Can this app read the guide at all? On the TV yes; in a browser only with ?guide=.
  var able = typeof Worker !== 'undefined' && typeof location !== 'undefined' &&
    (location.protocol === 'file:' || typeof tizen !== 'undefined' || /[?&]guide=/.test(location.search));

  function ask(c) {
    if (c.asking) return;
    wanted = c;
    clearTimeout(askTimer);
    askTimer = setTimeout(function () {
      if (wanted !== c || c.asking) return;
      if (!worker) start();
      wanted = null;
      c.asking = true;
      asked[++lastId] = c;
      worker.postMessage({ id: lastId, look: c.where });
    }, ASK_MS);
  }

  // { loading, now: { title, start, end } | null, next: [the same, at most n] }; times in ms.
  function now(ch, n) {
    var out = { loading: false, now: null, next: [] }, c = info(ch);
    if (!able || !c.key || c.shifted) return out;
    if (!c.where) c.where = c.look.filter(function (l) { return NO_GUIDE.indexOf(l[0]) === -1; });
    if (!c.where.length) return out;
    // While scrolling, wanted moves on; a call for the same channel must not restart its timer.
    if ((!c.guide || c.guide.version !== version || Date.now() - c.guide.at > AGAIN_MS) && wanted !== c) ask(c);
    if (!c.guide) { out.loading = true; return out; }
    var list = c.guide.list, t = Date.now() / 60000;
    if (!list) return out;
    for (var i = 0; i + 2 < list.length; i += 2) {
      if (list[i + 2] <= t || !list[i + 1]) continue;
      var p = { title: list[i + 1], start: list[i] * 60000, end: list[i + 2] * 60000 };
      if (list[i] <= t) out.now = p;
      else if (out.next.length < (n || 1)) out.next.push(p);
      else break;
    }
    return out;
  }

  return {
    logo: logo, now: now,
    onChange: function (fn) { listeners.push(fn); },
    // For tools/ and debugging.
    match: M, matcherSource: matcher, regions: regions, look: look, regionOf: regionOf, reader: reader,
    stats: function () { if (worker) worker.postMessage({ stats: true }); return stats; }
  };
})();
