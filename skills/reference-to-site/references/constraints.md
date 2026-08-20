# Extraction constraints

Each item below is a failure mode that produces confident, wrong output. All were
found by probing a real Framer marketing site.

## 1. Synthetic clicks do not work

`element.click()` and dispatched `PointerEvent`s silently no-op against Framer Motion
and most modern animation libraries, which require a genuine pointer gesture. Eleven
controls, two independent selector strategies, zero effect — then the first *trusted*
click worked immediately.

Interaction crawling must dispatch through CDP (`page.click()`, `page.hover()`).
It cannot be done from injected JavaScript, which rules out a browser-extension
architecture for this step.

Note the asymmetry: synthetic **hover** events *do* fire and produce real style
changes. Only tap requires trusted input.

## 2. Declared CSS lies about timing

Buttons reported `transition-duration: 0s` while visibly animating over ~400ms,
because the library drives transitions in JavaScript. Any timing value read from a
stylesheet is a claim, not a measurement.

`document.getAnimations()` is equally unreliable — it returns nothing for
rAF-driven libraries. On one probe it returned exactly one animation, and that
animation belonged to the browser extension doing the measuring. Run in a clean
profile with no extensions or you are measuring your own tooling.

## 3. Polling misses almost everything

Sampling computed styles every ~90ms found 4 animated elements. A `MutationObserver`
on `style` and `class` with `subtree: true` found 293, across 2450 mutations.

Entrance animations run 300–600ms then settle, so a poller samples the resting state
and reports nothing happened. Observe at frame rate.

## 4. Page builders emit one DOM tree per breakpoint

Framer ships desktop, tablet, and phone trees simultaneously, hidden with CSS. Naive
extraction tallies all three; naive reimplementation stacks three copies of the footer
and looks like a bug in your code rather than missing information.

Filter to elements with nonzero `getBoundingClientRect()` area.

## 5. A single viewport gives you the wrong type scale

Display type is commonly fluid while body type is locked. On the probe site, H1 ran
34 → 44 → 56px across three widths while body stayed 16/24 at every width. Spacing
behaved differently again — it *stepped* at breakpoints (56 / 60 / 80) rather than
scaling fluidly.

Three viewports minimum, and check each channel separately: type may be fluid while
spacing steps.

## 6. Base-unit inference by divisibility is useless

Asking "what is the largest unit that divides 80% of spacing values" returns 2 on any
real site, because designers nudge values by hand and page builders emit fractional
scaled values. Use frequency modes instead.

## 7. Curve fitting needs to test springs, not just beziers

A spring with slight overshoot and a cubic-bezier without look identical at low sample
rates and are different animations. Fit both model families and report which wins.

## 8. Panels often animate height rather than mounting

On the probe accordion, switching tabs moved 12 elements and resized 2, with zero
elements appearing or vanishing — content is always in the DOM, and height is
animated. Reimplementing that as conditional rendering produces visibly different
behaviour. Always diff appear/vanish separately from move/resize.

## 9. Report what you could not measure

Canvas and WebGL are invisible to all DOM techniques. Hook `getContext` via
`addInitScript` before load to capture shader sources and draw calls where possible.
Where it fails, mark the region `unrecovered: webgl` in the output.

Never emit a guess as a measurement. A gap the builder knows about is recoverable;
a fabricated value is not.

## 10. A derived rule is only valid across the range you sampled

A fitted formula describes the values you measured and nothing else. Extrapolating it past
the sampled range produces confident, wrong output — and the failure is invisible to a check
against the formula's own nominal value.

Concrete failure: a neutral ramp derived as `hsl(30, 3%, L)` reproduced the reference ink
exactly at L=11% (`rgb(29,28,27)`, measured hue 30 deg). The same rule swept down to L=3%
emits `rgb(8,8,7)`, whose **measured** hue is 60 deg, and at L=2% emits `rgb(5,5,5)`, which
has no hue at all. Below roughly L=10%, 3% saturation cannot survive 8-bit sRGB rounding: a
one-channel change swings measured hue by 60 deg.

Emit values only across the range you actually sampled. Outside it, emit `unmeasured` and
say so. Then verify by re-measuring the **rendered** colour, never the nominal one.

## 11. Stepped and fluid type are indistinguishable at three samples

Three widths cannot tell a fluid curve from a stepped scale, and the difference is most of
the fidelity. Fitting `Apx + Bvw` through three points always succeeds — it reproduces those
three samples and is wrong at every width between them.

On the probe site, h1 measured 34px at **both** 390 and 809, jumped to 44px at 811, held to
1199, and jumped to 56px at 1201. That is a stepped scale on page-builder breakpoints. A
`clamp()` fitted through 390/900/1440 hits all three samples and misses everywhere else.

Sample enough widths to see the jumps — at least eight, deliberately placed either side of
likely breakpoints (approximately 810 and 1200 for Framer; check 640/768/1024 for Tailwind
defaults). Then classify explicitly: if consecutive widths repeat a size and then jump, it is
stepped — reproduce the steps, not a curve through them.
