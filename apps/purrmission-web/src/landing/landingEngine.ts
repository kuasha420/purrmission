export interface LandingStageRefs {
  root: HTMLElement;
  scrollTrack: HTMLElement;
  header: HTMLElement;
  loader: HTMLElement;
  coverTitleWrap: HTMLElement;
  scenes: Record<1 | 2 | 3 | 4 | 5, HTMLElement>;
  layers: {
    s1Scene: HTMLImageElement;
    s1Mid: HTMLImageElement;
    s1Near: HTMLImageElement;
    s2Scene: HTMLImageElement;
    s2Mid: HTMLImageElement;
    s2Near: HTMLImageElement;
    s3Scene: HTMLImageElement;
    s3Mid: HTMLImageElement;
    s3Near: HTMLImageElement;
    s4Scene: HTMLImageElement;
    s4Mid: HTMLImageElement;
    s4Near: HTMLImageElement;
    s5Scene: HTMLImageElement;
    s5Mid: HTMLImageElement;
    s5Near: HTMLImageElement;
    t12Left: HTMLImageElement;
    t12Right: HTMLImageElement;
    w23Pillar: HTMLImageElement;
    w34Beam: HTMLImageElement;
    w45Bulkhead: HTMLImageElement;
  };
  beats: Record<2 | 3 | 4 | 5, HTMLElement>;
}

export interface LandingController {
  destroy: () => void;
  scrollToTop: () => void;
  setProgress: (p: number) => void;
}

// Timeline stops (exported so preview/tests stay 100% synchronized)
export const TIMELINE = {
  headerStart: 0.05,
  headerFull: 0.09,
  t12Start: 0.15,
  t12Mid: 0.185,
  t12End: 0.22,
  t23Start: 0.36,
  t23End: 0.43,
  t34Start: 0.57,
  t34End: 0.64,
  t45Start: 0.78,
  t45End: 0.85,
} as const;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function invLerp(a: number, b: number, v: number): number {
  if (b === a) return 0;
  return clamp((v - a) / (b - a), 0, 1);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function setVisible(el: HTMLElement, visible: boolean, useWillChange = true): void {
  const next = visible ? 'visible' : 'hidden';
  if (el.style.visibility !== next) {
    el.style.visibility = next;
  }
  if (!visible) {
    if (el.style.willChange !== 'auto') el.style.willChange = 'auto';
    if (el.style.filter !== 'none') el.style.filter = 'none';
  } else if (useWillChange && el.style.willChange !== 'transform') {
    el.style.willChange = 'transform';
  }
}

function setTransform(
  el: HTMLElement,
  txPct: number,
  tyPct: number,
  scale: number,
  blurPx = 0
): void {
  el.style.transform = `translate3d(${txPct.toFixed(3)}%, ${tyPct.toFixed(3)}%, 0) scale(${scale.toFixed(4)})`;
  if (blurPx > 0.15) {
    el.style.filter = `blur(${blurPx.toFixed(2)}px)`;
  } else if (el.style.filter !== 'none') {
    el.style.filter = 'none';
  }
}

function waitForImage(img: HTMLImageElement, timeoutMs: number): Promise<void> {
  if (img.complete && img.naturalWidth > 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      img.removeEventListener('load', done);
      img.removeEventListener('error', done);
      resolve();
    };
    const timer = window.setTimeout(done, timeoutMs);
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
  });
}

function parseQueryFlags(): {
  pParam: number | null;
  screenshotMode: boolean;
  reducedMotionParam: boolean;
} {
  const params = new URLSearchParams(window.location.search);
  const rawP = params.get('p');
  let pParam: number | null = null;
  if (rawP !== null && rawP.trim() !== '') {
    const parsed = Number(rawP);
    if (Number.isFinite(parsed)) {
      pParam = clamp(parsed, 0, 1);
    }
  }
  return {
    pParam,
    screenshotMode: params.get('screenshot') === '1',
    reducedMotionParam: params.get('reducedMotion') === '1',
  };
}

