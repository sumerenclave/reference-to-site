#!/usr/bin/env node
/**
 * extract.mjs — measure a reference site's design system.
 *
 *   node extract.mjs <url> [--viewports 390,900,1440] [--out ./spec]
 *
 * Emits tokens.json, composition.json, motion.json, interactions.json, SPEC.md
 *
 * Read ../references/constraints.md before interpreting the output.
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const url = args[0];
if (!url) { console.error('usage: extract.mjs <url> [--viewports a,b,c] [--out dir]'); process.exit(1); }
const arg = (f, d) => { const i = args.indexOf(f); return i > -1 ? args[i + 1] : d; };
const viewports = arg('--viewports', '390,900,1440').split(',').map(Number);
// CONSTRAINT 11: three samples cannot separate stepped from fluid. Cheap type-only
// pass either side of common breakpoints; full token probing stays on `viewports`.
const sweepWidths = arg('--sweep', '390,640,809,811,1000,1199,1201,1440').split(',').map(Number);
const outDir = arg('--out', './spec');

/* ---------- in-page: tokens + composition ---------- */
const probeTokens = () => {
  const R = (el) => el.getBoundingClientRect();
  const px = (v) => Math.round(parseFloat(v) || 0);
  const tally = (m, k) => { if (k == null || k === '' || k === 'none' || k === 'normal') return; m.set(k, (m.get(k) || 0) + 1); };
  const rank = (m, l = 20) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, l).map(([value, count]) => ({ value, count }));

  // CONSTRAINT 4: skip zero-area nodes — builders ship one DOM tree per breakpoint
  const vis = [...document.querySelectorAll('body *')].filter((el) => { const r = R(el); return r.width > 0 && r.height > 0; });

  const sp = new Map(), fs = new Map(), lh = new Map(), ls = new Map(), fw = new Map(),
        ff = new Map(), col = new Map(), bgm = new Map(), rad = new Map(), sh = new Map();

  for (const el of vis) {
    const s = getComputedStyle(el);
    for (const p of ['marginTop','marginBottom','marginLeft','marginRight','paddingTop','paddingBottom','paddingLeft','paddingRight','rowGap','columnGap']) {
      const v = px(s[p]); if (v) tally(sp, String(v));
    }
    if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1)) {
      tally(fs, s.fontSize); tally(lh, s.lineHeight); tally(ls, s.letterSpacing);
      tally(fw, s.fontWeight); tally(ff, s.fontFamily.split(',')[0].replace(/["']/g, '').trim()); tally(col, s.color);
    }
    if (s.backgroundColor !== 'rgba(0, 0, 0, 0)') tally(bgm, s.backgroundColor);
    if (px(s.borderTopLeftRadius)) tally(rad, s.borderTopLeftRadius);
    tally(sh, s.boxShadow);
  }

  // grid: cluster box edges
  const boxes = vis.map(R).filter((r) => r.width > 50 && r.height > 16 && r.width < innerWidth * 0.99);
  const cluster = (vals, tol = 6) => {
    const s = [...vals].sort((a, b) => a - b), out = [];
    for (const v of s) { const l = out[out.length - 1];
      if (l && v - l.v <= tol) { l.n++; l.v = (l.v * (l.n - 1) + v) / l.n; } else out.push({ v, n: 1 }); }
    return out.filter((c) => c.n >= 4).sort((a, b) => b.n - a.n).slice(0, 10).map((c) => ({ x: Math.round(c.v), n: c.n }));
  };

  const cand = vis.filter((el) => { const r = R(el); return r.height > 200 && r.width > innerWidth * 0.85; });
  const set = new Set(cand);
  const sections = cand.filter((el) => !set.has(el.parentElement)).slice(0, 16).map((el) => {
    const s = getComputedStyle(el);
    return { h: Math.round(R(el).height), padT: px(s.paddingTop), padB: px(s.paddingBottom), padX: px(s.paddingLeft),
             display: s.display, gap: s.gap === 'normal' ? null : s.gap, bg: s.backgroundColor === 'rgba(0, 0, 0, 0)' ? null : s.backgroundColor,
             label: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40) };
  });

  const H = (sel) => { const e = document.querySelector(sel); if (!e) return null; const s = getComputedStyle(e);
    return { size: s.fontSize, lineHeight: s.lineHeight, tracking: s.letterSpacing, weight: s.fontWeight }; };

  const layered = vis.filter((el) => { const s = getComputedStyle(el);
    return s.position === 'fixed' || s.position === 'sticky' || s.backdropFilter !== 'none' || (s.zIndex !== 'auto' && +s.zIndex !== 0); })
    .slice(0, 16).map((el) => { const s = getComputedStyle(el);
      return { pos: s.position, z: s.zIndex, backdrop: s.backdropFilter === 'none' ? null : s.backdropFilter,
               blend: s.mixBlendMode === 'normal' ? null : s.mixBlendMode }; });

  let reducedMotion = false, mediaQueries = new Set();
  for (const sheet of document.styleSheets) { try { for (const r of sheet.cssRules) {
    if (r.type === CSSRule.MEDIA_RULE) { mediaQueries.add(r.conditionText); if (/reduced-motion/.test(r.conditionText)) reducedMotion = true; } } } catch {} }

  return { viewport: innerWidth, pageHeight: document.documentElement.scrollHeight,
    h1: H('h1'), h2: H('h2'), h3: H('h3'),
    spacing: rank(sp), fontSizes: rank(fs, 14), lineHeights: rank(lh, 12), tracking: rank(ls, 10),
    weights: rank(fw, 8), families: rank(ff, 6),
    colors: { text: rank(col, 12), surface: rank(bgm, 12) }, radii: rank(rad, 10), shadows: rank(sh, 6),
    grid: { leftEdges: cluster(boxes.map((b) => b.left)), rightEdges: cluster(boxes.map((b) => b.right)) },
    sections, layered, mediaQueries: [...mediaQueries].slice(0, 20), reducedMotion };
};

