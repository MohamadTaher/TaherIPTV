/* Video playback, always full screen under the page.
   Samsung AVPlay on the TV, HTML5 <video> in a desktop browser.
   State callback receives: 'loading' | 'buffering' | 'playing' | 'ended' | 'error' | 'idle'.

   Changing live channel: the old channel keeps playing from its buffer while the new one connects on a
   second player; once that one is ready the old one stops on its last frame and the new one plays. Only the
   chosen channel is ever opened. If the overlapped start fails (a server that refuses a second connection),
   everything is closed and the channel is opened again on its own. The first channel, movies and episodes
   always start that plain way: close, open, prepare, play.
   Measured on the 75" TV (Tizen 6, one-connection account, 2026-12-21): about 0.5 s without a moving picture,
   against 2-3 s when the old channel was closed first. Most of it is stop() (250 ms) and play() (170 ms) handing
   the video decoder over; the order of the calls, pause() and suspend() make no difference. On a channel with
   10 s between keyframes play() blocks longer, up to 2 s; swapping 0.7 s later did not help.

   info().start holds where the time of the last start went, in ms from the key press. 'held' is when the old
   channel stopped (0 for a plain start), so frame - held is the time without a moving picture.

   Movies and episodes (js/vod.js) add play(url, ua, startMs) to resume, plus seek, pause, resume and paused. */