export function mountLandingEngine(refs: LandingStageRefs): LandingController {
  const { pParam, screenshotMode, reducedMotionParam } = parseQueryFlags();
  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const coarsePointerQuery = window.matchMedia('(pointer: coarse)');

  let isReducedMotion = reducedMotionParam || reducedMotionQuery.matches;
  let isCoarsePointer = coarsePointerQuery.matches;
  let destroyed = false;
  let rafId = 0;

  let targetP = pParam ?? 0;
  let currentP = pParam ?? 0;
  let pointerTargetX = 0;
  let pointerTargetY = 0;
  let pointerX = 0;
  let pointerY = 0;

  const isNarrowViewport = () => window.innerWidth <= 720;

  function computeScrollP(): number {
    const maxScroll = Math.max(1, refs.scrollTrack.offsetHeight - window.innerHeight);
    return clamp(window.scrollY / maxScroll, 0, 1);
  }

  function applyBeat(
    el: HTMLElement,
    opacity: number,
    centered: boolean,
    yShiftPx: number,
    interactive = false
  ): void {
    const visible = opacity > 0.01;
    el.style.opacity = opacity.toFixed(3);
    el.style.visibility = visible ? 'visible' : 'hidden';
    el.style.pointerEvents = interactive && opacity > 0.5 ? 'auto' : 'none';
    const xBase = centered && !isNarrowViewport() ? '-50%' : '0px';
    el.style.transform = `translate3d(${xBase}, ${yShiftPx.toFixed(2)}px, 0)`;
  }

  function renderFrame(p: number): void {
    const px = isReducedMotion || isCoarsePointer ? 0 : pointerX;
    const py = isReducedMotion || isCoarsePointer ? 0 : pointerY;
    const narrow = isNarrowViewport();
    const rm = isReducedMotion;

    // 1. Minimal bar-free corner header (strictly hidden & inert at p = 0)
    const headerOp = easeOutCubic(invLerp(TIMELINE.headerStart, TIMELINE.headerFull, p));
    const headerVisible = headerOp > 0.01;
    refs.header.style.opacity = headerOp.toFixed(3);
    refs.header.style.visibility = headerVisible ? 'visible' : 'hidden';
    refs.header.style.pointerEvents = headerVisible ? 'auto' : 'none';
    refs.header.inert = !headerVisible;

    // 2. Scene 1: Opening Cover (p = 0.00 .. 0.185, culled behind closed T1->T2 blast doors)
    const s1Active = p < TIMELINE.t12Mid;
    setVisible(refs.scenes[1], s1Active, false);
    if (s1Active) {
      const s1t = invLerp(0, TIMELINE.t12Start, p);
      const s1Motion = rm ? 0 : s1t;

      setVisible(refs.layers.s1Scene, true);
      setVisible(refs.layers.s1Mid, true);
      setVisible(refs.layers.s1Near, true);

      setTransform(refs.layers.s1Scene, px * -0.9, py * -0.5, lerp(1.04, 1.14, s1Motion));

      // Grounded vault stanchions anchored on corridor floor
      setTransform(
        refs.layers.s1Mid,
        px * 1.4,
        lerp(3.5, 10.5, s1Motion) + py * 0.8,
        lerp(1.04, 1.24, s1Motion)
      );

      // Foreground vault gate aperture zooms past camera as user scrolls forward
      const nearScale = rm ? 1.02 : lerp(1.02, 1.65, easeInOutCubic(s1t));
      const nearBlur = rm ? 0 : lerp(0, 3.2, invLerp(0.45, 1, s1t));
      setTransform(refs.layers.s1Near, px * 2.4, py * 1.2, nearScale, nearBlur);

      // Monumental Z-sandwiched cover title drifts gently upward and fades cleanly
      const titleOut = invLerp(0.03, 0.11, p);
      const titleOp = 1 - easeOutCubic(titleOut);
      refs.coverTitleWrap.style.opacity = titleOp.toFixed(3);
      refs.coverTitleWrap.style.visibility = titleOp > 0.01 ? 'visible' : 'hidden';
      const titleY = rm ? (narrow ? -14 : 0) : (narrow ? -14 : 0) - titleOut * 6;
      const titleScale = rm ? 1 : lerp(1, 1.12, titleOut);
      refs.coverTitleWrap.style.transform = `translate3d(${(px * 0.6).toFixed(3)}%, ${titleY.toFixed(3)}%, 0) scale(${titleScale.toFixed(4)})`;
    } else {
      setVisible(refs.layers.s1Scene, false);
      setVisible(refs.layers.s1Mid, false);
      setVisible(refs.layers.s1Near, false);
      refs.coverTitleWrap.style.visibility = 'hidden';
    }

    // 3. Transition 1->2: Symmetrical Obsidian Blast Doors (p = 0.15 .. 0.22)
    const t12Active = p >= TIMELINE.t12Start && p <= TIMELINE.t12End;
    if (t12Active) {
      const t = invLerp(TIMELINE.t12Start, TIMELINE.t12End, p);
      const closeAmt = t < 0.5 ? easeInOutCubic(t * 2) : easeInOutCubic((1 - t) * 2);
      const leftTx = lerp(-56, 0.25, closeAmt);
      const rightTx = lerp(56, -0.25, closeAmt);
      setVisible(refs.layers.t12Left, true);
      setVisible(refs.layers.t12Right, true);
      setTransform(refs.layers.t12Left, leftTx, 0, 1.02);
      setTransform(refs.layers.t12Right, rightTx, 0, 1.02);
    } else {
      setVisible(refs.layers.t12Left, false);
      setVisible(refs.layers.t12Right, false);
    }

    // 4. Scene 2: Human-in-the-Loop Gate (p = 0.185 .. 0.43)
    const s2Active = p >= TIMELINE.t12Mid && p < TIMELINE.t23End;
    const t23Active = p >= TIMELINE.t23Start && p <= TIMELINE.t23End;
    const t23T = t23Active ? easeInOutCubic(invLerp(TIMELINE.t23Start, TIMELINE.t23End, p)) : 0;
    const w23Tx = lerp(68, -68, t23T);
    // Solid opaque spine of w23-pillar spans 40.39%..59.61% (centered at 50%)
    const w23SpineX = 50 + w23Tx;

    setVisible(refs.scenes[2], s2Active, false);
    if (s2Active) {
      const s2t = invLerp(TIMELINE.t12End, TIMELINE.t23Start, p);
      const s2m = rm ? 0.5 : s2t;

      setVisible(refs.layers.s2Scene, true);
      setVisible(refs.layers.s2Mid, true);
      // Cull right-anchored s2-near once 100% occluded by Scene 3 behind w23-pillar
      const s2NearVisible = !t23Active || w23SpineX > 63;
      setVisible(refs.layers.s2Near, s2NearVisible);

      setTransform(refs.layers.s2Scene, lerp(2.2, -2.2, s2m) + px * -0.9, py * -0.5, 1.12);

      // Left-bottom barrier rail: clamp inward tx <= 0, push bottom past 100% (+ty >= 4%)
      const s2MidTx = clamp(lerp(-1.2, -7.2, s2m) + px * 1.4, -18, -0.4);
      const s2MidTy = clamp(lerp(4.4, 3.8, s2m) + py * 0.7, 3.6, 12);
      setTransform(refs.layers.s2Mid, s2MidTx, s2MidTy, 1.06);

      if (s2NearVisible) {
        // Right doorway jamb: keep cut border inside overscan while visibly framing right margin
        const s2NearTx = clamp(lerp(4.2, -1.2, s2m) + px * 2.4, -1.8, 12);
        setTransform(refs.layers.s2Near, s2NearTx, py * 1.1, 1.08);
      }

      const b2In = easeOutCubic(invLerp(0.218, 0.242, p));
      const b2Out = 1 - easeOutCubic(invLerp(0.335, 0.356, p));
      const b2Op = Math.min(b2In, b2Out);
      const b2Y = rm ? 0 : (1 - b2In) * 18 - (1 - b2Out) * 14;
      applyBeat(refs.beats[2], b2Op, false, b2Y);
    } else {
      setVisible(refs.layers.s2Scene, false);
      setVisible(refs.layers.s2Mid, false);
      setVisible(refs.layers.s2Near, false);
      applyBeat(refs.beats[2], 0, false, 0);
    }

    // 5. Transition 2->3: Vertical Obsidian Pier Right -> Left (p = 0.36 .. 0.43)
    if (t23Active) {
      setVisible(refs.layers.w23Pillar, true);
      setTransform(refs.layers.w23Pillar, w23Tx, 0, 1.04);
    } else {
      setVisible(refs.layers.w23Pillar, false);
    }

    // 6. Scene 3: Dual-Custody 2FA (p = 0.36 .. 0.64; clipped strictly inside w23-pillar during T2->T3)
    const s3Active = p >= TIMELINE.t23Start && p < TIMELINE.t34End;
    setVisible(refs.scenes[3], s3Active, false);
    if (s3Active) {
      if (t23Active) {
        const leftClip = clamp(w23SpineX, 0, 100);
        refs.scenes[3].style.clipPath = `inset(0 0 0 ${leftClip.toFixed(3)}%)`;
      } else if (refs.scenes[3].style.clipPath !== 'none') {
        refs.scenes[3].style.clipPath = 'none';
      }

      const s3t = invLerp(TIMELINE.t23End, TIMELINE.t34Start, p);
      const s3m = rm ? 0.5 : s3t;

      setVisible(refs.layers.s3Scene, true);
      setVisible(refs.layers.s3Mid, true);
      // s3-near sits on far left (0..13%): stays hidden while clipped during T2->T3 (keeps active <= 6)
      // and glides cleanly off-left just before T3->T4 starts (keeps T3->T4 active <= 6!)
      const s3NearExit = invLerp(0.54, TIMELINE.t34Start, p);
      const s3NearVisible = (!t23Active || w23SpineX < 25) && p < TIMELINE.t34Start;
      setVisible(refs.layers.s3Near, s3NearVisible);

      setTransform(
        refs.layers.s3Scene,
        lerp(-2.2, 2.2, s3m) + px * -0.9,
        lerp(1.4, -1.4, s3m) + py * -0.5,
        1.12
      );

      // Right-bottom obsidian/brass parapet: clamp tx >= 0 and ty >= 0
      const s3MidTx = clamp(lerp(8.5, 2.0, s3m) + px * 1.4, 0.5, 18);
      const s3MidTy = clamp(lerp(8.0, 2.0, s3m) + py * 0.8, 0.5, 16);
      setTransform(refs.layers.s3Mid, s3MidTx, s3MidTy, 1.06);

      if (s3NearVisible) {
        // Vertical left pier (visible X 5.6%..20.0%): frame left edge cleanly and exit before T3->T4
        const baseNearTx = rm ? -3.8 : lerp(-1.8, -6.2, s3m) - easeInOutCubic(s3NearExit) * 18;
        const s3NearTx = clamp(baseNearTx + px * 2.4, -28, -1.2);
        setTransform(refs.layers.s3Near, s3NearTx, py * 1.0, 1.06);
      }

      const b3In = easeOutCubic(invLerp(0.432, 0.456, p));
      const b3Out = 1 - easeOutCubic(invLerp(0.545, 0.566, p));
      const b3Op = Math.min(b3In, b3Out);
      const b3Y = rm ? 0 : (1 - b3In) * 18 - (1 - b3Out) * 14;
      applyBeat(refs.beats[3], b3Op, false, b3Y);
    } else {
      refs.scenes[3].style.clipPath = 'none';
      setVisible(refs.layers.s3Scene, false);
      setVisible(refs.layers.s3Mid, false);
      setVisible(refs.layers.s3Near, false);
      applyBeat(refs.beats[3], 0, false, 0);
    }

    // 7. Transition 3->4: Horizontal Crossbeam Bottom -> Top (p = 0.57 .. 0.64)
    const t34Active = p >= TIMELINE.t34Start && p <= TIMELINE.t34End;
    const t34T = t34Active ? easeInOutCubic(invLerp(TIMELINE.t34Start, TIMELINE.t34End, p)) : 0;
    const w34Ty = lerp(72, -72, t34T);
    // Solid opaque band of w34-beam spans 33.24%..66.71% (centered at 50%)
    const w34BeamY = 50 + w34Ty;

    if (t34Active) {
      setVisible(refs.layers.w34Beam, true);
      setTransform(refs.layers.w34Beam, 0, w34Ty, 1.04);
    } else {
      setVisible(refs.layers.w34Beam, false);
    }

    // 8. Scene 4: Ephemeral Scoped Grants (p = 0.57 .. 0.85; clipped strictly inside w34-beam during T3->T4)
    const s4Active = p >= TIMELINE.t34Start && p < TIMELINE.t45End;
    setVisible(refs.scenes[4], s4Active, false);
    if (s4Active) {
      if (t34Active) {
        const topClip = clamp(w34BeamY, 0, 100);
        refs.scenes[4].style.clipPath = `inset(${topClip.toFixed(3)}% 0 0 0)`;
      } else if (refs.scenes[4].style.clipPath !== 'none') {
        refs.scenes[4].style.clipPath = 'none';
      }

      const s4t = invLerp(TIMELINE.t34End, TIMELINE.t45Start, p);
      const s4m = rm ? 0.5 : s4t;

      setVisible(refs.layers.s4Scene, true);
      setVisible(refs.layers.s4Mid, true);
      // s4-near outer columns expand smoothly offscreen before T4->T5 starts (keeps T4->T5 active <= 6)
      const s4NearExit = invLerp(0.745, TIMELINE.t45Start, p);
      const s4NearVisible = p < TIMELINE.t45Start;
      setVisible(refs.layers.s4Near, s4NearVisible);

      setTransform(
        refs.layers.s4Scene,
        lerp(-1.6, 1.6, s4m) + px * -0.9,
        lerp(1.8, -1.6, s4m) + py * -0.5,
        1.1
      );

      // Grounded bottom-left & bottom-right conduit anchor housings pushed cleanly to floor edge
      const s4MidTy = clamp(lerp(13.5, 10.2, s4m) + py * 0.8, 9.8, 18);
      setTransform(refs.layers.s4Mid, px * 1.4, s4MidTy, 1.12);

      if (s4NearVisible) {
        const s4NearScale = rm ? 1.16 : lerp(1.15, 1.24, s4m) + easeInOutCubic(s4NearExit) * 0.28;
        setTransform(refs.layers.s4Near, px * 2.4, py * 0.8, s4NearScale);
      }

      const b4In = easeOutCubic(invLerp(0.642, 0.666, p));
      const b4Out = 1 - easeOutCubic(invLerp(0.755, 0.776, p));
      const b4Op = Math.min(b4In, b4Out);
      const b4Y = rm ? 0 : (1 - b4In) * 18 - (1 - b4Out) * 14;
      applyBeat(refs.beats[4], b4Op, true, b4Y);
    } else {
      refs.scenes[4].style.clipPath = 'none';
      setVisible(refs.layers.s4Scene, false);
      setVisible(refs.layers.s4Mid, false);
      setVisible(refs.layers.s4Near, false);
      applyBeat(refs.beats[4], 0, true, 0);
    }

    // 9. Transition 4->5: Vertical Bulkhead Left -> Right (p = 0.78 .. 0.85)
    const t45Active = p >= TIMELINE.t45Start && p <= TIMELINE.t45End;
    const t45T = t45Active ? easeInOutCubic(invLerp(TIMELINE.t45Start, TIMELINE.t45End, p)) : 0;
    const w45Tx = lerp(-68, 68, t45T);
    // Solid opaque spine of w45-bulkhead spans 37.24%..62.73% (centered at 50%)
    const w45SpineX = 50 + w45Tx;

    if (t45Active) {
      setVisible(refs.layers.w45Bulkhead, true);
      setTransform(refs.layers.w45Bulkhead, w45Tx, 0, 1.04);
    } else {
      setVisible(refs.layers.w45Bulkhead, false);
    }

    // 10. Scene 5: Finale: Immutable Audit Chamber (p = 0.78 .. 1.00; clipped inside w45-bulkhead during T4->T5)
    const s5Active = p >= TIMELINE.t45Start;
    setVisible(refs.scenes[5], s5Active, false);
    if (s5Active) {
      if (t45Active) {
        const rightClip = clamp(100 - w45SpineX, 0, 100);
        refs.scenes[5].style.clipPath = `inset(0 ${rightClip.toFixed(3)}% 0 0)`;
      } else if (refs.scenes[5].style.clipPath !== 'none') {
        refs.scenes[5].style.clipPath = 'none';
      }

      const s5t = invLerp(TIMELINE.t45End, 1.0, p);
      const s5m = rm ? 0.5 : s5t;

      setVisible(refs.layers.s5Scene, true);
      setVisible(refs.layers.s5Mid, true);
      setVisible(refs.layers.s5Near, true);

      setTransform(
        refs.layers.s5Scene,
        px * -0.9,
        lerp(1.2, -1.0, s5m) + py * -0.5,
        lerp(1.12, 1.06, s5m)
      );

      // Grounded bottom-left & bottom-right archive plinths
      const s5MidTy = clamp(lerp(7.5, 2.2, s5m) + py * 0.8, 1.2, 14);
      setTransform(refs.layers.s5Mid, px * 1.4, s5MidTy, lerp(1.08, 1.03, s5m));

      // Outer obsidian portal columns (transform-origin: 50% 0%; scale >= 1.46 keeps bases past bottom edge)
      setTransform(refs.layers.s5Near, px * 2.2, py * 0.6, lerp(1.52, 1.47, s5m));

      const b5In = easeOutCubic(invLerp(0.854, 0.882, p));
      const b5Y = rm ? 0 : (1 - b5In) * 18;
      applyBeat(refs.beats[5], b5In, true, b5Y, true);
    } else {
      refs.scenes[5].style.clipPath = 'none';
      setVisible(refs.layers.s5Scene, false);
      setVisible(refs.layers.s5Mid, false);
      setVisible(refs.layers.s5Near, false);
      applyBeat(refs.beats[5], 0, true, 0, false);
    }
  }

  function tick(): void {
    if (destroyed) return;
    if (screenshotMode || isReducedMotion) {
      currentP = targetP;
      pointerX = 0;
      pointerY = 0;
    } else {
      currentP += (targetP - currentP) * 0.14;
      if (Math.abs(targetP - currentP) < 0.0001) currentP = targetP;
      pointerX += (pointerTargetX - pointerX) * 0.08;
      pointerY += (pointerTargetY - pointerY) * 0.08;
    }
    renderFrame(currentP);
    rafId = window.requestAnimationFrame(tick);
  }

  const onScroll = () => {
    if (pParam !== null && screenshotMode) return;
    targetP = computeScrollP();
  };

  const onResize = () => {
    if (pParam !== null && screenshotMode) {
      renderFrame(targetP);
      return;
    }
    targetP = computeScrollP();
    renderFrame(currentP);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (isReducedMotion || isCoarsePointer || screenshotMode) return;
    const nx = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
    const ny = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1;
    pointerTargetX = clamp(nx, -1, 1);
    pointerTargetY = clamp(ny, -1, 1);
  };

  const onPointerLeave = () => {
    pointerTargetX = 0;
    pointerTargetY = 0;
  };

  const onReducedMotionChange = (e: MediaQueryListEvent) => {
    isReducedMotion = reducedMotionParam || e.matches;
  };

  const onCoarsePointerChange = (e: MediaQueryListEvent) => {
    isCoarsePointer = e.matches;
  };

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('pointerleave', onPointerLeave, { passive: true });
  reducedMotionQuery.addEventListener('change', onReducedMotionChange);
  coarsePointerQuery.addEventListener('change', onCoarsePointerChange);

  // Sync scroll position if ?p= was passed
  if (pParam !== null) {
    const maxScroll = Math.max(0, refs.scrollTrack.offsetHeight - window.innerHeight);
    window.scrollTo(0, Math.round(pParam * maxScroll));
    targetP = pParam;
    currentP = pParam;
  } else {
    targetP = computeScrollP();
    currentP = targetP;
  }

  renderFrame(currentP);

  // Gate boot loader on Beat-0 (or active screenshot layers) img.complete && naturalWidth > 0 + fonts
  const bootImages: HTMLImageElement[] = screenshotMode
    ? Object.values(refs.layers).filter((img) => {
        const sceneParent = img.closest('.landing-scene');
        if (sceneParent instanceof HTMLElement && sceneParent.style.visibility === 'hidden') {
          return false;
        }
        return img.style.visibility !== 'hidden';
      })
    : [refs.layers.s1Scene, refs.layers.s1Mid, refs.layers.s1Near];

  if (screenshotMode) {
    refs.loader.classList.add('is-instant-hidden');
  }

  void Promise.all([
    ...bootImages.map((img) => waitForImage(img, 8000)),
    document.fonts ? document.fonts.ready : Promise.resolve(),
  ]).then(() => {
    if (destroyed) return;
    if (!screenshotMode) {
      refs.loader.classList.add('is-ready');
      // Asynchronously warm-decode offscreen 4K layers after Beat 0 boots
      const allLayers = Object.values(refs.layers);
      for (const img of allLayers) {
        if (!bootImages.includes(img) && typeof img.decode === 'function') {
          img.decode().catch(() => undefined);
        }
      }
    }
    renderFrame(currentP);
    if (screenshotMode) {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (!destroyed) {
            document.body.id = 'screenshot-ready';
          }
        });
      });
    }
  });

  if (!screenshotMode) {
    rafId = window.requestAnimationFrame(tick);
  }

  return {
    destroy: () => {
      destroyed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerleave', onPointerLeave);
      reducedMotionQuery.removeEventListener('change', onReducedMotionChange);
      coarsePointerQuery.removeEventListener('change', onCoarsePointerChange);
    },
    scrollToTop: () => {
      window.scrollTo({
        top: 0,
        behavior: isReducedMotion ? 'auto' : 'smooth',
      });
    },
    setProgress: (p: number) => {
      const clamped = clamp(p, 0, 1);
      targetP = clamped;
      currentP = clamped;
      renderFrame(clamped);
    },
  };
}
