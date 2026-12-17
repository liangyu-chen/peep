// Entry point: startCafe(root, content, onReady) builds the café inside root, a step at a time so the loading screen
// keeps moving, calls onReady once it's drawing, and returns a function that tears it down.
// root must contain the HUD markup (see app/Cafe.tsx); content is { menu, lines } from the back office.
import { ctx, createEngine, disposeEngine } from './engine.js';
import { S, resetState, frozen } from './state.js';
import { K, PIX } from './util.js';
import { createSeats } from './layout.js';
import { createRegulars } from './profiles.js';
import { buildWorld } from './world/index.js';
import { updateLighting } from './world/lights.js';
import { updateTV, drawTV } from './tv.js';
import { createOwner, createSteam, createSmoke, seedOpeningScene, tickShop, kickOut, updateSteam, updateSmoke } from './sim.js';
import { bindHUD, updateHUD, fillCard, updateCamera, updateLabels, closeBoard, camMoving } from './hud.js';
import { buildBoard, updateBoard, layoutBoard, disposeBoard } from './board.js';
import { renderResults } from './feed.js';
import { createStadium, updateTops, inviteTops } from './tops.js';
import { SMOKE_POSE, DRINK_POSE } from './people.js';
import { buildBody } from './body.js';
import { makeDog, makeCorgi, makeShiba, animateDog, followDog } from './dog.js';
import * as THREE from 'three';
import { updateSurroundings } from './world/surroundings.js';
import { mergeStatic } from './optimize.js';
import { gatherWallItems, fadeWallItems } from './wallItems.js';
import { setQuality, DEFAULT_QUALITY, highQuality, qualityPR, frameMs } from './quality.js';
import { disposePortraits } from './portrait.js';
import { updateRoach, tvPaused, disposeRoach, releaseRoach, raiseAlarm } from './roach.js';
import { releaseDrunk, updateDrunk, disposeDrunk } from './drunk.js';
export { releaseDrunk };
import { buildPhoneProp, updatePhoneProp, disposePhoneProp } from './phone.js';
import { holdMusic } from './music.js';
import { updateMoods, resolveBattle } from './mood.js';
// (one café at a time: a new one waits until the one before is built and, if it was let go meanwhile, torn down)
let queue = Promise.resolve();
export function startCafe(root, content, onReady) {
  let stop = null, cancelled = false;
  queue = queue.then(() => cancelled ? null : build(root, content)).then(s => {
    if (!s) return;
    stop = s; if (cancelled) s(); else onReady?.();
  }).catch(err => console.error(err));
  return () => { cancelled = true; stop?.(); };
}
// Paused (a battle laid over the café, app/Cafe.tsx): nothing in the shop runs and nothing is drawn, not even the
// camera, so the 3D costs nothing meanwhile; unpaused, it carries on from the very moment it stopped.
let pauseHook = null;
export function setCafePaused(on) { pauseHook?.(on); }
// the owner as the café is showing him today (his look is one of two picked at random when it opens)
export function cafeOwner() {
  const o = S.owner;
  return o ? { name: o.p?.name, look: o.look } : null;
}
export function setCustomerBattleHandler(fn) { S.openCustomerBattle = fn; }
export function resolveCustomerBattle(person, kind) {
  const wasRude = person?.mood?.mode === 'rude';
  resolveBattle(person, kind);
  if (wasRude && kind === 'win') kickOut(person);
}
// a moment for the page to draw between the heavy steps of building
const breathe = () => new Promise(r => setTimeout(r, 0));