/* ---------- in-page: motion, observed at frame rate (CONSTRAINT 3) ---------- */
const probeMotion = async ({ steps, dwell }) => {
  const t0 = performance.now();
  const now = () => +(performance.now() - t0).toFixed(0);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const parseT = (t) => { if (!t || t === 'none') return null;
    const n = t.match(/-?[\d.]+/g)?.map(Number) || [];
    if (t.startsWith('matrix3d')) return [+n[12].toFixed(0), +n[13].toFixed(0), +n[0].toFixed(3)];
    if (t.startsWith('matrix')) return [+n[4].toFixed(0), +n[5].toFixed(0), +n[0].toFixed(3)];
    return null; };

  const ref = new WeakMap(); let uid = 0;
  const idOf = (el) => { if (!ref.has(el)) ref.set(el, { id: ++uid, tag: el.tagName.toLowerCase(),
    txt: (el.textContent || '').trim().slice(0, 28) }); return ref.get(el); };

  const libs = { framer: !!document.querySelector('[data-framer-name],[class*="framer-"]'),
    gsap: !!window.gsap, lenis: !!(window.lenis || document.querySelector('.lenis')),
    three: !!window.THREE, canvases: document.querySelectorAll('canvas').length,
    videos: [...document.querySelectorAll('video')].map((v) => ({ src: (v.currentSrc || v.src || '').split('/').pop(),
      w: v.videoWidth, h: v.videoHeight, loop: v.loop, autoplay: v.autoplay })) };

  const events = [];
  const obs = new MutationObserver((recs) => { for (const r of recs) { const el = r.target;
    if (el.nodeType !== 1) continue; const s = getComputedStyle(el);
    events.push({ t: now(), el: idOf(el).id, tf: parseT(s.transform), o: +parseFloat(s.opacity).toFixed(3),
      fl: s.filter === 'none' ? null : s.filter.slice(0, 40) }); } });
  obs.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'], subtree: true });

  const H = document.documentElement.scrollHeight - innerHeight;
  window.scrollTo(0, 0); await sleep(dwell * 2);
  for (let i = 0; i <= steps; i++) {
    window.scrollTo({ top: Math.round((H * i) / steps), behavior: 'instant' });
    await new Promise((r) => requestAnimationFrame(r));
    await sleep(dwell);
  }
  obs.disconnect(); window.scrollTo(0, 0);

  const meta = new Map();
  for (const el of document.querySelectorAll('body *')) if (ref.has(el)) { const m = ref.get(el); meta.set(m.id, m); }
  const byEl = new Map();
  for (const e of events) { if (!byEl.has(e.el)) byEl.set(e.el, []); byEl.get(e.el).push(e); }

  const rng = (a) => +(Math.max(...a) - Math.min(...a)).toFixed(3);
  const profiles = [...byEl.entries()].map(([id, tr]) => {
    const o = tr.map((x) => x.o), tx = tr.map((x) => x.tf?.[0] ?? 0), ty = tr.map((x) => x.tf?.[1] ?? 0), sc = tr.map((x) => x.tf?.[2] ?? 1);
    const span = tr.length > 1 ? tr[tr.length - 1].t - tr[0].t : 0;
    return { ...(meta.get(id) || { id }), frames: tr.length, spanMs: span,
      dOpacity: rng(o), dX: rng(tx), dY: rng(ty), dScale: rng(sc),
      // classify: long span across whole scroll = scroll-linked; short burst = entrance
      kind: span > 3000 ? 'scroll-linked' : (rng(tx) > 20 && rng(o) < 0.05 ? 'loop/marquee' : 'entrance'),
      curve: tr.slice(0, 60).map((x) => ({ t: x.t - tr[0].t, o: x.o, tf: x.tf })) };
  }).filter((p) => p.frames > 2).sort((a, b) => b.frames - a.frames).slice(0, 40);

  return { libs, totalMutations: events.length, animatedElements: byEl.size, profiles };
};

