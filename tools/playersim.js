/* Runs app/js/player.js on this PC against a fake TV player and a fake clock.

     node tools/playersim.js [path to player.js]

   Checks the rules the player must keep on the TV: a live channel stays on screen until the next one is
   ready, never more than two streams open, channels passed over in a fast zap never opened (the first
   press starts at once), a plain start when the overlapped one fails, late answers from an old stream
   ignored, movies always started alone, and a failed or stuck start closed so the connection is free. */
'use strict';
var fs = require('fs'), path = require('path'), vm = require('vm');

var file = process.argv[2] || path.join(__dirname, '..', 'app', 'js', 'player.js');
var failures = 0;

function check(ok, what) {
  if (!ok) failures++;
  console.log((ok ? '  ok   ' : '  FAIL ') + what);
}

// A fresh player module, fake TV and fake clock for every scenario.
function world(noStore) {
  var now = 1000000, timers = [], seq = 0, log = [], states = [], players = [], most = 0, steps = 0, shownAt = 0, stopAt = 0;

  function setTimeout_(fn, ms) { timers.push({ id: ++seq, at: now + (ms || 0), fn: fn }); return seq; }
  function clearTimeout_(id) { timers = timers.filter(function (t) { return t.id !== id; }); }
  function run(ms) {
    var end = now + ms;
    for (;;) {
      var next = null;
      timers.forEach(function (t) { if (t.at <= end && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t; });
      if (!next) break;
      clearTimeout_(next.id);
      now = Math.max(now, next.at);
      next.fn();
    }
    now = Math.max(now, end);
  }

  function fakePlayer(name) {
    var p = { name: name, state: 'NONE', url: '', playedAt: 0, listener: null };
    function say(what) { log.push(name + ' ' + what); }
    p.getState = function () { return p.state; };
    p.open = function (url) {
      if (p.state !== 'NONE') throw new Error('INVALID_STATE');
      var others = players.filter(function (x) { return x !== p && x.state !== 'NONE'; });
      most = Math.max(most, others.length + 1);
      say('open ' + url + (others.length ? ' WHILE-OTHER-OPEN' : ''));
      p.state = 'IDLE'; p.url = url; p.playedAt = 0; p.pre = false;
    };
    p.setStreamingProperty = function (k) { if (k === 'PREBUFFER_MODE') p.pre = true; };
    p.setVideoStillMode = function (m) { say('still ' + m); };
    p.setBufferingParam = function () {};
    p.setDisplayRect = function () {};
    p.displays = [];   // 'STATE:mode' for every display mode set
    p.setDisplayMethod = function (m) { if (p.state === 'READY') shownAt = ++steps; p.displays.push(p.state + ':' + m.replace('PLAYER_DISPLAY_MODE_', '')); };
    p.setListener = function (l) { p.listener = l; };
    // 'slow' takes 3 s, 'bad' fails, 'hang' never answers, 'strict' fails while another stream is open,
    // 'overhang' never answers while another stream is open. An answer still arrives after a close:
    // the worst case, which the player must ignore.
    p.prepareAsync = function (ok, err) {
      var url = p.url;
      say('prepare ' + url);
      var alone = !players.some(function (x) { return x !== p && x.state !== 'NONE'; });
      if (!alone && !p.pre) say('NO-PREBUFFER');
      if (/^hang/.test(url) || (/overhang/.test(url) && !alone)) return;
      setTimeout_(function () {
        if (/bad/.test(url) || (/strict/.test(url) && !alone)) { err('PLAYER_ERROR_CONNECTION_FAILED'); return; }
        if (p.url === url && p.state === 'IDLE') p.state = 'READY';
        ok();
      }, /slow/.test(url) ? 3000 : 500);
    };
    p.seekTo = function (ms, ok) { say('seek ' + ms); setTimeout_(ok, 100); };
    p.play = function () {
      if (p.state !== 'READY' && p.state !== 'PAUSED') throw new Error('INVALID_STATE');
      say('play ' + p.url); p.state = 'PLAYING'; p.playedAt = now;
    };
    p.pause = function () { p.state = 'PAUSED'; };
    p.stop = function () { stopAt = ++steps; now += 200; say('stop'); p.state = 'IDLE'; };          // blocks, as on the TV
    p.close = function () { now += 100; say('close'); p.state = 'NONE'; p.url = ''; };
    p.getCurrentTime = function () { return p.state === 'PLAYING' ? Math.max(0, now - p.playedAt - 150) : 0; };
    p.getDuration = function () { return 0; };
    p.getCurrentStreamInfo = function () { return []; };
    players.push(p);
    return p;
  }

  var main = fakePlayer('main');
  var ctx = {
    document: { getElementById: function () { return { classList: { toggle: function () {} } }; } },
    webapis: {
      avplay: main,
      avplaystore: { getPlayer: function () { if (noStore || players.length >= 5) throw new Error('none left'); return fakePlayer('tv' + players.length); } }
    },
    setTimeout: setTimeout_, clearTimeout: clearTimeout_,
    requestAnimationFrame: function (fn) { return setTimeout_(fn, 16); },
    Date: { now: function () { return now; } },
    XMLHttpRequest: function () {}, localStorage: { getItem: function () { return null; }, setItem: function () {} }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(file, 'utf8') + '\nthis.Player = Player;', ctx);
  ctx.Player.onState(function (s, d) { states.push(d ? s + ':' + d : s); });
  return {
    get stopAt() { return stopAt; }, get shownAt() { return shownAt; },
    most: function () { return most; },
    P: ctx.Player, run: run, log: log, states: states, players: players,
    open: function () { return players.filter(function (p) { return p.state !== 'NONE'; }); },
    opened: function (url) { return log.filter(function (l) { return l.indexOf(' open ' + url) !== -1; }).length; },
    plays: function () { return log.filter(function (l) { return / play /.test(l); }); }
  };
}

function neverTwo(w) { return !w.log.some(function (l) { return /WHILE-OTHER-OPEN/.test(l); }); }

console.log('1. a channel starts');
(function () {
  var w = world();
  w.P.play('A');
  w.run(2000);
  var s = w.P.info().start;
  check(w.states.join(',') === 'loading,playing', 'states are loading then playing (got ' + w.states.join(',') + ')');
  check(w.log.join(' | ') === 'tv1 open A | tv1 prepare A | tv1 play A', 'open, prepare, play in that order');
  check(s && s.frame > 0 && s.frame >= s.play && s.play >= s.prepared && s.prepared >= s.opened && s.opened >= s.closed,
    'info().start times every step: ' + JSON.stringify(s));
  check(w.P.info().state === 'PLAYING', 'info() reports PLAYING');
})();

console.log('2. the old channel plays until the next one is ready');
(function () {
  var w = world();
  w.P.play('A'); w.run(3000);
  w.P.play('B'); w.run(300);
  check(w.open().length === 2 && w.players[1].state === 'PLAYING', 'A still plays while B connects');
  check(w.P.holding() === true, 'holding() says so');
  w.run(3000);
  var L = w.log.slice(3);
  check(L.join(' | ') === 'tv2 open B WHILE-OTHER-OPEN | tv2 prepare B | tv1 still true | tv1 stop | tv2 play B | tv1 still false | tv1 close',
    'B gets ready, A stops on its last frame, B plays, A is closed (got ' + L.join(' | ') + ')');
  check(w.open().length === 1 && w.open()[0].url === 'B', 'only B is open at the end');
  check(w.P.holding() === false, 'holding() is over');
  var s = w.P.info().start;
  check(s.held > 0 && s.frame - s.held < 500, 'less than 0.5 s without a moving picture (' + (s.frame - s.held) + ' ms)');
  w.P.play('C'); w.run(3000);
  check(w.plays().pop() === 'tv1 play C' && w.open().length === 1, 'the players take turns: C plays on the first one');
  check(w.states.join(',') === 'loading,playing,loading,playing,loading,playing', 'one loading and one playing per channel (got ' + w.states.join(',') + ')');
})();

console.log('3. a fast zap skips the channels passed over');
(function () {
  var w = world();
  w.P.play('A'); w.run(3000);
  w.P.play('B'); w.run(100); w.P.play('C'); w.run(100); w.P.play('D'); w.run(300);
  check(w.players[1].state === 'PLAYING' && w.players[1].url === 'A', 'A is still on screen');
  w.run(3000);
  check(w.opened('B') === 1, 'B, the first press, starts at once');
  check(w.opened('C') === 0, 'C, passed over, was never opened');
  check(w.opened('D') === 1 && w.plays().join(',') === 'tv1 play A,tv2 play D', 'D was opened once and plays, B never did (got ' + w.plays().join(',') + ')');
  check(w.most() === 2, 'never more than two streams open (got ' + w.most() + ')');
  check(w.open().length === 1, 'only D is open at the end');
  var v = world();
  v.P.play('A'); v.run(3000); v.P.play('B'); v.run(700); v.P.play('C'); v.run(3000);
  check(v.plays().pop() === 'tv1 play C' && v.most() === 2 && v.open().length === 1, 'a press right after a change works too (got ' + v.plays().join(',') + ')');
})();

console.log('4. a late answer from the old stream is ignored');
(function () {
  var w = world();
  w.P.play('slow'); w.run(1000);
  w.P.play('B'); w.run(5000);
  check(w.plays().join(',') === 'tv1 play B', 'only B was played (got ' + w.plays().join(',') + ')');
  check(w.states.join(',') === 'loading,loading,playing', 'one playing state, for B (got ' + w.states.join(',') + ')');
  var v = world();
  v.P.play('slow'); v.run(1000);
  v.P.play('hang'); v.run(20000);
  check(v.states.join(',') === 'loading,loading,error:Timed out connecting to the stream',
    'it does not cancel the timeout of the new stream (got ' + v.states.join(',') + ')');
})();

console.log('5. a failed start reports an error and frees the connection');
(function () {
  var w = world();
  w.P.play('bad'); w.run(2000);
  check(/^loading,error:/.test(w.states.join(',')), 'error reported (got ' + w.states.join(',') + ')');
  check(w.open().length === 0, 'nothing left open');
  w.P.play('B'); w.run(2000);
  check(w.plays().pop() === 'tv1 play B', 'the next channel plays');
  w.P.play('bad'); w.run(5000);
  check(w.opened('bad') === 3, 'next to a playing channel it is tried once more on its own');
  check(w.states.slice(-2).join(',') === 'loading,error:PLAYER_ERROR_CONNECTION_FAILED' && w.open().length === 0, 'then the error, with nothing left open (got ' + w.states.slice(-2).join(',') + ')');
  var v = world();
  v.P.play('A'); v.run(3000); v.P.play('strict'); v.run(5000);
  check(v.plays().pop() === 'tv1 play strict' && v.states.join(',') === 'loading,playing,loading,playing', 'a server that refuses a second connection still changes channel, without an error (got ' + v.states.join(',') + ')');
})();

console.log('6. a start that never answers times out and the next one gets another player');
(function () {
  var w = world();
  w.P.play('hang'); w.run(14000);
  check(w.states.join(',') === 'loading', 'still loading at 14 s');
  w.run(2000);
  check(w.states.join(',') === 'loading,error:Timed out connecting to the stream', 'timed out (got ' + w.states.join(',') + ')');
  check(w.open().length === 0, 'the stuck stream was closed');
  w.P.play('B'); w.run(2000);
  check(w.plays().pop() !== 'tv1 play B' && / play B$/.test(w.plays().pop()), 'B plays on a different player (got ' + w.plays().pop() + ')');
  check(neverTwo(w), 'never two streams open at once');
  var v = world();
  v.P.play('A'); v.run(3000); v.P.play('overhang'); v.run(7000);
  check(v.players[1].state === 'PLAYING', 'the old channel is still there at 7 s');
  v.run(3000);
  check(/ play overhang$/.test(v.plays().pop()) && v.open().length === 1, 'an overlapped start that hangs is tried on its own after 8 s (got ' + v.plays().pop() + ')');
  var u = world();
  u.P.play('A'); u.run(3000); u.P.play('hang'); u.run(14000);
  check(u.states.slice(-1)[0] === 'loading', 'a dead channel is still loading at 14 s');
  u.run(2500);
  check(/^error/.test(u.states.slice(-1)[0]) && u.open().length === 0, 'and reports the error by 16.5 s (got ' + u.states.slice(-1)[0] + ')');
})();

console.log('7. stop closes the stream and late answers do nothing');
(function () {
  var w = world();
  w.P.play('slow'); w.run(1000);
  w.P.stop(); w.run(5000);
  check(w.states.join(',') === 'loading,idle', 'loading then idle (got ' + w.states.join(',') + ')');
  check(w.open().length === 0 && w.plays().length === 0, 'closed, never played');
  var v = world();
  v.P.play('A'); v.run(3000); v.P.play('slow'); v.run(1000); v.P.stop(); v.run(5000);
  check(v.open().length === 0 && v.plays().length === 1, 'stop during a change closes both channels');
})();

console.log('8. a movie resumes from its saved position');
(function () {
  var w = world();
  w.P.play('movie', '', 60000); w.run(2000);
  var i = w.log.indexOf('tv1 seek 60000'), j = w.log.indexOf('tv1 play movie');
  check(i !== -1 && j !== -1 && i < j, 'seeks to 60 s before playing');
})();

console.log('9. movies show the stream\'s own aspect ratio; live channels follow Fit/Fill');
(function () {
  var w = world();
  w.P.setAspect('fill');
  w.P.play('movie', '', 0, { aspect: 'auto' }); w.run(2000);
  var p = w.open()[0], d = p.displays;
  check(d[d.length - 1] === 'READY:AUTO_ASPECT_RATIO', 'auto is set again once the stream is ready (got ' + d.join(',') + ')');
  w.P.setAspect('fit');
  check(p.displays[p.displays.length - 1] === 'PLAYING:AUTO_ASPECT_RATIO', 'the Fit/Fill toggle does not change a movie (got ' + p.displays.slice(-1) + ')');
  check(w.P.info().aspect === 'auto', 'info() reports auto (got ' + w.P.info().aspect + ')');
  w.P.play('live'); w.run(2000);
  var q = w.open()[0];
  check(q.displays[q.displays.length - 1] === 'READY:LETTER_BOX', 'a live channel after it uses Fit again (got ' + q.displays.join(',') + ')');
  w.P.setAspect('fill');
  check(q.displays[q.displays.length - 1] === 'PLAYING:FULL_SCREEN', 'Fill applies to the live channel (got ' + q.displays.slice(-1) + ')');
})();

console.log('10. a movie\'s own mode changes while it plays and does not touch the live setting');
(function () {
  var w = world();
  w.P.setAspect('fit');
  w.P.play('movie', '', 0, { aspect: 'fill' }); w.run(2000);
  var p = w.open()[0];
  check(p.displays[p.displays.length - 1] === 'READY:FULL_SCREEN', 'a movie can start in Fill (got ' + p.displays.join(',') + ')');
  check(w.P.setPlayAspect('auto') === 'auto', 'setPlayAspect returns the mode in use');
  check(p.displays[p.displays.length - 1] === 'PLAYING:AUTO_ASPECT_RATIO', 'Original applies at once (got ' + p.displays.slice(-1) + ')');
  w.P.play('live'); w.run(2000);
  var q = w.open()[0];
  check(q.displays[q.displays.length - 1] === 'READY:LETTER_BOX', 'live keeps its own Fit setting (got ' + q.displays.join(',') + ')');
})();

console.log('11. movies start alone, and so does everything on a TV without avplaystore');
(function () {
  var w = world();
  w.P.play('A'); w.run(3000);
  w.P.play('movie', '', 0, { aspect: 'auto' });
  check(w.P.holding() === false, 'a movie does not hold the channel');
  w.run(3000); w.P.play('B'); w.run(3000);
  check(neverTwo(w) && w.plays().length === 3, 'never two streams open around a movie');
  var v = world(true);
  v.P.play('A'); v.run(3000); v.P.play('B'); v.run(3000);
  check(neverTwo(v) && v.plays().join(',') === 'main play A,main play B', 'one player: the old channel is closed first (got ' + v.plays().join(',') + ')');
})();

console.log('12. the old channel runs out before the new one is ready');
(function () {
  var w = world();
  w.P.play('A'); w.run(3000); w.P.play('slow'); w.run(1000);
  w.players[1].listener.onbufferingstart(); w.run(500);
  check(w.P.holding() === false && w.states.join(',') === 'loading,playing,loading,loading', 'holding ends and the page is told (got ' + w.states.join(',') + ')');
  w.players[1].listener.onerror('CONNECTION_LOST'); w.run(4000);
  check(/ play slow$/.test(w.plays().pop()) && w.states.slice(-1)[0] === 'playing', 'an error on the old channel does not disturb the new one');
})();

console.log('13. short stalls are not shown, long ones are');
(function () {
  var w = world();
  w.P.play('A'); w.run(550);
  var l = w.players[1].listener;
  l.onbufferingstart(); w.run(40); l.onbufferingcomplete(); w.run(2000);
  check(w.states.join(',') === 'loading,playing', 'the short one at every start stays quiet (got ' + w.states.join(',') + ')');
  l.onbufferingstart(); w.run(1000); l.onbufferingcomplete();
  check(w.states.join(',') === 'loading,playing,buffering,playing', 'a long one is shown and cleared (got ' + w.states.join(',') + ')');
  w.P.play('B'); w.run(3000); w.P.play('C'); w.run(300);
  var before = w.states.length;
  l.onbufferingstart(); w.run(100); w.P.stop(); w.run(1000);
  check(w.states.slice(before).join(',') === 'idle', 'nothing is reported after stop (got ' + w.states.slice(before).join(',') + ')');
})();

console.log('14. no moment of a change calls for a spinner over the picture');
(function () {
  var w = world(), bad = 0, i;
  w.P.play('A'); w.run(3000); w.P.play('B');
  for (i = 0; i < 300; i++) { if (w.states[w.states.length - 1] === 'loading' && !w.P.holding()) bad++; w.run(10); }
  check(bad === 0 && w.states.slice(-1)[0] === 'playing', 'holding() lasts until the new picture is up (' + bad + ' gaps)');
})();

console.log('15. a channel change starts at the key press');
(function () {
  var w = world();
  w.P.play('A'); w.run(3000);
  w.P.play('B');
  check(w.opened('B') === 1, 'B is opened before the page redraws');
  check(w.states.slice(-1)[0] === 'loading' && w.P.holding() === true, 'the page is told, with A still on screen');
  w.run(3000);
  w.P.play('C'); w.run(450); w.P.play('D');
  check(w.opened('D') === 1, 'a press 450 ms after the last one does not wait');
  w.run(3000);
  check(/ play D$/.test(w.plays().pop()) && w.open().length === 1 && w.most() === 2, 'and D plays alone at the end');
  var v = world();
  v.P.play('A'); v.run(3000); v.P.play('B'); v.run(3000);
  var L = v.log.join(' | ');
  check(v.players[2].displays.slice(-1)[0].indexOf('READY') === 0 && v.stopAt > v.shownAt, 'B gets its display mode before A stops');
})();

console.log(failures ? '\n' + failures + ' check(s) FAILED' : '\nall checks passed');
process.exit(failures ? 1 : 0);