var Player = (function () {
  'use strict';

  var native = typeof webapis !== 'undefined';
  var vid = document.getElementById('html-player');

  var PREPARE_MS = 15000;     // give up on a start after this
  var OVERLAP_MS = 8000;      // give up on an overlapped start after this and try a plain one...
  var RETRY_MS = 5000;        // ...which gets what is left of PREPARE_MS, but at least this
  var RELEASE_MS = 600;       // the old channel's last frame is let go this long after the new one plays
  var START_BUFFER_S = 1;     // seconds buffered before the first frame. Without it the TV shows a frozen
                              // first frame for about 2 s more (75" TV, 2026-12-21)
  var SEEK_WAIT_MS = 4000;    // start playing even if the resume seek never answers
  var ZAP_GAP_MS = 400;       // a play this soon after the previous one counts as a fast zap...
  var ZAP_WAIT_MS = 350;      // ...and waits this long, so channels passed over are never opened. A gap much
                              // longer than the wait only delays slower presses: they are opened either way
  var STALL_MS = 400;         // shorter stalls are not reported: AVPlay signals one of 10-40 ms at every start
  var FRAME_POLL_MS = 50;     // how often the clock is read to time the first frame
  var FRAME_POLLS = 100;      // ...and for how long (5 s)
  var RECT = [0, 0, 1920, 1080];
  var ASPECTS = { fit: 'PLAYER_DISPLAY_MODE_LETTER_BOX', fill: 'PLAYER_DISPLAY_MODE_FULL_SCREEN' };
  var MODES = { auto: 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO', fit: ASPECTS.fit, fill: ASPECTS.fill };
  // Movies and episodes bring their own mode (play(..., { aspect: 'auto' | 'fill' }), setPlayAspect); the Fit/Fill
  // toggle is for live channels.

  var aspect = 'fit';
  var own = '';           // the current play's own display mode ('auto' | 'fit' | 'fill'); '' = the Fit/Fill setting
  var token = 0;          // bumps on every play/stop so late callbacks from old streams are ignored
  var pending = 0;        // timer of a play that has not started yet
  var lastPlay = 0;
  var startAt = 0;        // resume position (ms) of the current play(); 0 = from the start
  var onState = function () {};

  var pair = null;        // the AVPlay players: two, or one on a TV without avplaystore. The first touch costs
                          // ~400 ms, so they are taken on the first play
  var cur = null;         // the newest stream: { p, tok, url, ua, live, over (started next to
                          // the old channel), ready, started, shown (first frame seen), stalled, bitrate, switched }
  var prev = null;        // the channel still on screen while cur connects
  var leaving = null;     // the player holding the old channel's last frame, about to be closed
  var leaveTimer = 0;
  var hangTimer = 0;
  var waited = 0;         // ms from play() to the start of its work, for info().start
  var lastStart = null;   // { wait, closed, opened, prepared, held, play, frame }: ms from play() to each step

  /* ---------- AVPlay ---------- */

  function emit(c, state, detail) {
    if (c === cur && c.tok === token) onState(state, detail || '');
  }

  // stop() and close() block for 80-800 ms on the TV. getState() is not always trustworthy,
  // so close() is always attempted.
  function closePlayer(p) {
    if (!p) return;
    var s = 'NONE';
    try { s = p.getState(); } catch (err) { /* treat as open */ }
    if (s !== 'NONE' && s !== 'IDLE') { try { p.stop(); } catch (err) { /* not playing */ } }
    try { p.close(); } catch (err) { /* already closed */ }
  }

  function takePlayers() {
    if (pair) return;
    var a = null, b = null;
    try { a = webapis.avplaystore.getPlayer(); b = webapis.avplaystore.getPlayer(); } catch (err) { /* no store, or only one left */ }
    pair = a ? (b && b !== a ? [a, b] : [a]) : [webapis.avplay];
  }

  // Closes the player that held the old channel's last frame.
  function release() {
    clearTimeout(leaveTimer);
    if (!leaving) return;
    var p = leaving;
    leaving = null;
    try { p.setVideoStillMode('false'); } catch (err) { /* not supported */ }
    closePlayer(p);
  }

  // Closes the newest stream and leaves the channel on screen alone.
  function closeCurrent() {
    clearTimeout(hangTimer);
    var c = cur;
    cur = null;
    if (c) closePlayer(c.p);
  }

  function closeAll() {
    var old = prev;
    prev = null;
    closeCurrent();
    if (old) closePlayer(old.p);
    release();
  }

  // The stream failed. A start next to the old channel gets one plain try; anything else frees the
  // connection, then says so.
  function fail(c, msg) {
    if (c !== cur) return;
    if (c.tok !== token) { closeCurrent(); return; }   // another play is on its way
    var again = c.over && !c.started;
    closeAll();
    if (again) open(c.tok, c.url, c.ua, c.t0);
    else onState('error', msg);
  }

  // prepareAsync never answered. Such a player can stay broken: its state reads wrong and every later
  // prepare hangs (seen on the TV 2026-11-07). So another player takes its place. It is taken before
  // the close, because after a close the store hands the same player out again.
  function hung(c) {
    if (c !== cur) return;
    try {
      var fresh = webapis.avplaystore.getPlayer();
      if (fresh && pair.indexOf(fresh) === -1) pair[pair.indexOf(c.p)] = fresh;
    } catch (err) { /* no store, or none left: keep this one */ }
    fail(c, 'Timed out connecting to the stream');
  }

  // Playback stopped for lack of video, or came back. On the old channel kept on screen it means there is
  // now something to wait for, so the page is told again that the new one is loading.
  function stall(c, on) {
    clearTimeout(c.stallTimer);
    if (!on && !c.stalled) return;
    function tell() {
      c.stalled = on;
      if (c === prev) onState('loading', '');
      else emit(c, on ? 'buffering' : 'playing');
    }
    if (on) c.stallTimer = setTimeout(tell, STALL_MS); else tell();
  }

  // The old channel ended or failed while the new one connects.
  function lost(c) {
    clearTimeout(c.stallTimer);
    c.stalled = true;
    if (c === prev) onState('loading', '');
  }

  function listener(c) {
    return {
      // Buffering before the first frame is part of 'loading'; only stalls after it are shown.
      onbufferingstart: function () { if (c.started) stall(c, true); },
      onbufferingprogress: function () {},
      onbufferingcomplete: function () { if (c.started) stall(c, false); },
      onstreamcompleted: function () { lost(c); emit(c, 'ended'); },
      oncurrentplaytime: function () {},
      // Adaptive streams switch quality as bandwidth changes; remember the bitrate for info().
      onevent: function (type, data) {
        if (type !== 'PLAYER_MSG_BITRATE_CHANGE') return;
        var m = /(\d+)/.exec(data || ''), br = m ? parseInt(m[1], 10) : 0;
        if (c.bitrate && br !== c.bitrate) c.switched = true;
        c.bitrate = br;
      },
      onerror: function (err) { lost(c); fail(c, String(err)); }
    };
  }

  // Reports 'playing' at the first frame: the moment the player's clock moves. Not before, so the page does not
  // redraw itself in the middle of the swap.
  function watchFrame(c, T) {
    var first = -1, polls = 0;
    (function poll() {
      if (c !== cur) return;
      var now = -1;
      try { now = c.p.getCurrentTime(); } catch (err) { /* no clock */ }
      if (now >= 0 && first >= 0 && now !== first) T.frame = Date.now() - c.t0;
      if (T.frame || now < 0 || ++polls > FRAME_POLLS) { c.shown = true; if (!c.stalled) emit(c, 'playing'); return; }
      if (first < 0) first = now;
      setTimeout(poll, FRAME_POLL_MS);
    })();
  }

  // Stops the channel on screen but keeps its last frame there until the new picture is up.
  function holdLastFrame() {
    leaving = prev.p;
    prev = null;
    try { leaving.setVideoStillMode('true'); } catch (err) { /* not supported: black for a moment */ }
    try { leaving.stop(); } catch (err) { /* already stopped */ }
  }

  function begin(c, T) {
    var done = false, at = c.tok === token ? startAt : 0;
    function start() {
      if (done || c !== cur) return;
      done = true;
      applyDisplay(c.p);   // again once the stream is known: set before prepare, it does not always hold
      if (prev) { T.held = Date.now() - c.t0; holdLastFrame(); }
      try {
        c.p.play();
        c.started = true;
        if (leaving) leaveTimer = setTimeout(release, RELEASE_MS);
        T.play = Date.now() - c.t0;
        watchFrame(c, T);
      } catch (err) { fail(c, err.message || String(err)); }
    }
    if (at > 0) {   // resume: seek while ready, then play
      try { c.p.seekTo(at, start, start); setTimeout(start, SEEK_WAIT_MS); return; } catch (err) { /* start from the beginning */ }
    }
    start();
  }

  function applyDisplay(p) {
    try {
      p.setDisplayRect(RECT[0], RECT[1], RECT[2], RECT[3]);
      p.setDisplayMethod(MODES[mode()]);
    } catch (err) { /* not open */ }
  }

  function isLivePlay() { return !startAt && !own; }

  // The stream that stays on screen if a live channel starts now: the one already kept there, else the newest.
  function keepable() {
    var s = prev || cur;
    return s && s.started && s.live && isLivePlay() && pair.length > 1 ? s : null;
  }

  // True while the old channel still has a picture on screen: from the key press until the new one shows.
  function holding() {
    if (cur && cur.tok === token && cur.over && cur.started && !cur.shown) return true;
    if (!native || !pair || (!prev && cur && cur.tok === token)) return false;
    var s = keepable();
    return !!s && !s.stalled;
  }

  function playAv(my, url, ua, t0) {
    takePlayers();
    release();
    var keep = keepable();
    if (!keep) closeAll();
    else if (keep === prev) closeCurrent();   // the channel that was still connecting was passed over
    else { prev = cur; cur = null; }
    open(my, url, ua, t0);
  }

  // Opens a stream on the player that is not on screen.
  function open(my, url, ua, t0) {
    var T = { wait: 0, closed: Date.now() - t0, opened: 0, prepared: 0, held: 0, play: 0, frame: 0 };
    var p = prev && prev.p === pair[0] ? pair[1] : pair[0];
    var c = { p: p, tok: my, url: url, ua: ua, t0: t0, live: isLivePlay(), over: !!prev,
      ready: false, started: false, shown: false, stalled: false, stallTimer: 0, bitrate: 0, switched: false };
    T.wait = waited;
    lastStart = T;
    cur = c;
    try {
      p.open(url);
      if (ua) { try { p.setStreamingProperty('USER_AGENT', ua); } catch (err) { /* optional */ } }
      // UHD mode, set between open and prepare. Single-quality 4K streams play at 3840x2160 without it
      // (tested on the TV 2026-11-07); Samsung's docs require it for adaptive streams to pick UHD variants.
      try { p.setStreamingProperty('SET_MODE_4K', 'TRUE'); } catch (err) { /* not a UHD model */ }
      // Lets it get ready without taking the video decoder from the channel on screen.
      if (prev) { try { p.setStreamingProperty('PREBUFFER_MODE', '0'); } catch (err) { /* prepare fails, then a plain start */ } }
      try { p.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', START_BUFFER_S); } catch (err) { /* optional */ }
      p.setListener(listener(c));
      applyDisplay(p);
      T.opened = Date.now() - t0;
      hangTimer = setTimeout(function () { if (!c.ready) hung(c); },
        prev ? OVERLAP_MS : Math.max(RETRY_MS, PREPARE_MS - (T.opened - T.wait)));
      p.prepareAsync(function () {
        if (c !== cur || c.tok !== token) return;
        c.ready = true;
        clearTimeout(hangTimer);
        T.prepared = Date.now() - t0;
        begin(c, T);
      }, function (err) { fail(c, String(err)); });
    } catch (err) {
      fail(c, err.message || 'Player not available');
    }
  }

  /* ---------- browser ---------- */

  function playHtml(url, startMs) {
    var my = token;
    vid.onloadedmetadata = startMs > 0 ? function () { if (my === token) vid.currentTime = startMs / 1000; } : null;
    vid.onwaiting = function () { if (my === token) onState('buffering', ''); };
    vid.onplaying = function () { if (my === token) onState('playing', ''); };
    vid.onended = function () { if (my === token) onState('ended', ''); };
    vid.onerror = function () {
      if (my !== token) return;
      var hls = /\.m3u8(\?|$)/i.test(url) && !vid.canPlayType('application/vnd.apple.mpegurl');
      onState('error', hls ? 'This browser cannot play HLS. It plays on the TV.' : 'Stream failed to load');
    };
    vid.src = url;
    var p = vid.play();
    if (p && p.catch) p.catch(function () { /* reported through onerror */ });
  }

  /* ---------- play and stop ---------- */

  // Reports 'loading' at once, then swaps streams. A plain start blocks the page while it closes the old
  // stream, so the page gets to paint first. With the old channel kept on screen nothing blocks, so the new one
  // is opened right away: waiting for the page to redraw cost 100-160 ms (75" TV, 2026-12-21).
  // opts.aspect 'auto' | 'fit' | 'fill': this play's own display mode (movies, episodes) instead of the Fit/Fill setting.
  function play(url, ua, startMs, opts) {
    token++;
    startAt = startMs > 0 ? startMs : 0;
    own = opts && MODES[opts.aspect] ? opts.aspect : '';
    vid.classList.toggle('fill', mode() === 'fill');
    var my = token, now = Date.now();
    clearTimeout(pending);
    onState('loading', '');
    function go() {
      if (my !== token) return;
      waited = Date.now() - now;
      if (native) playAv(my, url, ua, now);
      else { vid.pause(); playHtml(url, startAt); }
    }
    // Fast zaps wait a moment so channels passed over are never opened.
    if (now - lastPlay < ZAP_GAP_MS) pending = setTimeout(go, ZAP_WAIT_MS);
    else if (holding()) go();
    else requestAnimationFrame(function () { pending = setTimeout(go, 0); });
    lastPlay = now;
  }

  function stop() {
    token++;
    startAt = 0;
    clearTimeout(pending);
    if (native) closeAll();
    else { vid.pause(); vid.removeAttribute('src'); vid.load(); }
    onState('idle', '');
  }

  /* ---------- movies and episodes: seek and pause ---------- */

  // Jumps to an absolute position (ms), kept inside the video. Before the first frame it sets the start instead.
  function seek(ms) {
    ms = Math.max(0, Math.round(ms));
    if (!native) {
      if (isFinite(vid.duration)) ms = Math.min(ms, Math.max(0, vid.duration * 1000 - 500));
      try { vid.currentTime = ms / 1000; } catch (e) { /* not loaded yet */ }
      return;
    }
    if (!cur) return;
    if (!cur.started) { startAt = ms; return; }
    try { var d = cur.p.getDuration(); if (d > 0) ms = Math.min(ms, Math.max(0, d - 500)); } catch (e) { /* unknown length */ }
    try { cur.p.seekTo(ms, function () {}, function () {}); } catch (e) { /* not seekable */ }
  }

  function pause() {
    if (!native) { vid.pause(); return; }
    if (cur && cur.started) { try { cur.p.pause(); } catch (e) { /* not playing */ } }
  }

  function resume() {
    if (!native) { var p = vid.play(); if (p && p.catch) p.catch(function () { /* reported through onerror */ }); return; }
    if (cur && cur.started) { try { cur.p.play(); } catch (e) { /* not paused */ } }
  }

  function paused() {
    if (!native) return vid.paused;
    try { return !!cur && cur.p.getState() === 'PAUSED'; } catch (e) { return false; }
  }

  function mode() { return own || aspect; }

  // Changes the current play's own display mode ('auto' | 'fit' | 'fill'). Returns the mode in use.
  function setPlayAspect(m) {
    own = MODES[m] ? m : '';
    vid.classList.toggle('fill', mode() === 'fill');
    if (cur) applyDisplay((prev || cur).p);
    return mode();
  }

  function setAspect(m) {
    aspect = ASPECTS[m] ? m : 'fit';
    vid.classList.toggle('fill', mode() === 'fill');
    if (cur) applyDisplay((prev || cur).p);
    return aspect;
  }

  /* ---------- info ---------- */

  // Position, duration (ms; 0 for live), video size and the timing of the last start.
  // Also used by tools/tvdebug.py.
  function info() {
    var out = { native: native, time: 0, duration: 0, width: 0, height: 0, aspect: mode() };
    if (!native) {
      out.time = Math.round(vid.currentTime * 1000);
      out.duration = isFinite(vid.duration) ? Math.round(vid.duration * 1000) : 0;
      out.width = vid.videoWidth;
      out.height = vid.videoHeight;
      return out;
    }
    out.start = lastStart;
    if (!cur) { out.state = 'NONE'; return out; }
    try { out.state = cur.p.getState(); } catch (e) { out.state = 'ERR ' + e.message; }
    try { out.time = cur.p.getCurrentTime(); } catch (e) { /* not playing */ }
    try { out.duration = cur.p.getDuration(); } catch (e) { /* live or not ready */ }
    try { out.tracks = cur.p.getCurrentStreamInfo(); } catch (e) { /* not ready */ }
    var size = videoSize(cur, out.tracks);
    if (size) { out.width = size.w; out.height = size.h; }
    out.bitrate = cur.bitrate;
    return out;
  }

  function trackSize(t) {
    try {
      var x = JSON.parse(t.extra_info);
      return { w: parseInt(x.Width, 10) || 0, h: parseInt(x.Height, 10) || 0, br: parseInt(x.Bit_rate, 10) || 0 };
    } catch (err) { return null; }
  }

  // AVPlay keeps reporting the size an adaptive stream started with, even after it switches quality:
  // getCurrentStreamInfo updates Bit_rate but not Width/Height, and getTotalTrackInfo lists only the
  // first variant (seen on the TV 2026-11-07). So once the bitrate has changed, the size comes from
  // the manifest: the variant whose bitrate is closest. Single-quality streams never fetch anything.
  function videoSize(c, current) {
    var now = null;
    (current || []).forEach(function (t) { if (t.type === 'VIDEO') now = trackSize(t); });
    if (!c.switched || !now) return now;
    var list = variants[c.url];
    if (!list) { fetchVariants(c.url); return now; }
    var best = null;
    list.forEach(function (s) { if (!best || Math.abs(s.br - c.bitrate) < Math.abs(best.br - c.bitrate)) best = s; });
    return best || now;
  }

  var variants = {};      // stream url -> [{ w, h, br }] from its manifest; [] while loading or if it has none
  var variantCount = 0;

  function fetchVariants(url) {
    if (++variantCount > 50) { variants = {}; variantCount = 1; }
    variants[url] = [];
    var x = new XMLHttpRequest();
    x.open('GET', url);
    x.timeout = 5000;
    x.onload = function () { if (x.status === 200) variants[url] = parseVariants(x.responseText || ''); };
    x.send();
  }

  // HLS master playlist (#EXT-X-STREAM-INF) or DASH manifest (<Representation>).
  function parseVariants(text) {
    var out = [], m, a, b, w, h;
    var hls = /#EXT-X-STREAM-INF:([^\r\n]*)/g, dash = /<Representation\b([^>]*)>/g;
    while ((m = hls.exec(text))) {
      b = /(?:^|,)BANDWIDTH=(\d+)/.exec(m[1]);
      w = /RESOLUTION=(\d+)x(\d+)/.exec(m[1]);
      if (b && w) out.push({ br: +b[1], w: +w[1], h: +w[2] });
    }
    while ((m = dash.exec(text))) {
      a = m[1];
      b = /bandwidth="(\d+)"/.exec(a); w = /width="(\d+)"/.exec(a); h = /height="(\d+)"/.exec(a);
      if (b && w && h) out.push({ br: +b[1], w: +w[1], h: +h[1] });
    }
    return out;
  }

  return {
    native: native,
    play: play,
    stop: stop,
    seek: seek,
    pause: pause,
    resume: resume,
    paused: paused,
    holding: holding,
    info: info,
    setAspect: setAspect,
    setPlayAspect: setPlayAspect,
    onState: function (fn) { onState = fn; }
  };
})();