/* ---------- main ---------- */
const run = async () => {
  await mkdir(outDir, { recursive: true });
  // CONSTRAINT 2: clean profile, no extensions, or you measure your own tooling
  const browser = await chromium.launch({ headless: false, args: ['--disable-extensions'] });

  const perViewport = {};
  for (const w of viewports) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: w < 600 ? 3 : 2,
      isMobile: w < 600, hasTouch: w < 600 }); // CONSTRAINT 5: emulation, not window resize
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(2500);
    perViewport[w] = await page.evaluate(probeTokens);
    console.log(`  tokens @ ${w}px — h1 ${perViewport[w].h1?.size ?? '?'}`);
    await ctx.close();
  }

  // CONSTRAINT 6: fit fluid type across viewports
  const fitFluid = (key) => {
    const pts = viewports.map((w) => [perViewport[w].viewport, parseFloat(perViewport[w][key]?.size)]).filter((p) => p[1]);
    if (pts.length < 2) return null;
    const n = pts.length, sx = pts.reduce((a, p) => a + p[0], 0), sy = pts.reduce((a, p) => a + p[1], 0);
    const sxy = pts.reduce((a, p) => a + p[0] * p[1], 0), sxx = pts.reduce((a, p) => a + p[0] * p[0], 0);
    const m = (n * sxy - sx * sy) / (n * sxx - sx * sx), b = (sy - m * sx) / n;
    const err = Math.max(...pts.map(([x, y]) => Math.abs(m * x + b - y)));
    return { formula: `${b.toFixed(1)}px + ${(m * 100).toFixed(2)}vw`, maxErrorPx: +err.toFixed(2),
      fluid: err < 1.5, samples: pts.map(([x, y]) => ({ viewport: x, size: y })) };
  };

  const widest = viewports[viewports.length - 1];
  const ctx = await browser.newContext({ viewport: { width: widest, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(2500);
  const motion = await page.evaluate(probeMotion, { steps: 40, dwell: 350 });
  console.log(`  motion — ${motion.animatedElements} animated elements from ${motion.totalMutations} mutations`);

  // CONSTRAINT 1: trusted input only. page.hover/page.click go through CDP.
  const interactions = { hover: [], focus: [], clickable: [] };
  const controls = await page.$$('a, button, [role="button"], [role="tab"]');
  const snap = (el) => el.evaluate((n) => { const s = getComputedStyle(n);
    return { bg: s.backgroundColor, color: s.color, border: s.borderColor, transform: s.transform,
             opacity: s.opacity, shadow: s.boxShadow, outline: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}` }; });

  for (const el of controls.slice(0, 30)) {
    try {
      const label = (await el.textContent() || '').trim().slice(0, 30);
      await el.scrollIntoViewIfNeeded();
      const before = await snap(el);
      await el.hover({ timeout: 3000 }); await page.waitForTimeout(450);
      const after = await snap(el);
      const d = Object.fromEntries(Object.entries(after).filter(([k, v]) => v !== before[k]).map(([k, v]) => [k, [before[k], v]]));
      if (Object.keys(d).length) interactions.hover.push({ label, diff: d });

      await el.focus(); await page.waitForTimeout(220);
      const f = await snap(el);
      const fd = Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== before[k]).map(([k, v]) => [k, [before[k], v]]));
      interactions.focus.push({ label, hasVisibleFocus: Object.keys(fd).length > 0, diff: fd });
    } catch {}
  }
  // CONSTRAINT 11
  const noFocus = interactions.focus.filter((f) => !f.hasVisibleFocus).length;
  interactions.focusAudit = { total: interactions.focus.length, withoutVisibleFocus: noFocus,
    warning: noFocus > 0 ? 'Reference lacks visible focus indicators — do NOT reproduce this.' : null };

  await ctx.close();

  // --- type sweep ---
  const typeSweep = [];
  for (const w of sweepWidths) {
    const c = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: 1 });
    const pg = await c.newPage();
    try {
      await pg.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      try { await pg.waitForLoadState('networkidle', { timeout: 10000 }); } catch {}
      await pg.waitForTimeout(400);
      typeSweep.push(await pg.evaluate(() => {
        const g = (sel) => { const e = document.querySelector(sel); if (!e) return null;
          const st = getComputedStyle(e); return { size: parseFloat(st.fontSize), lineHeight: st.lineHeight,
            weight: st.fontWeight, tracking: st.letterSpacing }; };
        return { width: innerWidth, h1: g('h1'), h2: g('h2'), body: g('p') };
      }));
    } catch {}
    await c.close();
  }
  // explicit stepped classification: a repeated size followed by a jump is a step,
  // not a curve through the points
  const classify = (key) => {
    const pts = typeSweep.filter((t) => t[key]).map((t) => ({ w: t.width, size: t[key].size }));
    if (pts.length < 3) return { kind: 'unmeasured', samples: pts };
    const distinct = [...new Set(pts.map((p) => p.size))];
    const steps = [];
    for (let i = 1; i < pts.length; i++) {
      if (pts[i].size !== pts[i - 1].size) steps.push({ between: [pts[i - 1].w, pts[i].w], from: pts[i - 1].size, to: pts[i].size });
    }
    const repeats = pts.some((p, i) => i > 0 && p.size === pts[i - 1].size);
    return { kind: (repeats && distinct.length < pts.length) ? 'stepped' : 'fluid',
             distinctSizes: distinct.length, steps, samples: pts };
  };
  const typeScale = { h1: classify('h1'), h2: classify('h2'), body: classify('body') };
  await browser.close();

  const tokens = { url, viewports: perViewport, typeSweep, typeScale, fluidType: { h1: fitFluid('h1'), h2: fitFluid('h2'), h3: fitFluid('h3') } };
  const gaps = { webgl: motion.libs.canvases > 0 ? `${motion.libs.canvases} canvas element(s) — content not recoverable from DOM` : null,
                 videos: motion.libs.videos.length ? 'video compositing not recoverable — inspect manually' : null };

  // Type is the largest single source of run-to-run variance: builds either detect the
  // stepped scale (score 100) or fit a curve through it (score 0). The failure is in the
  // DERIVATION step, so emit the finished CSS and remove the derivation.
  const emitTypeCss = () => {
    const out = ['/* TYPE-SCALE.css — generated from measurement. Paste as-is. */'];
    for (const key of ['h1', 'h2', 'body']) {
      const c = typeScale[key];
      if (!c || c.kind === 'unmeasured' || !c.samples?.length) { out.push(`/* ${key}: unmeasured */`); continue; }
      const sel = key === 'body' ? 'body, p' : key;
      if (c.kind === 'stepped') {
        // collapse consecutive equal sizes into min-width bands
        const bands = [];
        for (const p of c.samples) {
          const last = bands[bands.length - 1];
          if (last && last.size === p.size) continue;
          bands.push({ from: p.w, size: p.size });
        }
        out.push(`/* ${key}: STEPPED — ${bands.length} bands. Do not fit a curve. */`);
        out.push(`${sel} { font-size: ${bands[0].size}px; }`);
        for (const b of bands.slice(1)) {
          out.push(`@media (min-width: ${b.from}px) { ${sel} { font-size: ${b.size}px; } }`);
        }
      } else {
        const a = c.samples[0], z = c.samples[c.samples.length - 1];
        const slope = (z.size - a.size) / (z.w - a.w);
        const base = +(a.size - slope * a.w).toFixed(2);
        out.push(`/* ${key}: FLUID across ${a.w}-${z.w}px. Outside that range: unmeasured. */`);
        out.push(`${sel} { font-size: clamp(${a.size}px, ${base}px + ${(slope * 100).toFixed(3)}vw, ${z.size}px); }`);
      }
      out.push('');
    }
    return out.join('\n');
  };
  await writeFile(path.join(outDir, 'TYPE-SCALE.css'), emitTypeCss());
  await writeFile(path.join(outDir, 'tokens.json'), JSON.stringify(tokens, null, 2));
  await writeFile(path.join(outDir, 'motion.json'), JSON.stringify(motion, null, 2));
  await writeFile(path.join(outDir, 'interactions.json'), JSON.stringify(interactions, null, 2));
  await writeFile(path.join(outDir, 'gaps.json'), JSON.stringify(gaps, null, 2));

  const t = tokens.fluidType;
  await writeFile(path.join(outDir, 'SPEC.md'), `# Design spec — ${url}

## Type scale (sweep)
${['h1','h2','body'].map((k) => { const c = tokens.typeScale[k]; return c.kind === 'unmeasured' ? `- **${k}**: unmeasured` : `- **${k}**: **${c.kind}** — ${c.samples.map((p) => p.w + ':' + p.size).join('  ')}${c.steps.length ? '\n  - steps at ' + c.steps.map((s) => s.between.join('/') + ' → ' + s.to + 'px').join(', ') : ''}`; }).join('\n')}

## Fluid fit (only valid if kind=fluid)
${['h1','h2','h3'].map((k) => t[k] ? `- **${k}**: \`${t[k].formula}\` (${t[k].fluid ? 'fluid' : 'stepped'}, max error ${t[k].maxErrorPx}px)` : `- **${k}**: not found`).join('\n')}

## Per viewport
${viewports.map((w) => `### ${w}px\n- spacing modes: ${perViewport[w].spacing.slice(0, 6).map((s) => s.value).join(', ')}\n- body: ${perViewport[w].fontSizes[0]?.value} / ${perViewport[w].lineHeights[0]?.value}\n- content edges: ${perViewport[w].grid.leftEdges.slice(0, 3).map((e) => e.x).join(', ')} → ${perViewport[w].grid.rightEdges.slice(0, 3).map((e) => e.x).join(', ')}\n- section padding: ${[...new Set(perViewport[w].sections.map((s) => s.padT))].filter(Boolean).join(', ')}`).join('\n\n')}

## Motion
- library: ${Object.entries(motion.libs).filter(([, v]) => v === true).map(([k]) => k).join(', ') || 'none detected'}
- ${motion.animatedElements} animated elements, ${motion.totalMutations} mutations
${motion.profiles.slice(0, 8).map((p) => `- ${p.kind}: ${p.txt || p.tag} — ${p.spanMs}ms, Δopacity ${p.dOpacity}, Δy ${p.dY}`).join('\n')}

## Interaction states
${interactions.hover.slice(0, 8).map((h) => `- **${h.label}** hover: ${Object.entries(h.diff).map(([k, v]) => `${k} ${v[0]} → ${v[1]}`).join('; ')}`).join('\n')}

**Focus audit:** ${interactions.focusAudit.withoutVisibleFocus}/${interactions.focusAudit.total} controls have no visible focus state. ${interactions.focusAudit.warning ?? ''}

## Not recovered
${Object.entries(gaps).filter(([, v]) => v).map(([k, v]) => `- **${k}**: ${v}`).join('\n') || '- nothing'}
`);

  console.log(`\nWrote spec to ${outDir}/ — read SPEC.md first.`);
};

run().catch((e) => { console.error(e); process.exit(1); });