async function build(root, content) {
  resetState(content);
  const stage = root.querySelector('#stage');
  S.labelsEl = root.querySelector('#labels');
  S.regulars = createRegulars();
  S.seats = createSeats();

  createEngine(stage);
  buildWorld(); await breathe();
  gatherWallItems();                 // (what hangs on the outer walls, so it can fade with them)
  mergeStatic(); await breathe();   // the set's still parts drawn in far fewer calls
  buildPhoneProp();   // the owner's phone by his laptop, there to be picked up (after the merge, so it stays its own)
  buildBoard();       // the sticky notes on the pegboard (likewise after the merge)
  createStadium();
  createSteam();
  createSmoke();
  createOwner();
  seedOpeningScene(); await breathe();
  const unbind = bindHUD(root, stage);
  renderResults();

  let last = performance.now(), tvFrameN = 0, raf = 0;
  const near = (x, z, r) => S.people.some(p => Math.hypot(p.g.position.x - x * K, p.g.position.z - z) < r);
  // everything that moves, for dt real seconds (sdt simulated seconds)
  function simulate(dt, sdt) {
    tickShop(sdt);
    for (let i = S.timers.length - 1; i >= 0; i--) { const tm = S.timers[i]; if (tm.who?.frozen) continue; tm.t -= sdt; if (tm.t <= 0) { S.timers.splice(i, 1); tm.r(); } }
    S.people.slice().forEach(p => p.update(sdt));
    updateMoods();
    if (!tvPaused()) updateTV(sdt);   // (held while there's a cockroach to watch being dealt with)
    updateRoach(sdt);
    updateDrunk(sdt);
    updatePhoneProp(dt);   // (its sparkle, and the jump into the bag, go by real time)
    updateBoard(dt);       // (the sticky-note board's glow and fade, likewise)
    updateSteam(sdt);
    updateSmoke(sdt);
    updateTops(sdt);
    updateSurroundings(dt);
    if (S.ledClock && !frozen()) S.ledClock();   // the corner's LED clock (redraws only when the minute changes; held while time is stopped)
    // what goes by real time below holds still too while time is stopped (時間停止器; the camera and the walls fading don't)
    const wdt = frozen() ? 0 : dt;
    // the outdoor unit's fan spins up when the AC comes on and coasts to a stop when it goes off
    S.ac.spin += ((S.ac.on ? 12 : 0) - S.ac.spin) * Math.min(1, wdt * 1.5);
    S.acFan.rotation.x += S.ac.spin * wdt;
    // the ceiling fans start still; a click sets one going (hud.js), and it spins up, or coasts to a stop
    S.fans.forEach(f => { const st = f.userData.fan; st.spin += ((st.on ? 4 : 0) - st.spin) * Math.min(1, wdt * 1.2); f.rotation.y += wdt * st.spin; });
    // doors open when someone comes close; with the AC off they stand open for air instead
    const slideTarget = !S.ac.on || near(-1.84, -4.5, 1.3);
    S.slide.open += ((slideTarget ? 1 : 0) - S.slide.open) * Math.min(1, wdt * 5);
    S.slideDoor.position.x = -1.86 - S.slide.open * 0.76;   // slides left in front of the fixed panel
    S.toiletDoor.rotation.y += ((near(-0.8, -7.7, 1.1) ? -Math.PI / 2 : 0) - S.toiletDoor.rotation.y) * Math.min(1, wdt * 5);   // swings in, flat to the toilet's front wall
    // (held shut while someone plays darts: it swings in right across the board)
    const doorOpen = (!S.ac.on || near(-1.7, 4.0, 1.3)) && !S.darting;
    S.frontDoor.rotation.y += ((doorOpen ? 1.45 : 0) - S.frontDoor.rotation.y) * Math.min(1, wdt * 5);
    // fade the outer walls the camera is behind
    const cp = ctx.camera.position;
    // while a visitor plays on the TV, nobody stands or walks between them and the screen (those sitting playing it stay,
    // below the view)
    const w = S.watch;
    S.people.forEach(p => {
      const q = p.g.position, seated = p.pose === 'sit' && p.seat && p.seat.type === 'game';
      p.g.visible = !(w && !seated && q.x > w.x + 0.2 && q.x < cp.x + 0.6 && Math.abs(q.z - w.z) < 1.5);
    });
    const behindOf = side => (side === 'L' && cp.x < -3.1 * K) || (side === 'R' && cp.x > 3.1 * K) || (side === 'B' && cp.z < -8.35);
    fadeWallItems(behindOf, dt);   // (and the posters, pegboard and all on them with them)
    S.fadeWalls.forEach(w => {
      const behind = behindOf(w.side);
      w.me.material.opacity += ((behind ? 0.12 : 1) - w.me.material.opacity) * Math.min(1, dt * 8);
      w.me.material.depthWrite = w.me.material.opacity > 0.9;
      if (w.me.castShadow !== !behind) { w.me.castShadow = !behind; S.shadowDirty = true; }
    });
  }
  // 畫質 高效能 draws at most 60 frames a second (a 120 or 144 Hz screen would otherwise draw twice as many for
  // nothing), 一般 30 (quality.js). (The shadows are redrawn every frame: skipping some made the lit walls
  // and posters flicker between frames.)
  // A computer also drops to 30 while nobody's touching it (20 seconds without the mouse, keys or a touch, or the
  // window in the background): the café just plays on, and that halves the work without making anything blurrier.
  const target = () => frameMs();
  let lastInput = performance.now();
  const poke = () => { lastInput = performance.now(); };
  const INPUTS = ['pointermove', 'pointerdown', 'wheel', 'keydown', 'touchstart'];
  INPUTS.forEach(e => window.addEventListener(e, poke, { passive: true }));
  const idle = now => now - lastInput > 20000 || !document.hasFocus();
  // and in 畫質 一般 the resolution follows how it's keeping up: frames coming slow for a second and a half, it draws
  // fewer pixels (down to 0.7 of a CSS pixel); quick again for a good while, it comes back up a step. (高效能 always
  // draws at full sharpness.)
  const res = { sum: 0, n: 0, good: 0 };
  function adapt(gap) {
    if (highQuality() || S.darting || gap > 250) return;   // (the darts draw in chunky pixels of their own; a long gap is the tab coming back)
    res.max = qualityPR(); res.min = Math.min(res.max, 0.7);
    res.sum += gap; res.n++;
    if (res.sum < 1500) return;
    const avg = res.sum / res.n; res.sum = res.n = 0;
    let pr = ctx.renderer.getPixelRatio();
    if (avg > target() * 1.45 && pr > res.min) { pr = Math.max(res.min, pr - 0.15); res.good = 0; }
    else if (avg < target() * 1.12) { if (++res.good >= 6 && pr < res.max) { pr = Math.min(res.max, pr + 0.1); res.good = 0; } }
    else res.good = 0;
    if (pr !== ctx.renderer.getPixelRatio()) ctx.renderer.setPixelRatio(pr);
  }
  // With the boss's phone up (and not through its camera, which needs the live picture) the café behind is dimmed
  // and mostly hidden, so it's drawn only 12 times a second; the shop still runs at its usual pace, in steps of at most
  // 0.05 s. (一般's automatic resolution step sits this out: the slow frames are on purpose.)
  const COVERED_MS = 1000 / 12;
  // Meanwhile it's drawn as in 畫質 一般 (shadows drawn once, people with a round blob under them) and at 0.6 of the
  // sharpness, whichever 畫質 was picked; closing the phone (or turning to its camera) puts that 畫質 back as it was.
  const covered = () => { const c = root.classList; return c.contains('phoneOpen') && !c.contains('phoneCam') && !c.contains('playing'); };
  // With the sticky-note board open the shop holds still (S.boardHold) and is drawn 15 times a second (the camera's
  // flight at the usual rate), shadows frozen as they stand and the TV not redrawn; the sharpness stays, for the notes' writing. The music plays on as usual.
  const BOARD_MS = 1000 / 15;
  let boardLow = false;
  let heldQuality = null;  // the 畫質 to go back to, while the phone has the café turned down
  function frame(now) {
    if (S.stopped || S.paused) return;
    const cov = covered();
    if (cov && heldQuality === null) {
      heldQuality = S.quality || DEFAULT_QUALITY;
      setQuality('normal'); ctx.renderer.setPixelRatio(Math.max(0.5, qualityPR() * 0.6));
    } else if (!cov && heldQuality !== null) { setQuality(heldQuality); heldQuality = null; res.sum = res.n = 0; }
    const hold = S.boardHold && !cov;
    if (hold !== boardLow) {
      boardLow = hold;
      const sm = ctx.renderer.shadowMap;
      if (hold) {
        sm.autoUpdate = false; sm.needsUpdate = true;
        const pr = qualityPR(); if (!S.darting && pr !== ctx.renderer.getPixelRatio()) ctx.renderer.setPixelRatio(pr);
      } else { sm.autoUpdate = highQuality(); sm.needsUpdate = true; res.sum = res.n = 0; }
    }
    if (hold) ctx.renderer.shadowMap.autoUpdate = false;
    if (now - last < (cov ? COVERED_MS : hold && !camMoving() ? BOARD_MS : idle(now) ? 1000 / 30 : target()) - 4) { raf = requestAnimationFrame(frame); return; }
    if (!cov && !hold) adapt(now - last);
    const dt = Math.min(cov || hold ? 0.25 : 0.05, (now - last) / 1000); last = now;
    for (let left = dt; left > 1e-6; left -= 0.05) { const d = Math.min(0.05, left); simulate(d, frozen() ? 0 : d * S.speed); }
    if ((tvFrameN = (tvFrameN + 1) % 2) === 0 && !S.boardHold) drawTV();

    updateCamera(dt);
    ctx.controls.update();
    layoutBoard();   // (the dark round the sticky-note board follows the camera in)
    if (S.shadowDirty) { S.shadowDirty = false; ctx.renderer.shadowMap.needsUpdate = true; }
    ctx.renderer.render(ctx.scene, ctx.camera);
    updateLabels(dt, stage.clientWidth || window.innerWidth, stage.clientHeight || window.innerHeight);
    raf = requestAnimationFrame(frame);
  }

  const hudTimer = setInterval(() => { if (S.paused || S.boardHold) return; updateHUD(); updateLighting(); if (S.selected) fillCard(); }, 100);
  pauseHook = on => {
    on = !!on;
    if (S.stopped || !!S.paused === on) return;
    S.paused = on;
    root.classList.toggle('paused', on);
    if (on) { closeBoard(true); cancelAnimationFrame(raf); holdMusic(true); }   // (a board panel left open would sit over the battle)
    else {
      last = performance.now();   // (no catching up on the time spent away)
      raf = requestAnimationFrame(frame);
      if (!S.timeStop) holdMusic(false);   // (時間停止器 keeps it quiet if time was stopped before)
    }
  };
  drawTV(); updateHUD(); updateLighting();
  if (document.fonts) Promise.all([document.fonts.load(`20px ${PIX}`), document.fonts.load('20px "DotGothic16"', '窺視珈琲五金')])
    .then(() => { if (!S.stopped) S.fontTex.forEach(t => t.redraw()); }).catch(() => {});
  // the first frame has every shader to compile and every mesh and texture to hand to the GPU: done in two goes
  ctx.renderer.compile(ctx.scene, ctx.camera); await breathe();
  // 畫質 (quality.js), 高效能 to start with: in 一般 the sun's shadows are drawn once, for the set as it stands (its position never changes),
  // and again only when something that casts them changes (a wall fading as the camera goes behind it); what moves
  // casts none of its own, and people get a soft round shadow under them instead (people.js). 高效能 redraws them
  // every frame, everything casting its own
  setQuality(DEFAULT_QUALITY);
  ctx.renderer.render(ctx.scene, ctx.camera); await breathe();
  raf = requestAnimationFrame(frame);
  // development only: step the simulation from the console without rendering, e.g. await __cafe.step(60)
  if (process.env.NODE_ENV !== 'production') window.__cafe = {
    S, ctx, releaseRoach, raiseAlarm, releaseDrunk, inviteTops, SMOKE_POSE, DRINK_POSE, buildBody, makeDog, makeCorgi, makeShiba, animateDog, followDog, THREE, step: async (secs, dt = 0.05) => {
      for (let t = 0; t < secs && !S.stopped; t += dt) { simulate(dt, dt); for (let k = 0; k < 12; k++) await null; }
      drawTV(); updateHUD();
    },
    // move the camera along (a tween to a preset or a close-up) and draw, for when the page isn't getting frames
    view: (secs = 1.5, dt = 0.05) => {
      for (let t = 0; t < secs; t += dt) updateCamera(dt);
      ctx.controls.update(); ctx.renderer.render(ctx.scene, ctx.camera);
    },
  };

  return function stopCafe() {
    S.stopped = true;
    S.paused = false;
    pauseHook = null;
    disposePortraits();
    disposeRoach();
    disposeDrunk();
    disposePhoneProp();
    disposeBoard();
    INPUTS.forEach(e => window.removeEventListener(e, poke));
    cancelAnimationFrame(raf);
    clearInterval(hudTimer);
    unbind();
    S.people.slice().forEach(p => p.remove());
    S.floaters.forEach(f => f.el.remove());
    ctx.scene.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      (Array.isArray(o.material) ? o.material : o.material ? [o.material] : []).forEach(m => { if (m.map) m.map.dispose(); m.dispose(); });
    });
    disposeEngine();
  };
}
