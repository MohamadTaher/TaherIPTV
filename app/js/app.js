/* Taher IPTV - home, live TV guide, full-screen player and playlists, driven by the TV remote.

   Screens: 'home', 'live' (guide and full screen), 'playlists', plus screens that other modules
   register through App.register (js/vod.js: 'movies' and 'series'; js/settings.js: 'settings').
   The current screen is on <body data-screen="...">, so each screen's CSS shows its own container.

   Screen contract for App.register(name, screen):
     open(arg)              screen becomes current (arg from App.go)
     close()                screen stops being current
     key(e, k)              a key press; k is already mapped (desktop keys -> remote codes, except while
                            an <input> has focus). Call e.preventDefault() unless an input is typing.
     onState(state, detail) optional: Player state while this screen is current
     tick()                 optional: once a second while current
     onVisibility(hidden)   optional: app hidden/shown while current (default: Player.stop on hide)
     onLoad(data)           optional: a playlist finished loading (called whether current or not) */
(function () {
  'use strict';

  var KEY = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
    CH_UP: 427, CH_DOWN: 428, PLAY: 415, PAUSE: 19, PLAY_PAUSE: 10252, STOP: 413, INFO: 457,
    REWIND: 412, FAST_FORWARD: 417,
    IME_DONE: 65376, IME_CANCEL: 65385
  };
  var LIST_ROWS = 14;
  var CAT_ROWS = 13;
  var TRACK = 960;          // scroll track height in px (matches .scroll in CSS)
  var OSD_MS = 5000;
  var NUM_MS = 1600;
  var FAV = [{ list: 'red', name: 'Red' }, { list: 'green', name: 'Green' }, { list: 'blue', name: 'Blue' }];
  var HEART = '<path d="M12 20.3l-1.3-1.2C5.6 14.5 2.6 11.8 2.6 8.4c0-2.7 2.1-4.8 4.8-4.8 1.6 0 3.2.8 4.6 2.2 1.4-1.4 3-2.2 4.6-2.2 2.7 0 4.8 2.1 4.8 4.8 0 3.4-3 6.1-8.1 10.7z"/>';
  var GRIP = '<svg viewBox="0 0 24 24" class="grip"><path d="M5 8h14M5 12h14M5 16h14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" class="eye-off"><path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M4 20L20 4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  var EYE = '<svg viewBox="0 0 24 24" class="eye"><path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="2.6" fill="currentColor"/></svg>';
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var TILES = [
    { id: 'live', name: 'Live TV',
      icon: '<rect x="2.5" y="4" width="19" height="13" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8 20.5h8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="7" cy="8" r="1.3" fill="currentColor"/>' },
    { id: 'movies', name: 'Movies',
      icon: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10 8.3v7.4l6-3.7z" fill="currentColor"/>' },
    { id: 'series', name: 'Series',
      icon: '<rect x="3" y="5" width="18" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M7 5v14M17 5v14M3 9.5h4M3 14.5h4M17 9.5h4M17 14.5h4" stroke="currentColor" stroke-width="1.5"/>' },
    { id: 'playlists', name: 'Playlists',
      icon: '<path d="M4 6.5h11M4 11.5h11M4 16.5h7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M15.5 14v6.2l4.8-3.1z" fill="currentColor"/>' },
    { id: 'settings', name: 'Settings',
      icon: '<circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 2.8v2.6M12 18.6v2.6M21.2 12h-2.6M5.4 12H2.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8M18.5 18.5l-1.8-1.8M7.3 7.3L5.5 5.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' }
  ];

  var $ = function (id) { return document.getElementById(id); };

  var S = {
    screen: 'home',        // see the header comment
    data: null,            // loaded playlist data (see sources.js)
    loadError: '',
    channels: [], cats: [], view: [],
    catIndex: 0, listIndex: 0,
    allCats: [],           // every category in the saved order; S.cats is the part the drawer lists
    catMode: '',           // drawer: '' | 'reorder' (green key) | 'hide' (yellow key)
    catHeld: false,        // reorder mode: the focused category is picked up and moves with up/down
    zone: 'cats',          // live guide: 'list' | 'cats' (drawer open) | 'search'
    mode: 'guide',         // live: 'guide' | 'full'
    favMode: false,        // red key: three hearts on every row, OK adds/removes the focused heart's list
    heart: 0,              // focused heart in favourite mode (index into FAV)
    moving: false,         // reorder mode (green key in a favourites category)
    held: false,           // reorder mode: the focused channel is picked up and moves with up/down
    playing: null,
    state: 'idle', stateDetail: '',
    sort: Store.get('sort', 'num'),
    aspect: Player.setAspect(Store.get('liveAspect', 'fill')),   // channels fill the screen; green toggles Fit
    query: '',
    loading: false,
    tile: 0,
    num: '', numTimer: 0, osdTimer: 0, toastTimer: 0, exitArmed: false
  };

  // Home screen focus: 'tiles' (bottom), 'search' (top) or 'row' (H.row = index into H.rows).
  // Rows exist only while searching (H.query set); otherwise the home screen shows just the tiles.
  var H = { zone: 'tiles', row: 0, rows: [], idx: {}, query: '', searchTimer: 0 };
  var HOME_CARDS = 6;      // cards visible per row
  var HOME_RESULTS = 60;   // search results kept per row

  var screens = {};        // registered by other modules
  var loadListeners = [];

  /* ---------- helpers ---------- */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function initials(name) {
    var words = String(name).replace(/\(.*?\)|\[.*?\]/g, '').split(/[\s\-_.:]+/).filter(Boolean);
    var s = words.length > 1 ? words[0].charAt(0) + words[1].charAt(0) : (words[0] || '?').slice(0, 2);
    return s.toUpperCase();
  }

  function tint(name) {
    var h = 0;
    name = String(name);
    for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
    return 'linear-gradient(135deg,hsl(' + h + ',38%,34%),hsl(' + ((h + 40) % 360) + ',42%,24%))';
  }

  // Image with tinted initials behind it; the initials show when there is no image or it fails.
  // A live channel whose own icon is missing or dead gets the public one (js/epg.js).
  function logoHtml(ch, cls) {
    var srcs = [ch.logo || ch.poster || '', ch.url && !ch.kind ? Epg.logo(ch) : ''].filter(function (src) {
      return src && images[src] !== false && !deadHost(src);
    });
    var html = '<span class="ini" style="background:' + tint(ch.name) + '">' + esc(initials(ch.name)) + '</span>';
    if (srcs.length) {
      html += '<img src="' + esc(srcs[0]) + '"' + (srcs[1] ? ' data-alt="' + esc(srcs[1]) + '"' : '') +
        ' referrerpolicy="no-referrer" onload="App.image(this, true)" onerror="App.image(this, false)">';
    }
    // An image that loaded before shows at once, so the initials do not flash on every key press.
    return '<span class="' + cls + (images[srcs[0]] ? ' has-img' : '') + '">' + html + '</span>';
  }

  var images = {};         // image address -> true (loaded) | false (failed)
  var hosts = {};          // server -> images that failed there, or -1 once one loaded
  var DEAD_AFTER = 5;      // a server that only fails is not asked any more (providers often list dead icons)

  function hostOf(src) { return (/^[a-z]+:\/\/([^\/]+)/i.exec(src) || ['', ''])[1]; }
  function deadHost(src) { return hosts[hostOf(src)] >= DEAD_AFTER; }

  function imageDone(img, ok) {
    var src = img.getAttribute('src'), host = hostOf(src), alt = img.getAttribute('data-alt'), box = img.parentNode;
    if (images[src] === undefined) hosts[host] = ok || hosts[host] === -1 ? -1 : (hosts[host] || 0) + 1;
    // Imgur answers for a deleted image with a grey 161x81 one.
    if (ok && host === 'i.imgur.com' && img.naturalWidth === 161 && img.naturalHeight === 81) ok = false;
    images[src] = ok;
    if (!box) return;
    if (ok) box.classList.add('has-img');
    else if (alt) { img.removeAttribute('data-alt'); img.setAttribute('src', alt); }
    else box.removeChild(img);
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function windowStart(index, count, visible) {
    return clamp(index - Math.floor(visible / 2), 0, Math.max(0, count - visible));
  }

  function pad(n) { return ('0' + n).slice(-2); }
  function hhmm(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function dateStr(d) { return DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); }
  function dayStr(ms) { var d = new Date(ms); return pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + '/' + d.getFullYear(); }

  function dur(ms) {
    var s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return (h ? h + ':' + pad(m) : m) + ':' + pad(s % 60);
  }

  function count(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  function format(url) {
    if (/\.m3u8(\?|$)/i.test(url)) return 'HLS';
    if (/\.mpd(\?|$)/i.test(url)) return 'DASH';
    if (/\.mp4(\?|$)/i.test(url)) return 'MP4';
    if (/\.ts(\?|$)/i.test(url)) return 'TS';
    return 'Stream';
  }

  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3000);
  }

  function sameCh(a, b) { return !!a && !!b && a.url === b.url; }
  function isLive() { return S.state === 'playing' || S.state === 'buffering'; }
  function isFav(ch, list) { return !!ch && Library.isFav('live', ch.url, list); }
  function favLists(ch) { return ch ? Library.favLists('live', ch.url) : []; }
  function heartSvg(list, on, cls) {
    return '<svg viewBox="0 0 24 24" class="heart ' + list + (on ? ' on' : '') + (cls ? ' ' + cls : '') + '">' + HEART + '</svg>';
  }
  function favCat() { var c = S.cats[S.catIndex]; return c && c.id === 'fav' ? c : null; }

  /* ---------- screens ---------- */

  function register(name, screen) { screens[name] = screen; }

  function go(name, arg) {
    if (name !== 'home' && name !== 'live' && name !== 'playlists' && !screens[name]) {
      toast('Coming soon');
      return;
    }
    var prev = S.screen;
    if (prev === name && name !== 'playlists') return;
    leave(prev, name);
    S.screen = name;
    document.body.setAttribute('data-screen', name);
    if (name === 'home') openHome();
    else if (name === 'live') openLive(arg);
    else if (name === 'playlists') openPlaylists(prev);
    else screens[name].open(arg);
  }

  function leave(name, next) {
    if (name === 'live') {
      $('osd').classList.remove('show');
      document.body.classList.remove('full');
      S.mode = 'guide';
      endModes();
      if (S.catMode) { S.catMode = ''; S.catHeld = false; showCats(S.cats[S.catIndex]); }
      if (next !== 'playlists') stopLive();
    } else if (name === 'playlists') {
      $('playlists').classList.remove('show');
    } else if (screens[name]) {
      screens[name].close();
    }
  }

  function stopLive() {
    if (S.playing) Player.stop();
    S.playing = null;
    document.body.classList.remove('has-video', 'full');
  }

  /* ---------- data ---------- */

  // Channels of one favourites list, in the list's own order.
  function favChannels(list) {
    var byUrl = {}, out = [];
    S.channels.forEach(function (ch) { byUrl[ch.url] = ch; });
    Library.favs('live', list).forEach(function (f) { if (byUrl[f.url || f.id]) out.push(byUrl[f.url || f.id]); });
    return out;
  }

  // Live favourites and history are keyed by stream URL. Xtream live streams moved from .m3u8 to .ts
  // (2026-11-07, faster start), so saved entries are moved to the URL the list now has.
  function moveLiveKeys() {
    var byUrl = {};
    S.channels.forEach(function (ch) { byUrl[ch.url] = true; });
    Library.rekey('live', function (url) {
      if (!url || byUrl[url]) return null;
      var alt = url.replace(/\.m3u8$/, '.ts');
      return alt !== url && byUrl[alt] ? alt : null;
    });
  }

  function recentChannels() {
    var byUrl = {}, out = [];
    S.channels.forEach(function (ch) { byUrl[ch.url] = ch; });
    Library.history('live').forEach(function (h) { if (byUrl[h.url || h.id]) out.push(byUrl[h.url || h.id]); });
    return out;
  }

  function buildCats() {
    var counts = {}, groups = [], order = S.channels.groupOrder;
    S.channels.forEach(function (ch) {
      if (!counts[ch.group]) { counts[ch.group] = 0; groups.push(ch.group); }
      counts[ch.group]++;
    });
    if (order) groups.sort(function (a, b) { return (order[a] === undefined ? 1e9 : order[a]) - (order[b] === undefined ? 1e9 : order[b]); });
    else groups.sort(function (a, b) { return a.localeCompare(b); });
    var rest = FAV.map(function (f) { return { id: 'fav', list: f.list, name: f.name + ' favourites', count: 0 }; })
      .concat([{ id: 'recent', name: 'Recently watched', count: 0 }])
      .concat(groups.map(function (g) { return { id: 'group', group: g, name: g, count: counts[g] }; }));
    // The saved order first; categories it does not know yet keep their own order after those.
    var pos = {};
    (Library.catPrefs('live').order || []).forEach(function (k, i) { pos[k] = i; });
    rest = rest.map(function (c, i) { return { c: c, i: i, p: pos[catKey(c)] }; }).sort(function (a, b) {
      if (a.p === undefined || b.p === undefined) return a.p === b.p ? a.i - b.i : a.p === undefined ? 1 : -1;
      return a.p - b.p;
    }).map(function (x) { return x.c; });
    S.allCats = [{ id: 'all', name: 'All channels', count: S.channels.length }].concat(rest);
    S.catMode = '';
    S.catHeld = false;
    refreshCounts();
    showCats(null);
  }

  // Key a category is saved under. 'All channels' is always first and always shown.
  function catKey(c) { return c.id === 'fav' ? 'fav-' + c.list : c.id === 'group' ? 'g:' + c.group : c.id; }
  function isHidden(c) { var h = Library.catPrefs('live').hidden; return c.id !== 'all' && !!h && !!h[catKey(c)]; }

  // S.cats is what the drawer lists: every category in hide mode, otherwise the shown ones. Focus stays on
  // 'keep' when it is listed, else on the nearest shown category above it.
  function showCats(keep) {
    var all = S.catMode === 'hide';
    if (keep && !all && isHidden(keep)) {
      var i = S.allCats.indexOf(keep);
      while (i > 0 && isHidden(S.allCats[i])) i--;
      keep = S.allCats[Math.max(0, i)];
    }
    S.cats = all ? S.allCats.slice() : S.allCats.filter(function (c) { return !isHidden(c); });
    var at = keep ? S.cats.indexOf(keep) : -1;
    S.catIndex = at >= 0 ? at : clamp(S.catIndex, 0, Math.max(0, S.cats.length - 1));
  }

  function refreshCounts() {
    S.allCats.forEach(function (c) {
      if (c.id === 'fav') c.count = favChannels(c.list).length;
      else if (c.id === 'recent') c.count = recentChannels().length;
    });
  }

  // Channels for the current category, filtered by the search text and sorted.
  function buildView(keepFocus) {
    var cat = S.cats[S.catIndex], focused = S.view[S.listIndex];
    var list = !cat ? [] : cat.id === 'all' ? S.channels
      : cat.id === 'fav' ? favChannels(cat.list)
      : cat.id === 'recent' ? recentChannels()
      : S.channels.filter(function (ch) { return ch.group === cat.group; });
    var q = S.query.trim().toLowerCase();
    if (q) list = list.filter(function (ch) { return ch.name.toLowerCase().indexOf(q) !== -1 || String(ch.num) === q; });
    if (S.sort === 'name' && cat && (cat.id === 'all' || cat.id === 'group')) list = list.slice().sort(function (a, b) { return a.name.localeCompare(b.name); });
    S.view = list;

    var target = keepFocus ? focused : S.playing, at = -1;
    for (var i = 0; target && i < list.length; i++) if (sameCh(list[i], target)) { at = i; break; }
    S.listIndex = Math.max(0, at);
  }

  // Loads a saved playlist and makes it the active one.
  function loadPlaylist(pl) {
    if (!pl) { S.data = null; S.loadError = 'No playlist. Add one in Playlists.'; renderHome(); return Promise.resolve(null); }
    S.loading = true;
    S.loadError = '';
    stopLive();
    renderAll();
    return Playlists.load(pl).then(function (data) {
      Playlists.setActive(pl.id);
      Library.setOwner(pl.id);
      S.data = data;
      S.channels = data.live;
      moveLiveKeys();
      S.query = '';
      $('search-input').value = '';
      H.query = '';
      $('h-search-input').value = '';
      H.zone = 'tiles';
      buildCats();
      S.catIndex = 0;
      buildView(false);
      S.zone = 'cats';
      S.loading = false;
      renderAll();
      var parts = [count(data.live.length) + ' channels'];
      if (data.movies.length) parts.push(count(data.movies.length) + ' movies');
      if (data.series.length) parts.push(count(data.series.length) + ' series');
      toast('Loaded ' + pl.name + ' · ' + parts.join(' · '));
      announce(data);
      // Xtream movies and series arrive after the live channels.
      if (data.vod) {
        data.vod.then(function () {
          if (S.data !== data) return;   // another playlist was loaded meanwhile
          renderAll();
          announce(data);
        });
      }
      return data;
    }).catch(function (err) {
      S.loading = false;
      S.loadError = 'Could not load ' + pl.name + ': ' + (err.message || err);
      toast(S.loadError);
      renderAll();
      throw err;
    });
  }

  function announce(data) {
    for (var name in screens) if (screens.hasOwnProperty(name) && screens[name].onLoad) screens[name].onLoad(data);
    loadListeners.forEach(function (fn) { fn(data); });
  }

  function renderAll() {
    if (S.screen === 'home') renderHome();
    else if (S.screen === 'live') render();
    else if (S.screen === 'playlists') renderPlaylists();
  }

  /* ---------- home ---------- */

  function openHome() {
    stopLive();
    renderHome();
  }

  function tileCount(id) {
    var d = S.data;
    if (S.loading) return 'Loading…';
    if (id === 'playlists') { var n = Playlists.list().length; return n + (n === 1 ? ' playlist' : ' playlists'); }
    if (id === 'settings') return 'Account, history, favourites';
    if (!d) return '';
    if (id === 'live') return count(d.live.length) + ' channels';
    if (d.vodLoading && (id === 'movies' || id === 'series')) return 'Loading…';
    if (id === 'movies') return d.movies.length ? count(d.movies.length) + ' movies' : 'None in this playlist';
    if (id === 'series') return d.series.length ? count(d.series.length) + ' series' : 'None in this playlist';
    return '';
  }

  function renderHome() {
    var pl = Playlists.active(), acc = S.data && S.data.account;
    $('h-playlist').innerHTML = pl ? '<span class="k">Playlist</span>' + esc(pl.name) : '<span class="k">No playlist</span>';
    var a = '';
    if (S.loading) a = '<span class="spin-sm"></span>Loading playlist…';
    else if (S.loadError) a = '<span class="bad">' + esc(S.loadError) + '</span>';
    else if (acc) {
      a = '<span class="k">Status</span><span class="' + (acc.active ? 'ok' : 'bad') + '">' + esc(acc.status) + '</span>' +
        '<span class="sep"></span><span class="k">Expires</span><span class="v">' + (acc.expiry ? dayStr(acc.expiry) : 'Unlimited') + '</span>';
    } else if (S.data) a = '<span class="k">Status</span><span class="ok">Loaded</span><span class="sep"></span><span class="k">M3U playlist</span>';
    $('h-account').innerHTML = a;

    var h = new Date().getHours();
    $('h-hi').innerHTML = '<b>' + (h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + '</b>';

    buildHomeRows();
    if (H.zone === 'row' && !H.rows.length) H.zone = H.query ? 'search' : 'tiles';
    if (H.zone === 'tiles' && H.query) H.zone = 'search';
    H.row = clamp(H.row, 0, Math.max(0, H.rows.length - 1));
    $('home').className = 'home z-' + H.zone + (H.query ? ' searching' : '');
    renderHomeRows();

    var html = '';
    TILES.forEach(function (t, i) {
      html += '<div class="tile tile-' + t.id + (i === S.tile ? ' sel' : '') + '">' +
        '<svg viewBox="0 0 24 24" class="tile-icon">' + t.icon + '</svg>' +
        '<div class="tile-name">' + t.name + '</div><div class="tile-sub">' + esc(tileCount(t.id)) + '</div></div>';
    });
    $('tiles').innerHTML = html;
    renderHomeLegend();
  }

  // A home card: { kind: 'live' | 'movie' | 'series', it, sub, pct }.
  function liveCard(ch) { return { kind: 'live', it: ch, sub: (ch.num ? 'Ch ' + ch.num + ' · ' : '') + (ch.group || '') }; }

  function vodCard(kind, it, h) {
    var sub = it.group || '', pct = 0;
    if (h && h.dur > 0 && h.pos > 0 && h.pos < h.dur) {
      pct = 100 * h.pos / h.dur;
      sub = Math.max(1, Math.round((h.dur - h.pos) / 60000)) + ' min left';
    }
    if (kind === 'series' && h && h.ep) {
      var c = 'S' + pad(h.ep.season) + 'E' + pad(h.ep.num);
      sub = pct ? c + ' · ' + sub : 'Next after ' + c;
    }
    return { kind: kind, it: it, sub: sub, pct: pct };
  }

  function buildHomeRows() {
    var rows = [];
    if (S.data) {
      if (H.query.trim()) {
        var q = H.query.trim().toLowerCase();
        var match = function (it) { return (it.name || '').toLowerCase().indexOf(q) !== -1; };
        var ch = S.channels.filter(function (c) { return match(c) || String(c.num) === q; });
        var mv = (S.data.movies || []).filter(match), sr = (S.data.series || []).filter(match);
        if (ch.length) rows.push({ id: 'r-live', title: 'Channels', total: ch.length, cards: ch.slice(0, HOME_RESULTS).map(liveCard) });
        if (mv.length) rows.push({ id: 'r-movie', title: 'Movies', total: mv.length, cards: mv.slice(0, HOME_RESULTS).map(function (it) { return vodCard('movie', it, null); }) });
        if (sr.length) rows.push({ id: 'r-series', title: 'Series', total: sr.length, cards: sr.slice(0, HOME_RESULTS).map(function (it) { return vodCard('series', it, null); }) });
      }
    }
    H.rows = rows;
    rows.forEach(function (r) { H.idx[r.id] = clamp(H.idx[r.id] || 0, 0, r.cards.length - 1); });
  }

  function cardHtml(c, sel) {
    var img = logoHtml(c.it, 'h-img' + (c.kind === 'live' ? '' : ' poster'));
    if (c.pct > 0) img = img.replace(/<\/span>$/, '<span class="v-prog"><i style="width:' + c.pct.toFixed(1) + '%"></i></span></span>');
    return '<div class="h-card' + (sel ? ' sel' : '') + '">' + img +
      '<div class="h-title">' + esc(c.it.name || '') + '</div><div class="h-sub">' + esc(c.sub || '') + '</div></div>';
  }

  function renderHomeRows() {
    var html = '';
    if (!H.rows.length) {
      if (H.query.trim()) html = '<div class="h-empty">Nothing found for “' + esc(H.query.trim()) + '”<small>Try a shorter word or part of the name</small></div>';
    }
    H.rows.forEach(function (r, ri) {
      var at = H.idx[r.id], first = windowStart(at, r.cards.length, HOME_CARDS);
      html += '<div class="h-row"><div class="h-label">' + esc(r.title) + '<span>' + count(r.total) + '</span></div><div class="h-cards">';
      r.cards.slice(first, first + HOME_CARDS).forEach(function (c, j) {
        html += cardHtml(c, H.zone === 'row' && H.row === ri && first + j === at);
      });
      html += '</div></div>';
    });
    $('h-rows').innerHTML = html;
  }

  function renderHomeLegend() {
    var html;
    if (H.zone === 'search') {
      html = '<span><kbd>OK</kbd>Type</span><span><kbd>▼</kbd>' + (H.rows.length ? 'Results' : 'Menu') + '</span>' +
        '<span><kbd>BACK</kbd>' + (H.query ? 'Clear' : 'Close') + '</span>';
    } else {
      var card = H.zone === 'row' ? curCard() : null;
      html = '<span><kbd>◀ ▶</kbd>Move</span><span><kbd>OK</kbd>' + (card && card.kind === 'live' ? 'Watch' : 'Open') + '</span>' +
        '<span><i class="dot yellow"></i>Search</span><span><i class="dot blue"></i>Playlists</span>' +
        '<span><kbd>BACK</kbd>' + (H.query ? 'Clear search' : 'Exit') + '</span>';
    }
    $('home-legend').innerHTML = html;
  }

  function curCard() {
    var r = H.rows[H.row];
    return r ? r.cards[H.idx[r.id]] : null;
  }

  function homeSearchInput() { return $('h-search-input'); }

  function openHomeSearch() {
    H.zone = 'search';
    renderHome();
    homeSearchInput().focus();
  }

  function clearHomeSearch() {
    clearTimeout(H.searchTimer);
    H.query = '';
    homeSearchInput().value = '';
    H.zone = 'search';
    renderHome();
  }

  function onHomeTyped() {
    clearTimeout(H.searchTimer);
    H.searchTimer = setTimeout(function () {
      H.query = homeSearchInput().value;
      H.row = 0;
      H.idx = {};
      renderHome();
    }, 250);
  }

  // Down: search box -> first row -> next rows -> tiles (no tiles while searching).
  function homeDown() {
    if (H.zone === 'search') {
      if (H.rows.length) { H.zone = 'row'; H.row = 0; } else if (!H.query) H.zone = 'tiles';
    } else if (H.zone === 'row') {
      if (H.row < H.rows.length - 1) H.row++; else if (!H.query) H.zone = 'tiles';
    }
  }

  function homeUp() {
    if (H.zone === 'tiles') {
      if (H.rows.length) { H.zone = 'row'; H.row = H.rows.length - 1; } else H.zone = 'search';
    } else if (H.zone === 'row') {
      if (H.row > 0) H.row--; else H.zone = 'search';
    }
  }

  function openCard(c) {
    if (!c) return;
    if (c.kind === 'live') { go('live', { play: c.it }); return; }
    if (App.openTitle) App.openTitle(c.kind, c.it);
  }

  function homeKey(e, k) {
    var input = homeSearchInput();
    if (document.activeElement === input) {
      if (k === KEY.ENTER || k === KEY.IME_DONE || k === KEY.DOWN) {
        input.blur(); e.preventDefault();
        clearTimeout(H.searchTimer);
        H.query = input.value;
        H.row = 0;
        H.idx = {};
        buildHomeRows();
        homeDown();
        renderHome();
      } else if (k === KEY.IME_CANCEL || k === KEY.BACK || k === 27) {
        input.blur(); e.preventDefault();
      }
      return; // let the keyboard type
    }
    e.preventDefault();
    if (k === KEY.YELLOW) { openHomeSearch(); return; }
    if (k === KEY.BLUE) { go('playlists'); return; }
    if (k === KEY.BACK) {
      if (H.query) clearHomeSearch();
      else if (H.zone !== 'tiles') { H.zone = 'tiles'; renderHome(); }
      else armExit();
      return;
    }
    if (k === KEY.UP) homeUp();
    else if (k === KEY.DOWN) homeDown();
    else if (H.zone === 'search') {
      if (k === KEY.ENTER) input.focus();
      return;
    } else if (H.zone === 'row') {
      var r = H.rows[H.row];
      if (!r) return;
      if (k === KEY.LEFT) H.idx[r.id] = clamp(H.idx[r.id] - 1, 0, r.cards.length - 1);
      else if (k === KEY.RIGHT) H.idx[r.id] = clamp(H.idx[r.id] + 1, 0, r.cards.length - 1);
      else if (k === KEY.ENTER) { openCard(curCard()); return; }
      else return;
    } else {
      if (k === KEY.LEFT) S.tile = clamp(S.tile - 1, 0, TILES.length - 1);
      else if (k === KEY.RIGHT) S.tile = clamp(S.tile + 1, 0, TILES.length - 1);
      else if (k === KEY.ENTER) { openTile(TILES[S.tile].id); return; }
      else return;
    }
    renderHome();
  }

  function openTile(id) {
    if (id === 'playlists' || id === 'settings') { go(id); return; }
    if (S.loading) { toast('Playlist is still loading'); return; }
    if (!S.data) { toast(S.loadError || 'Add a playlist first'); go('playlists'); return; }
    if (S.data.vodLoading && (id === 'movies' || id === 'series')) { toast((id === 'movies' ? 'Movies' : 'Series') + ' are still loading'); return; }
    if (id === 'movies' && !S.data.movies.length) { toast('This playlist has no movies'); return; }
    if (id === 'series' && !S.data.series.length) { toast('This playlist has no series'); return; }
    if (id === 'live' && !S.data.live.length) { toast('This playlist has no live channels'); return; }
    go(id);
  }

  function armExit() {
    if (S.exitArmed) { exitApp(); return; }
    S.exitArmed = true;
    toast('Press BACK again to exit');
    setTimeout(function () { S.exitArmed = false; }, 2000);
  }

  /* ---------- live: playback ---------- */

  // arg.play: a channel picked on the home screen; it plays full screen from All channels.
  function openLive(arg) {
    S.mode = 'guide';
    S.zone = 'cats';
    endModes();
    refreshCounts();
    if (arg && arg.play) {
      S.query = '';
      searchInput().value = '';
      for (var c = 0; c < S.cats.length; c++) if (S.cats[c].id === 'all') { S.catIndex = c; break; }
      buildView(false);
      for (var j = 0; j < S.view.length; j++) {
        if (sameCh(S.view[j], arg.play)) { S.listIndex = j; S.zone = 'list'; play(S.view[j]); goFull(); return; }
      }
    }
    buildView(false);
    S.listIndex = 0;      // the list starts at its first channel
    // Play where the user left off.
    var last = Library.history('live')[0];
    if (!S.playing && last) {
      for (var i = 0; i < S.view.length; i++) {
        if (S.view[i].url === (last.url || last.id)) { play(S.view[i]); return; }
      }
    }
    render();
  }

  function play(ch) {
    S.playing = ch;
    Library.record('live', { id: ch.url, url: ch.url, name: ch.name, logo: ch.logo, group: ch.group });
    Player.play(ch.url, ch.ua);
    render();
  }

  Player.onState(function (state, detail) {
    var scr = screens[S.screen];
    if (scr) { if (scr.onState) scr.onState(state, detail); return; }
    if (S.screen !== 'live' && S.screen !== 'playlists') return;
    S.state = state;
    S.stateDetail = detail;
    document.body.classList.toggle('has-video', !!S.playing && (isLive() || Player.holding()));
    renderList();
    renderLive();
    if (state === 'error' && S.mode === 'full') showOsd();
  });

  function goFull() {
    if (!S.playing) return;
    S.mode = 'full';
    endModes();
    document.body.classList.add('full');
    renderLive();
    showOsd();
  }

  function goGuide() {
    S.mode = 'guide';
    S.zone = 'list';
    document.body.classList.remove('full');
    $('osd').classList.remove('show');
    for (var j = 0; j < S.view.length; j++) if (sameCh(S.view[j], S.playing)) { S.listIndex = j; break; }
    render();
  }

  function zap(step) {
    var list = S.view.length ? S.view : S.channels;
    if (!list.length) return;
    var at = -1;
    for (var j = 0; j < list.length; j++) if (sameCh(list[j], S.playing)) { at = j; break; }
    var next = (at + step + list.length) % list.length;
    if (list === S.view) S.listIndex = next;
    play(list[next]);
    showOsd();
  }

  function showOsd() {
    if (!S.playing) return;
    renderOsd();
    $('osd').classList.add('show');
    clearTimeout(S.osdTimer);
    S.osdTimer = setTimeout(function () { $('osd').classList.remove('show'); }, OSD_MS);
  }

  function toggleFav(ch, list) {
    if (!ch) return;
    var on = Library.toggleFav('live', { id: ch.url, url: ch.url, name: ch.name, logo: ch.logo, group: ch.group }, list);
    var name = list.charAt(0).toUpperCase() + list.slice(1);
    refreshCounts();
    if (favCat() && favCat().list === list) {
      var keep = S.listIndex;
      buildView(true);
      S.listIndex = clamp(keep, 0, Math.max(0, S.view.length - 1));
    }
    toast(on ? '♥  Added ' + ch.name + ' to ' + name + ' favourites' : 'Removed ' + ch.name + ' from ' + name + ' favourites');
    render();
  }

  function endModes() { S.favMode = false; S.moving = false; S.held = false; }

  function setFavMode(on) {
    endModes();
    S.favMode = on;
    render();
  }

  // Green in a favourites category turns reorder mode on and off.
  function setReorder(on) {
    if (on && S.query) { toast('Clear the search to reorder'); return; }
    if (on && S.view.length < 2) { toast('Add at least two channels to reorder'); return; }
    endModes();
    S.moving = on;
    render();
  }

  // Reorder mode: arrows move the focus; OK picks the focused channel up, and while it is held the
  // arrows carry it through the list (saved at every step); OK or BACK puts it down.
  function reorderKey(k) {
    var cat = favCat(), ch = S.view[S.listIndex], last = S.view.length - 1, to = S.listIndex;
    switch (k) {
      case KEY.UP: to--; break;
      case KEY.DOWN: to++; break;
      case KEY.CH_UP: to -= LIST_ROWS; break;
      case KEY.CH_DOWN: to += LIST_ROWS; break;
      case KEY.ENTER: S.held = !S.held && !!ch; renderList(); return;
      case KEY.BACK: if (S.held) { S.held = false; renderList(); } else setReorder(false); return;
      case KEY.GREEN: setReorder(false); return;
      case KEY.RED: setFavMode(true); return;
      default: return;
    }
    to = clamp(to, 0, last);
    if (to === S.listIndex) return;
    if (S.held && cat && ch) {
      Library.moveFav('live', cat.list, ch.url, to);
      buildView(true);
    } else {
      S.listIndex = to;
    }
    renderList();
    renderInfo();
    renderLive();
  }

  function toggleSort() {
    S.sort = S.sort === 'num' ? 'name' : 'num';
    Store.set('sort', S.sort);
    buildView(true);
    toast(S.sort === 'name' ? 'Sorted A–Z' : 'Sorted by channel number');
    render();
  }

  function toggleAspect() {
    S.aspect = Player.setAspect(S.aspect === 'fit' ? 'fill' : 'fit');
    Store.set('liveAspect', S.aspect);
    showOsd();
  }

  /* ---------- number entry ---------- */

  function digit(d) {
    if (S.num.length >= 4) S.num = '';
    S.num += String(d);
    var box = $('numbox');
    box.textContent = S.num;
    box.classList.add('show');
    clearTimeout(S.numTimer);
    S.numTimer = setTimeout(commitNumber, NUM_MS);
  }

  function commitNumber() {
    var n = parseInt(S.num, 10);
    S.num = '';
    $('numbox').classList.remove('show');
    var ch = S.channels[n - 1];
    if (!ch) { toast('No channel ' + n); return; }
    if (S.mode === 'full') { play(ch); showOsd(); return; }
    S.catIndex = 0;
    S.query = '';
    $('search-input').value = '';
    S.zone = 'list';
    play(ch);
    buildView(false);
    render();
  }

  /* ---------- live: rendering ---------- */

  // Guide classes: focus zone, open drawer, the mode, and the colour of a favourites category.
  function guideClass() {
    var cat = favCat();
    $('guide').className = 'guide zone-' + S.zone + (S.zone === 'cats' ? ' drawer-open' : '') +
      (S.favMode ? ' mode-fav' : S.moving ? ' mode-reorder' : '') + (cat ? ' fav-' + cat.list : '');
  }

  function render() {
    guideClass();
    renderCats();
    renderList();
    renderInfo();
    renderLive();
  }

  function renderCats() {
    var start = windowStart(S.catIndex, S.cats.length, CAT_ROWS), html = '';
    for (var i = start; i < Math.min(S.cats.length, start + CAT_ROWS); i++) {
      var c = S.cats[i];
      var hideMode = S.catMode === 'hide', off = hideMode && isHidden(c), held = S.catHeld && i === S.catIndex;
      var tail = c.count;
      if (hideMode) tail = c.id === 'all' ? '' : off ? EYE_OFF : EYE;
      else if (S.catMode === 'reorder') tail = c.count + (c.id !== 'all' ? GRIP : '');
      html += '<div class="cat' + (c.id === 'fav' ? ' fav-' + c.list : '') + (i === S.catIndex ? (S.zone === 'cats' ? ' sel' : ' current') : '') +
        (off ? ' off' : '') + (held ? ' held' : '') + '">' +
        '<span class="cat-name">' + (held ? '<span class="cat-arrows">▲<br>▼</span>' : '') +
        (c.id === 'fav' ? heartSvg(c.list, true, 'cat-heart') : '') + '<span class="cat-text">' + esc(c.name) + '</span></span>' +
        '<span class="cat-count">' + tail + '</span></div>';
    }
    $('cats').innerHTML = html;
    var pill = S.catMode === 'reorder' ? '<span class="mode-pill pill-reorder">' + GRIP + (S.catHeld ? 'Moving' : 'Reorder') + '</span>'
      : S.catMode === 'hide' ? '<span class="mode-pill pill-hide">' + EYE_OFF + 'Hide</span>' : '';
    $('drawer-title').innerHTML = 'Categories' + pill;
    $('cat-legend').innerHTML = S.catHeld ? '<span><kbd>▲ ▼</kbd>Move</span><span><kbd>OK</kbd>Drop here</span>'
      : S.catMode === 'reorder' ? '<span><kbd>OK</kbd>Pick up</span><span><i class="dot green"></i><kbd>BACK</kbd>Done</span>'
      : S.catMode === 'hide' ? '<span><kbd>OK</kbd>Hide / show</span><span><i class="dot yellow"></i><kbd>BACK</kbd>Done</span>'
      : '<span><kbd>OK</kbd>Open</span><span><i class="dot green"></i>Reorder</span><span><i class="dot yellow"></i>Hide</span>';
  }

  function renderList() {
    var el = $('list'), cat = S.cats[S.catIndex];
    $('list-title').innerHTML = esc(S.query ? 'Search · “' + S.query + '”' : (cat ? cat.name : '')) + modePill();
    $('list-meta').innerHTML = S.view.length
      ? '<b>' + (S.listIndex + 1) + '</b> / ' + S.view.length + (S.sort === 'name' ? '  ·  A–Z' : '') : '';

    var thumb = $('scroll-thumb');
    thumb.parentNode.style.visibility = S.view.length > LIST_ROWS ? 'visible' : 'hidden';
    if (S.view.length > LIST_ROWS) {
      var h = Math.max(36, TRACK * LIST_ROWS / S.view.length);
      thumb.style.display = 'block';
      thumb.style.height = h + 'px';
      thumb.style.top = ((TRACK - h) * S.listIndex / (S.view.length - 1)) + 'px';
    } else {
      thumb.style.display = 'none';
    }

    renderLegend();
    if (S.loading) { el.innerHTML = '<div class="empty"><div class="spinner" style="margin:0 auto 26px"></div>Loading playlist…</div>'; return; }
    if (!S.view.length) {
      el.innerHTML = '<div class="empty">' + (S.query ? 'No channels match “' + esc(S.query) + '”<small>Press BACK to clear the search</small>'
        : cat && cat.id === 'fav' ? 'No ' + cat.name.toLowerCase() + ' yet<small>Press the red button, then OK on a ' + cat.list + ' heart</small>'
        : cat && cat.id === 'recent' ? 'Nothing watched yet'
        : 'No channels') + '</div>';
      return;
    }

    var start = windowStart(S.listIndex, S.view.length, LIST_ROWS), html = '';
    for (var i = start; i < Math.min(S.view.length, start + LIST_ROWS); i++) {
      var ch = S.view[i], on = sameCh(ch, S.playing), sel = i === S.listIndex;
      var held = sel && S.held;
      html += '<div class="row' + (sel ? ' sel' : '') + (on ? ' playing' : '') + (held ? ' held' : '') + '">' +
        logoHtml(ch, 'logo') +
        '<span class="num">' + (held ? '▲<br>▼' : ch.num) + '</span><span class="name">' + esc(ch.name) + '</span>' +
        '<div class="tags">' + rowHearts(ch, sel) +
        (on && isLive() ? '<span class="eq"><i></i><i></i><i></i></span>' : '') + (S.moving ? GRIP : '') + '</div></div>';
    }
    el.innerHTML = html;
  }

  // Favourite mode: all three hearts, filled when the channel is in that list, the focused one ringed.
  // Otherwise: only the filled hearts.
  function rowHearts(ch, sel) {
    var html = '';
    FAV.forEach(function (f, j) {
      var on = isFav(ch, f.list);
      if (S.favMode || on) html += heartSvg(f.list, on, S.favMode && sel && j === S.heart ? 'cur' : '');
    });
    return html ? '<span class="hearts' + (S.favMode ? ' edit' : '') + '">' + html + '</span>' : '';
  }

  // Badge after the list title while a mode is on.
  function modePill() {
    if (S.favMode) return '<span class="mode-pill pill-fav">' + heartSvg('red', true) + heartSvg('green', true) + heartSvg('blue', true) + 'Favourite mode</span>';
    if (S.moving) return '<span class="mode-pill pill-reorder">' + GRIP + (S.held ? 'Moving' : 'Reorder mode') + '</span>';
    return '';
  }

  // Bottom key legend of the guide; it follows the mode.
  function renderLegend() {
    var html;
    if (S.moving && S.held) html = '<span><kbd>▲ ▼</kbd>Move channel</span><span><kbd>OK</kbd>Drop here</span>';
    else if (S.moving) {
      html = '<span><kbd>▲ ▼</kbd>Choose</span><span><kbd>OK</kbd>Pick up</span>' +
        '<span><i class="dot green"></i><kbd>BACK</kbd>Done</span>';
    } else if (S.favMode) {
      html = '<span><kbd>◀ ▶</kbd>Pick a heart</span><span><kbd>OK</kbd>Add / remove</span>' +
        '<span><i class="dot red"></i><kbd>BACK</kbd>Done</span>';
    } else {
      html = '<span><kbd>◀</kbd>Categories</span><span><i class="dot red"></i>Favourites</span>' +
        '<span><i class="dot green"></i>' + (favCat() ? 'Reorder' : 'Sort') + '</span>' +
        '<span><i class="dot yellow"></i>Search</span><span><i class="dot blue"></i>Playlists</span>' +
        '<span><kbd>OK</kbd>Watch</span>';
    }
    $('live-legend').innerHTML = html;
  }

  // Static part of the info panel: the focused channel.
  function renderInfo() {
    var ch = S.view[S.listIndex];
    if (!ch) {
      $('i-logo').innerHTML = '';
      $('i-name').textContent = S.loading ? 'Loading…' : '';
      $('i-sub').textContent = '';
      return;
    }
    $('i-logo').innerHTML = logoHtml(ch, 'i-logo');
    $('i-name').textContent = ch.name;
    $('i-sub').innerHTML = '<b>' + ch.num + '</b>' + esc(ch.group);
  }

  function stateBadge() {
    switch (S.state) {
      case 'loading': return '<span class="badge"><i class="spin"></i>Connecting</span>';
      case 'buffering': return '<span class="badge"><i class="spin"></i>Buffering</span>';
      case 'error': return '<span class="badge warn">Unavailable</span>';
      case 'ended': return '<span class="badge">Ended</span>';
      case 'playing': return '<span class="badge live">' + (Player.info().duration > 0 ? 'Playing' : 'Live') + '</span>';
      default: return '';
    }
  }

  // A programme's times ('20:00 – 21:45') and how much of it has passed, in percent.
  function span(p) { return hhmm(new Date(p.start)) + ' – ' + hhmm(new Date(p.end)); }
  function passed(p) { return clamp(100 * (Date.now() - p.start) / (p.end - p.start), 0, 100); }

  // Parts that change while a stream plays: badges, progress, now/next. Called every second.
  function renderLive() {
    var ch = S.view[S.listIndex];
    var on = !!ch && sameCh(ch, S.playing);
    var p = on ? Player.info() : null;
    var badges = '', time = '', title = '', pct = 0, next = '';
    var g = ch ? Epg.now(ch, 3) : null, none = g && g.loading ? 'Looking for the programme guide…' : 'No programme guide for this channel';

    if (ch) {
      if (on) {
        badges += stateBadge();
        if (p.width) badges += '<span class="badge res">' + p.width + '×' + p.height + '</span>';
      }
      badges += '<span class="badge">' + format(ch.url) + '</span>';
    }

    if (on && S.state === 'error') {
      title = 'Stream unavailable';
      next = esc(S.stateDetail || 'The channel may be offline or geo-blocked') + ' · OK to retry';
    } else if (on && p.duration > 0) {
      time = dur(p.time) + ' / ' + dur(p.duration);
      title = 'Now playing';
      pct = 100 * p.time / p.duration;
      next = 'Press <b>OK</b> for full screen';
    } else if (g && (g.now || g.next.length)) {
      if (g.now) {
        time = span(g.now);
        title = g.now.title;
        pct = passed(g.now);
      } else title = 'Nothing listed right now';
      next = g.next.map(function (n) { return '<div class="epg-row"><b>' + hhmm(new Date(n.start)) + '</b>' + esc(n.title) + '</div>'; }).join('');
    } else if (on) {
      time = isLive() ? 'Live now' : '';
      title = isLive() ? 'Now playing' : S.state === 'loading' ? 'Connecting…' : S.state === 'buffering' ? 'Buffering…' : '';
      pct = isLive() ? 100 : 0;
      next = none + ' · <b>OK</b> full screen';
    } else if (ch) {
      title = 'Press OK to watch';
      next = none;
    }

    $('i-badges').innerHTML = badges;
    $('i-now-time').textContent = time;
    $('i-now').textContent = title;
    $('i-progress').style.width = pct + '%';
    $('i-next').innerHTML = next;
    if (S.mode === 'full') renderOsd();
    renderFullState();
  }

  function renderOsd() {
    var ch = S.playing;
    if (!ch) return;
    var p = Player.info(), now = new Date();
    if ($('o-logo').getAttribute('data-url') !== ch.url) {   // avoid reloading the logo every second
      $('o-logo').innerHTML = logoHtml(ch, 'o-logo');
      $('o-logo').setAttribute('data-url', ch.url);
    }
    $('o-num').textContent = ch.num;
    $('o-name').innerHTML = esc(ch.name) + ' ' + rowHearts(ch, false);
    var g = p.duration > 0 ? { now: null, next: [] } : Epg.now(ch, 1), n = g.next[0];
    $('o-now').innerHTML = '<span class="k">Now</span>' + (g.now ? esc(g.now.title) + '<span class="k t">' + span(g.now) + '</span>'
      : p.duration > 0 ? dur(p.time) + ' / ' + dur(p.duration) : isLive() ? 'Live' : esc(S.state));
    $('o-next').innerHTML = n ? '<span class="k">Next</span><span class="v">' + esc(n.title) + '</span><span class="k t">' + hhmm(new Date(n.start)) + '</span>'
      : '<span class="k">Group</span><span class="v">' + esc(ch.group) + '</span>';
    $('o-progress').parentNode.style.display = g.now ? 'block' : 'none';
    if (g.now) $('o-progress').style.width = passed(g.now) + '%';
    $('o-time').textContent = hhmm(now);
    $('o-date').textContent = dateStr(now);
    $('o-badges').innerHTML = '<span class="aspect"><i class="dot green"></i>Aspect: ' + (S.aspect === 'fit' ? 'Fit' : 'Fill') + '</span>' +
      (p.width ? '<span class="badge res">' + p.width + '×' + p.height + '</span>' : '') + stateBadge();
  }

  function renderFullState() {
    var el = $('full-state'), html = '';
    // While the old channel still plays there is no spinner over it; the info bar shows 'Connecting'.
    if (S.state === 'loading') html = Player.holding() ? '' : '<div class="spinner"></div>Connecting…';
    else if (S.state === 'buffering') html = '<div class="spinner"></div>Buffering…';
    else if (S.state === 'error') html = 'Stream unavailable<small>' + esc(S.stateDetail || 'The channel may be offline or geo-blocked') + '</small>';
    el.innerHTML = html;
    el.classList.toggle('on', !!html);
  }

  /* ---------- playlists ---------- */

  // view: 'list' (saved playlists and actions) | 'm3u' | 'xtream' (add forms) | 'presets'
  var PL = { view: 'list', index: 0, items: [], from: 'home', confirm: '', busy: false, form: {} };

  function openPlaylists(from) {
    PL.from = from === 'playlists' ? PL.from : from;
    document.body.setAttribute('data-under', PL.from);
    PL.view = 'list';
    PL.confirm = '';
    PL.index = 0;
    var act = Playlists.active();
    Playlists.list().forEach(function (p, i) { if (act && p.id === act.id) PL.index = i; });
    renderPlaylists();
    $('playlists').classList.add('show');
  }

  function closePlaylists() {
    blurInputs();
    go(PL.from === 'live' && S.data ? 'live' : 'home');
  }

  function plItems() {
    if (PL.view === 'list') {
      return Playlists.list().map(function (p) { return { type: 'pl', pl: p }; })
        .concat([{ type: 'nav', to: 'xtream', label: 'Add Xtream Codes login', small: 'server · user · password' },
                 { type: 'nav', to: 'm3u', label: 'Add M3U link', small: 'http(s)://…' },
                 { type: 'nav', to: 'presets', label: 'Add a free playlist', small: presetCount() },
                 { type: 'close', label: 'Close', small: 'BACK' }]);
    }
    if (PL.view === 'presets') {
      return Playlists.PRESETS.map(function (p) { return { type: 'preset', preset: p }; })
        .concat([{ type: 'back', label: 'Back', small: 'BACK' }]);
    }
    var fields = PL.view === 'xtream'
      ? [['name', 'Name (optional)', 'text', 'My provider'], ['server', 'Server URL', 'url', 'http://example.com:8080'],
         ['user', 'Username', 'text', ''], ['pass', 'Password', 'password', '']]
      : [['name', 'Name (optional)', 'text', 'My playlist'], ['url', 'M3U link', 'url', 'https://example.com/playlist.m3u']];
    return fields.map(function (f) { return { type: 'input', key: f[0], label: f[1], input: f[2], ph: f[3] }; })
      .concat([{ type: 'save', label: PL.busy ? 'Checking…' : 'Save and load', small: 'OK' },
               { type: 'back', label: 'Cancel', small: 'BACK' }]);
  }

  function presetCount() { return Playlists.PRESETS.length + ' presets'; }

  function hostOf(url) { var m = /^[a-z]+:\/\/([^\/?#]+)/i.exec(url || ''); return m ? m[1] : url || ''; }

  function renderPlaylists() {
    if (S.screen !== 'playlists') return;
    // Keep what was typed: inputs are rebuilt on every render.
    var typed = {};
    Array.prototype.forEach.call(document.querySelectorAll('#pl-items input'), function (inp) { typed[inp.getAttribute('data-key')] = inp.value; });
    for (var k in typed) if (typed.hasOwnProperty(k)) PL.form[k] = typed[k];

    PL.items = plItems();
    PL.index = clamp(PL.index, 0, PL.items.length - 1);
    var act = Playlists.active(), html = '', title = 'Playlists', sub = '', hint = '';

    if (PL.view === 'list') {
      sub = act ? 'Active: ' + act.name + (S.data ? ' · ' + count(S.channels.length) + ' channels' : '') : 'No playlist yet';
      hint = '<span><kbd>OK</kbd>Load</span><span><i class="dot red"></i>Delete</span><span><kbd>BACK</kbd>Close</span>';
    } else if (PL.view === 'presets') {
      title = 'Free playlists'; sub = 'Public free-to-air channels. OK adds and loads one.';
    } else {
      title = PL.view === 'xtream' ? 'Add Xtream Codes login' : 'Add M3U link';
      sub = PL.view === 'xtream' ? 'The details your IPTV provider sent you.' : 'A link to an .m3u or .m3u8 file.';
      hint = '<span><kbd>OK</kbd>Type</span><span><kbd>▲ ▼</kbd>Move</span><span><kbd>BACK</kbd>Cancel</span>';
    }

    PL.items.forEach(function (it, i) {
      var sel = i === PL.index ? ' sel' : '';
      if (it.type === 'pl') {
        var p = it.pl, on = act && p.id === act.id;
        var kind = p.type === 'xtream' ? 'Xtream · ' + p.user + ' @ ' + hostOf(p.server)
          : p.type === 'demo' ? 'Built-in demo' : (Xtream.fromLink(p.url) ? 'Xtream link · ' : 'M3U · ') + hostOf(p.url);
        var warn = PL.confirm === p.id ? '<small class="warn">Press red again to delete</small>' : '';
        html += '<div class="set-item pl-row' + sel + (on ? ' on' : '') + '"><div class="pl-text"><div class="pl-name">' + esc(p.name) +
          '</div><div class="pl-kind">' + esc(kind) + '</div></div>' + warn +
          (on ? '<svg viewBox="0 0 24 24" class="pl-check"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '') +
          '</div>';
      } else if (it.type === 'preset') {
        html += '<div class="set-item' + sel + '">' + esc(it.preset.name) + '</div>';
      } else if (it.type === 'input') {
        html += '<div class="set-label">' + esc(it.label) + '</div>' +
          '<div class="set-item set-input' + sel + '"><input data-key="' + it.key + '" type="' + it.input + '" placeholder="' + esc(it.ph) +
          '" spellcheck="false" autocomplete="off" autocapitalize="off"></div>';
      } else {
        var gap = it.type === 'nav' && PL.items[i - 1] && PL.items[i - 1].type === 'pl' ? ' style="margin-top:22px"' :
          (it.type === 'close' || it.type === 'back' || it.type === 'save') && PL.items[i - 1] && PL.items[i - 1].type !== it.type && it.type !== 'back' ? ' style="margin-top:22px"' : '';
        html += '<div class="set-item' + sel + (it.type === 'nav' ? ' pl-nav' : '') + '"' + gap + '>' + esc(it.label) +
          (it.small ? '<small>' + esc(it.small) + '</small>' : '') + '</div>';
      }
    });

    $('pl-title').textContent = title;
    $('pl-sub').textContent = sub;
    $('pl-items').innerHTML = html;
    $('pl-hint').innerHTML = hint;
    Array.prototype.forEach.call(document.querySelectorAll('#pl-items input'), function (inp) {
      inp.value = PL.form[inp.getAttribute('data-key')] || '';
    });
  }

  function plInput(i) {
    var it = PL.items[i];
    return it && it.type === 'input' ? document.querySelector('#pl-items input[data-key="' + it.key + '"]') : null;
  }

  function blurInputs() {
    var a = document.activeElement;
    if (a && a.tagName === 'INPUT') a.blur();
  }

  function plShow(view) {
    PL.view = view;
    PL.index = 0;
    PL.confirm = '';
    if (view === 'm3u' || view === 'xtream') PL.form = {};
    renderPlaylists();
  }

  function plActivate() {
    var it = PL.items[PL.index];
    if (!it) return;
    switch (it.type) {
      case 'pl':
        App.guard('playlists', function () {
          var pl = it.pl;
          go('home');
          loadPlaylist(pl).catch(function () { /* shown on home */ });
        });
        return;
      case 'nav':
        App.guard('playlists', function () { plShow(it.to); });
        return;
      case 'close': closePlaylists(); return;
      case 'back': plShow('list'); return;
      case 'preset': addAndLoad(copyPreset(it.preset)); return;
      case 'input': var inp = plInput(PL.index); if (inp) inp.focus(); return;
      case 'save': saveForm(); return;
    }
  }

  function copyPreset(p) { var o = {}; for (var k in p) if (p.hasOwnProperty(k)) o[k] = p[k]; return o; }

  function saveForm() {
    if (PL.busy) return;
    renderPlaylists();   // pulls typed values into PL.form
    var f = PL.form, pl;
    if (PL.view === 'xtream') {
      if (!f.server || !f.user || !f.pass) { toast('Fill in server, username and password'); return; }
      pl = { type: 'xtream', name: (f.name || '').trim(), server: Xtream.cleanServer(f.server), user: f.user.trim(), pass: f.pass };
    } else {
      var url = (f.url || '').trim();
      if (!/^https?:\/\//i.test(url)) { toast('Enter a link starting with http:// or https://'); return; }
      pl = { type: 'm3u', name: (f.name || '').trim(), url: url };
    }
    addAndLoad(pl);
  }

  // Checks a new playlist loads before saving it.
  function addAndLoad(pl) {
    PL.busy = true;
    renderPlaylists();
    toast('Checking ' + (pl.name || 'playlist') + '…');
    Playlists.load(pl).then(function () {
      PL.busy = false;
      var saved = Playlists.add(pl);
      go('home');
      return loadPlaylist(saved);
    }).catch(function (err) {
      PL.busy = false;
      renderPlaylists();
      toast('Could not load it: ' + (err.message || err));
    });
  }

  function deleteFocused() {
    var it = PL.items[PL.index];
    if (!it || it.type !== 'pl') return;
    if (PL.confirm !== it.pl.id) { PL.confirm = it.pl.id; renderPlaylists(); return; }
    App.guard('playlists', function () {
      var wasActive = Playlists.active() && Playlists.active().id === it.pl.id;
      Playlists.remove(it.pl.id);
      PL.confirm = '';
      toast('Deleted ' + it.pl.name);
      if (wasActive) {
        S.data = null; S.channels = []; S.cats = []; S.allCats = []; S.view = [];
        var next = Playlists.active();
        if (next) loadPlaylist(next).catch(function () { /* shown on home */ });
        else { S.loadError = 'No playlist. Add one in Playlists.'; }
      }
      renderPlaylists();
    });
  }

  function playlistsKey(e, k) {
    var input = plInput(PL.index);
    if (input && document.activeElement === input) {
      if (k === KEY.ENTER || k === KEY.IME_DONE || k === KEY.DOWN) {
        input.blur(); PL.index = clamp(PL.index + 1, 0, PL.items.length - 1); renderPlaylists(); e.preventDefault();
      } else if (k === KEY.UP) {
        input.blur(); PL.index = clamp(PL.index - 1, 0, PL.items.length - 1); renderPlaylists(); e.preventDefault();
      } else if (k === KEY.IME_CANCEL || k === KEY.BACK || k === 27) {
        input.blur(); renderPlaylists(); e.preventDefault();
      }
      return; // let the keyboard type
    }
    e.preventDefault();
    if (k !== KEY.RED) PL.confirm = '';
    if (k === KEY.UP) { PL.index = clamp(PL.index - 1, 0, PL.items.length - 1); renderPlaylists(); }
    else if (k === KEY.DOWN) { PL.index = clamp(PL.index + 1, 0, PL.items.length - 1); renderPlaylists(); }
    else if (k === KEY.ENTER) plActivate();
    else if (k === KEY.RED && PL.view === 'list') deleteFocused();
    else if (k === KEY.BACK || k === KEY.BLUE) { if (PL.view === 'list') closePlaylists(); else plShow('list'); }
    else renderPlaylists();
  }

  /* ---------- search ---------- */

  function searchInput() { return $('search-input'); }

  function onSearchTyped() {
    S.query = searchInput().value;
    buildView(false);
    S.listIndex = 0;
    renderList();
    renderInfo();
    renderLive();
  }

  function searchKey(e, k) {
    var input = searchInput();
    if (document.activeElement === input) {
      if (k === KEY.ENTER || k === KEY.IME_DONE || k === KEY.DOWN) {
        input.blur(); S.zone = 'list'; e.preventDefault(); render();
      } else if (k === KEY.IME_CANCEL || k === KEY.BACK || k === 27) {
        input.blur(); e.preventDefault();
      }
      return; // let the keyboard type
    }
    e.preventDefault();
    if (k === KEY.ENTER) { input.focus(); return; }
    if (k === KEY.DOWN || k === KEY.BACK) { S.zone = 'list'; render(); return; }
    if (k === KEY.LEFT) { S.zone = 'cats'; render(); }
  }

  /* ---------- keys ---------- */

  // Desktop keyboard stand-ins so the UI can be tested in a browser.
  function normalize(e) {
    var k = e.keyCode;
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return k;
    if (k === 27 || k === 8) return KEY.BACK;        // Esc, Backspace
    if (k === 33) return KEY.CH_UP;                 // PageUp
    if (k === 34) return KEY.CH_DOWN;               // PageDown
    if (k === 82) return KEY.RED;                   // r
    if (k === 71) return KEY.GREEN;                 // g
    if (k === 89) return KEY.YELLOW;                // y
    if (k === 66) return KEY.BLUE;                  // b
    if (k === 73) return KEY.INFO;                  // i
    if (k === 80 || k === 32) return KEY.PLAY;      // p, Space
    if (k === 188) return KEY.REWIND;               // ,
    if (k === 190) return KEY.FAST_FORWARD;         // .
    if (k === 83) return KEY.STOP;                  // s
    if (k >= 96 && k <= 105) return k - 48;         // numpad digits
    return k;
  }

  function exitApp() {
    try { tizen.application.getCurrentApplication().exit(); } catch (e) { toast('Exit only works on the TV'); }
  }

  // BACK in the channel list: clear the search first, then go back to the categories.
  function liveBack() {
    if (S.query) { S.query = ''; searchInput().value = ''; buildView(true); render(); return; }
    S.zone = 'cats';
    render();
  }

  // Drawer modes: '' (browse), 'reorder' or 'hide'.
  function setCatMode(mode) {
    var c = S.cats[S.catIndex];
    S.catMode = mode;
    S.catHeld = false;
    showCats(c);
    if (!mode) { buildView(false); S.listIndex = 0; }
    render();
  }

  // Reorder mode: arrows move the focus; OK picks a category up and the arrows then carry it (saved at
  // every step); OK or BACK puts it down. Green, or BACK with nothing held, ends the mode.
  // Hidden categories are not listed; a moved category lands next to the shown one it passes.
  function catReorderKey(k) {
    var c = S.cats[S.catIndex], to = S.catIndex, p = Library.catPrefs('live');
    switch (k) {
      case KEY.UP: to--; break;
      case KEY.DOWN: to++; break;
      case KEY.CH_UP: to -= CAT_ROWS; break;
      case KEY.CH_DOWN: to += CAT_ROWS; break;
      case KEY.ENTER:
        if (c.id === 'all') { toast('All channels stays at the top'); return; }
        S.catHeld = !S.catHeld;
        renderCats();
        return;
      case KEY.BACK: if (S.catHeld) { S.catHeld = false; renderCats(); } else setCatMode(''); return;
      case KEY.GREEN: setCatMode(''); return;
      default: return;
    }
    to = clamp(to, S.catHeld ? 1 : 0, S.cats.length - 1);
    if (to === S.catIndex) return;
    if (S.catHeld) {
      var past = S.cats[to];
      S.allCats.splice(S.allCats.indexOf(c), 1);
      S.allCats.splice(S.allCats.indexOf(past) + (to > S.catIndex ? 1 : 0), 0, c);
      p.order = S.allCats.slice(1).map(catKey);
      Library.saveCatPrefs('live');
      showCats(c);
    } else {
      S.catIndex = to;
    }
    renderCats();
  }

  // Hide mode: every category is listed with an eye; OK hides or shows the focused one. Yellow or BACK ends.
  function catHideKey(k) {
    var c = S.cats[S.catIndex], p = Library.catPrefs('live');
    switch (k) {
      case KEY.UP: S.catIndex--; break;
      case KEY.DOWN: S.catIndex++; break;
      case KEY.CH_UP: S.catIndex -= CAT_ROWS; break;
      case KEY.CH_DOWN: S.catIndex += CAT_ROWS; break;
      case KEY.ENTER:
        if (c.id === 'all') { toast('All channels cannot be hidden'); return; }
        p.hidden = p.hidden || {};
        if (p.hidden[catKey(c)]) delete p.hidden[catKey(c)]; else p.hidden[catKey(c)] = true;
        Library.saveCatPrefs('live');
        break;
      case KEY.BACK: case KEY.YELLOW: setCatMode(''); return;
      default: return;
    }
    S.catIndex = clamp(S.catIndex, 0, S.cats.length - 1);
    renderCats();
  }

  function catsKey(k) {
    if (S.catMode === 'reorder') { catReorderKey(k); return; }
    if (S.catMode === 'hide') { catHideKey(k); return; }
    switch (k) {
      case KEY.UP: case KEY.DOWN: case KEY.CH_UP: case KEY.CH_DOWN:
        var step = k === KEY.UP ? -1 : k === KEY.DOWN ? 1 : k === KEY.CH_UP ? -CAT_ROWS : CAT_ROWS;
        S.catIndex = clamp(S.catIndex + step, 0, S.cats.length - 1);
        S.moving = false;
        S.held = false;
        buildView(false);
        S.listIndex = 0;      // a new category starts at its first channel
        break;
      case KEY.ENTER: case KEY.RIGHT:
        S.zone = 'list';
        S.listIndex = 0;      // also when this category was already open
        break;
      case KEY.BACK: go('home'); return;
      case KEY.GREEN: setCatMode('reorder'); return;
      case KEY.YELLOW: setCatMode('hide'); return;
      case KEY.BLUE: go('playlists'); return;
      default: return;
    }
    render();
  }

  function listKey(k) {
    var ch = S.view[S.listIndex], last = Math.max(0, S.view.length - 1);
    if (S.moving) { reorderKey(k); return; }
    if (S.favMode) {
      switch (k) {
        case KEY.LEFT: S.heart = clamp(S.heart - 1, 0, FAV.length - 1); renderList(); return;
        case KEY.RIGHT: S.heart = clamp(S.heart + 1, 0, FAV.length - 1); renderList(); return;
        case KEY.ENTER: toggleFav(ch, FAV[S.heart].list); return;
        case KEY.RED: case KEY.BACK: setFavMode(false); return;
      }
    }
    switch (k) {
      case KEY.UP:
        if (S.listIndex === 0) S.zone = 'search'; else S.listIndex--;
        break;
      case KEY.DOWN: S.listIndex = clamp(S.listIndex + 1, 0, last); break;
      case KEY.CH_UP: S.listIndex = clamp(S.listIndex - LIST_ROWS, 0, last); break;
      case KEY.CH_DOWN: S.listIndex = clamp(S.listIndex + LIST_ROWS, 0, last); break;
      case KEY.LEFT: S.zone = 'cats'; break;
      case KEY.ENTER:
        if (!ch) return;
        if (sameCh(ch, S.playing) && S.state !== 'error') { goFull(); return; }
        play(ch);
        return;
      case KEY.PLAY: case KEY.PLAY_PAUSE:
        if (!ch) return;
        if (!sameCh(ch, S.playing)) play(ch);
        goFull();
        return;
      case KEY.RED: setFavMode(true); return;
      case KEY.GREEN: if (favCat()) setReorder(true); else toggleSort(); return;
      case KEY.YELLOW: S.zone = 'search'; render(); searchInput().focus(); return;
      case KEY.BLUE: go('playlists'); return;
      case KEY.STOP: Player.stop(); S.playing = null; document.body.classList.remove('has-video'); break;
      case KEY.BACK: liveBack(); return;
      default: return;
    }
    renderList();
    renderInfo();
    renderLive();
    guideClass();
    if (S.zone === 'cats') renderCats();
  }

  function fullKey(k) {
    switch (k) {
      case KEY.UP: case KEY.CH_UP: zap(1); break;
      case KEY.DOWN: case KEY.CH_DOWN: zap(-1); break;
      case KEY.ENTER: goGuide(); break;     // back to the channel list it plays from
      case KEY.INFO:
        if ($('osd').classList.contains('show')) $('osd').classList.remove('show'); else showOsd();
        break;
      case KEY.LEFT: case KEY.RIGHT: showOsd(); break;
      case KEY.GREEN: toggleAspect(); break;
      case KEY.RED: goGuide(); setFavMode(true); break;
      case KEY.BLUE: goGuide(); go('playlists'); break;
      case KEY.STOP: Player.stop(); S.playing = null; document.body.classList.remove('has-video'); goGuide(); break;
      case KEY.BACK: goGuide(); break;
      default: break;
    }
  }

  function liveKey(e, k) {
    if (S.mode === 'guide' && S.zone === 'search') { searchKey(e, k); return; }
    if (k >= 48 && k <= 57) { e.preventDefault(); digit(k - 48); return; }
    if (S.loading && k !== KEY.BACK) return;
    e.preventDefault();
    if (S.mode === 'full') fullKey(k);
    else if (S.zone === 'cats') catsKey(k);
    else listKey(k);
  }

  document.addEventListener('keydown', function (e) {
    var k = normalize(e);
    if (S.screen === 'home') homeKey(e, k);
    else if (S.screen === 'live') liveKey(e, k);
    else if (S.screen === 'playlists') playlistsKey(e, k);
    else if (screens[S.screen]) screens[S.screen].key(e, k);
  });

  searchInput().addEventListener('input', onSearchTyped);
  homeSearchInput().addEventListener('input', onHomeTyped);

  function registerKeys() {
    try {
      var want = ['ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'ChannelUp', 'ChannelDown',
        'MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop', 'MediaRewind', 'MediaFastForward', 'Info',
        '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
      var have = tizen.tvinputdevice.getSupportedKeys().map(function (key) { return key.name; });
      want.forEach(function (name) { if (have.indexOf(name) !== -1) tizen.tvinputdevice.registerKey(name); });
    } catch (e) { /* not on a TV */ }
  }

  /* ---------- start ---------- */

  document.addEventListener('visibilitychange', function () {
    var scr = screens[S.screen];
    if (scr) {
      if (scr.onVisibility) scr.onVisibility(document.hidden);
      else if (document.hidden) Player.stop();
      return;
    }
    if (document.hidden) { Player.stop(); }
    else if (S.playing) { Player.play(S.playing.url, S.playing.ua); }
  });

  function tick() {
    var now = new Date();
    $('clock-time').textContent = hhmm(now);
    $('clock-date').textContent = dateStr(now);
    $('h-time').textContent = hhmm(now);
    $('h-date').textContent = dateStr(now);
    // Without a stream only the guide's progress moves: once a minute is enough.
    if (S.screen === 'live' && (S.playing || !now.getSeconds())) renderLive();
    var scr = screens[S.screen];
    if (scr && scr.tick) scr.tick();
  }

  // Icons or a guide arrived.
  Epg.onChange(function () {
    $('o-logo').removeAttribute('data-url');
    if (S.screen === 'live') { renderList(); renderInfo(); renderLive(); }
    else if (S.screen === 'home' && H.rows.length) renderHomeRows();
  });

  function start() {
    if (!Player.native) document.documentElement.classList.add('web');
    registerKeys();
    tick();
    setInterval(tick, 1000);
    document.body.setAttribute('data-screen', 'home');
    renderHome();
    loadPlaylist(Playlists.active()).catch(function () { /* shown on home */ });
  }

  /* ---------- shared API for the other screens ---------- */

  window.App = {
    KEY: KEY,
    $: $, esc: esc, clamp: clamp, pad: pad, dur: dur, hhmm: hhmm, dateStr: dateStr, dayStr: dayStr, count: count,
    tint: tint, initials: initials, logoHtml: logoHtml, windowStart: windowStart, toast: toast,
    image: imageDone,                           // for the <img> tags of logoHtml
    register: register,
    go: go,                                     // go(screen, arg)
    current: function () { return S.screen; },
    data: function () { return S.data; },       // loaded playlist data, or null
    loading: function () { return S.loading; },
    playlist: function () { return Playlists.active(); },
    reload: function () { return loadPlaylist(Playlists.active()); },
    onLoad: function (fn) { loadListeners.push(fn); },
    // Security hook: run fn if the action is allowed. js/settings.js replaces this to ask for a PIN.
    // Actions: 'playlists' (add, switch, delete), 'clear' (history and favourites).
    guard: function (action, fn) { fn(); },
    // Live favourites/history changed elsewhere (e.g. cleared in Settings): refresh the live counts.
    refreshLive: function () { if (S.cats.length) { refreshCounts(); buildView(true); } },
    armExit: armExit
  };

  // Debug hook for tools/tvdebug.py and tools/webcheck.py.
  window.__tiptv = { S: S, PL: PL, Player: Player, play: play, zap: zap, goFull: goFull, goGuide: goGuide, render: render,
    loadPlaylist: loadPlaylist, go: go, Playlists: Playlists, Library: Library, screens: screens, Epg: Epg };

  // Start after every script (vod.js, settings.js) has registered its screens.
  document.addEventListener('DOMContentLoaded', start);
})();
