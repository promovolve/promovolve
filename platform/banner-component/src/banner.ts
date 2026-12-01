import type { BannerConfig, DissolveSize, ExpandAnimation, LayoutItem, MotionTarget, Page, PaperFeel, TextureBg, VideoBg } from "./types";
import { DISSOLVE_COLS, PAPER_FEEL, dealTempo } from "./types";
import { fontMain, fontUI } from "./fonts";
import { layoutItemToNode } from "./layout-item";
import type { EntranceBase } from "./motion";
import { applyEntranceStart, applySettledState, applyTargetState, autoFitText, harmonizeAutofit, playEntranceHome, prefersReducedMotion, resolveTargetValues, targetStartSeconds, transitionFor } from "./motion";
import { renderCollapsedItemHtml } from "./render-collapsed";
import {
  buildCloseButton,
  buildExpandWrapper,
  buildNavButton,
  buildOverlay,
} from "./render-overlay";
import { trustedHTML } from "./trusted-html";
import { collectExpandedImageUrls, parseJSON, pickCollapsedLayout, pickExpandedLayout, sheetFitPct, sheetSizeFor } from "./utils";
import { resolveExpandedFonts } from "./font-catalog";
import { createViewableGate, viewableThreshold, type ViewableGate } from "./viewability";
import { isFoldout, openFoldOut, type FoldOutHandle } from "./fold-out";
import { animatePageTurn, collapsedEdge, createInteractivePeel, buildGrainOverlay, dogEarPeelFrame, DOGEAR_PEEL_TRAVEL, PAPER_CSS, PAPER_BACK_BLEND, paperBackBackground, paperBackStock } from "./paper";

// The reader deals its sheets in by default (the kawaraban lifecycle);
// an advertiser can opt out via cfg.entrance = "fade" for a plain fade
// in and out. The legacy expandAnimation field is deliberately ignored:
// creatives saved before 2026-07-17 all carry "fade" from the old
// default and must not be robbed of the deal by it. (Reduced-motion
// overrides to a flat fade at the call sites.)
function resolveExpandEffect(cfg: BannerConfig): ExpandAnimation {
  return cfg.entrance === "fade" ? "fade" : "stack";
}

// The paper illusion's CSS half (the constructor installs the event
// half): no text selection mid-peel, no iOS long-press save-image
// callout, no native image drag ghosts. Interaction is untouched —
// these suppress presentation-layer native behaviors only; every
// pointer event still reaches the component's own gesture code.
const SOLID_SHEET_CSS = `
  * {
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
  }
  img { -webkit-user-drag: none; }
`;

// Effect CSS, motion helpers, and pure utilities live in their own
// modules (expand-effects.ts, motion.ts, utils.ts) so this file
// stays focused on the custom-element lifecycle, render pipeline,
// and overlay machinery. DEFAULT_CONFIG stays here because it's the
// fallback the configData getter reads when an instance has no
// `config` attribute set — tightly coupled to the class's behavior.

const DEFAULT_CONFIG: BannerConfig = {
  layout: "auto",
  font: "sans",
  showTag: true,
  showSub: true,
  paperWeight: "medium",
};

// Minimum viewport height (CSS px) for the expanded reader. The reader
// is a portrait sheet sized off available height — below this, opening
// it hands the user LESS surface than the banner they tapped (landscape
// phones sit at ~320-430). Under the threshold a tap goes DIRECT to the
// advertiser LP instead of expanding; the impression is unaffected, so
// inventory is identical in both modes — only the tap differs. Height,
// not (orientation): the orientation MQ matches every desktop browser,
// and tablets have the height to expand in any orientation. 480 splits
// clean: all landscape phones below, portrait phones (≥640) and tablets
// (≥744) above, and the ~60px mobile URL-bar wobble can't flip anyone.
const MIN_EXPAND_VH = 480;

// The authored resting pose an expanded-reader item's motion is measured
// against — entrances tween home to it, animationTo offsets ride on it.
// Read back off the datasets layoutItemToNode stashed on the node.
function itemBase(item: HTMLElement): EntranceBase {
  return {
    left: Number(item.dataset.baseLeft ?? "0"),
    top: Number(item.dataset.baseTop ?? "0"),
    rotation: Number(item.dataset.baseRotation ?? "0"),
    opacity: Number(item.dataset.baseOpacity ?? "1"),
  };
}

export class ExpandableMagazineBanner extends HTMLElement {
  private _expanded = false;
  private currentPage = 0;
  // Interactive corner-peel (thumb-driven forward turn). Non-null only
  // while a peel gesture is live.
  private _peel: { scrubTo: (t: number) => void; release: (commit: boolean, v0?: number) => void } | null = null;
  // COLLAPSED-view video background, reused across re-renders. The
  // designer rewrites the `pages` attribute on every editing tick and
  // each rewrite rebuilds the shadow DOM — creating a FRESH <video>
  // (with a possibly huge raw upload) per tick leaked a decoder per
  // discarded element and crashed the tab within seconds of dragging.
  // One live element, moved into each new .design-box, keeps exactly
  // one decoder alive and playback position intact. Keyed by the
  // videoBg spec so a real change (new src, new trim) still swaps it.
  private _videoBgCache: { key: string; el: HTMLVideoElement } | null = null;
  private _peelStartX = 0;
  private _peelWidth = 1;
  // Release momentum: smoothed fold-progress velocity (units/sec) and the
  // last sample, so endPeel can throw the page at the speed the thumb was
  // moving and let a fast flick commit even short of the distance line.
  private _peelVel = 0;
  private _peelLastP = 0;
  private _peelLastMs = 0;
  private readonly handleKeyDown: (e: KeyboardEvent) => void;
  // Guards against double-firing the preload when the banner is
  // scrolled out and back in, or when attributes thrash.
  private _preloadFired = false;
  private _preloadObserver: IntersectionObserver | null = null;
  // One-shot re-render for banners first rendered inside display:none
  // (container-query units stick at viewport fallback otherwise).
  private _hiddenRenderRO: ResizeObserver | null = null;
  // Same idempotency pattern for the impression beacon — once fired
  // for a given mount, never re-fire even if attributes change or the
  // banner scrolls out and back in.
  private _impressionFired = false;
  private _impressionObserver: IntersectionObserver | null = null;
  // The MRC 1-continuous-second clock (viewability.ts) and the tab
  // visibility listener feeding it. Live only until the impression fires.
  private _impressionGate: ViewableGate | null = null;
  private _onImpressionVisibility: (() => void) | null = null;
  // One-shot ≥50% viewability latch for the collapsed item animations —
  // same threshold as the impression gate, so motion greets the reader
  // instead of playing off-screen on render. Latched per mount: once
  // viewable, later re-renders play at render time (the banner is
  // already on screen).
  private _viewablePromise: Promise<void> | null = null;
  private _viewableObserver: IntersectionObserver | null = null;
  // One-shot on-view teaser peel: a transient corner-lift hint played
  // when the collapsed banner first becomes viewable, advertising that
  // the ad can be dog-eared. Purely visual — it settles back and never
  // sets fold state or pins (that stays a deliberate user gesture).
  private _teaserPlayed = false;
  // Expanded-reader tease budget: at most ONE corner-peel demonstration
  // per magazine-open, shared across all pages and both input paths
  // (touch top-sheet tease + hover tease). Per-page teasing played the
  // flap on every swipe, which read as nagging rather than a hint —
  // the static dashed crease carries the affordance after the one play.
  // Reset in _expand() so each reading session gets its single hint.
  private _overlayTeasePlayed = false;
  /** Check-and-consume the per-open tease budget. Returns true exactly
    * once per magazine-open; passed into buildDogEar as the gate. */
  private consumeOverlayTease = (): boolean => {
    if (this._overlayTeasePlayed) return false;
    this._overlayTeasePlayed = true;
    return true;
  };
  // Dog-ear handles for every page in the current render. Used by the
  // host-level fold/unfold listener to broadcast visual state across
  // all pages so folding one page folds every page (the pin is on the
  // creative, not a specific page index).
  private _dogEars: DogEarHandle[] = [];
  // Live Fold-out (gatefold) delivery: the fold handle and the banner-side
  // teardown (onClosed). Non-null from open until the fly-back lands.
  private _foldOut: { handle: FoldOutHandle; finish: () => void } | null = null;
  // Idempotency for the click beacon. A user that expands → closes →
  // expands again would re-fire the same signed click-url (same `rid`)
  // and get 409 from the server's duplicate check. Track per-mount so
  // the beacon only goes out for the first expansion of this serve.
  private _clickFired = false;
  private _slotFadeTimer: number | undefined; // clears the slot ad's fade-in (fadeSlotAd)
  // Rotation-letterbox guard (delivery only). During an orientation
  // change the browser paints the not-yet-laid-out region with the
  // DOCUMENT's root background — the publisher's page color, usually
  // white — and no overlay geometry can reach it: it lies outside the
  // page's paint entirely, so even an "infinitely" tall backdrop still
  // flashes white bands. Most visible since the rotate-out auto-close:
  // the reader is dark edge-to-edge, the phone tilts, white letterbox
  // bands appear exactly where the backdrop "should" be. While the
  // reader is open we latch the root background to the scrim tone so
  // the letterbox fills dark; restored on every close path (_collapse)
  // and on disconnect (SPA remounts mid-read).
  private _rootBgRestore: (() => void) | null = null;
  private latchRootBg(color: string): void {
    if (this._rootBgRestore) return;
    const root = document.documentElement;
    const prev = root.style.getPropertyValue("background-color");
    const prevPriority = root.style.getPropertyPriority("background-color");
    root.style.setProperty("background-color", color);
    this._rootBgRestore = () => {
      this._rootBgRestore = null;
      if (prev) root.style.setProperty("background-color", prev, prevPriority);
      else root.style.removeProperty("background-color");
    };
  }
  // Removes the window/visualViewport resize listeners the mobile
  // sheet-stack installs to keep page heights pinned to the measured
  // reader height. Set on expand (mobile), called on collapse.
  // Page index the reader currently sees, as opposed to currentPage
  // (the target). Lets updatePages know which page a navigation came
  // FROM so the paper page-turn can animate between the two. null =
  // overlay just (re)built, nothing displayed yet → no turn.
  private _displayedPage: number | null = null;
  // Captured once per expand; the page-turn falls back to the plain
  // cross-fade when the user prefers reduced motion.
  private _reducedMotion = false;
  // Finish-now handle for an in-flight page turn. Called before
  // starting the next turn so spamming next/prev can't stack
  // half-finished animations.
  private _finishTurn: (() => void) | null = null;
  // Page indices whose item choreography has ALREADY played, this read.
  // The reader is paper: a page's motion is the moment it OPENS, and a
  // page opens once. Flipping BACK to a page (or forward again past one
  // you turned back from) is navigation, not a re-open — those pages
  // show their settled end pose instead of replaying copy the reader
  // has already read. Cleared with the overlay in renderOverlay, so a
  // fresh expand is a fresh read.
  private _playedPages = new Set<number>();

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.handleKeyDown = (e) => this.onKeyDown(e);
    // The creative must read as ONE sheet of paper, not a collection of
    // DOM parts. Suppress the NATIVE behaviors that decompose it
    // mid-gesture — native image ghost-drags (desktop) and long-press
    // context menus (Android; iOS's save-image callout is killed by
    // -webkit-touch-callout in SOLID_SHEET_CSS). Pointer events are
    // untouched: the peel/dog-ear/tap gestures keep the full stream —
    // in fact they gain reliability, since a native image-drag used to
    // steal the stream mid-peel. Desktop right-click stays usable
    // (touch-originated menus only). Listeners live on the shadow ROOT,
    // so innerHTML re-renders never shed them.
    this.shadowRoot?.addEventListener("dragstart", (e) => e.preventDefault());
    this.shadowRoot?.addEventListener(
      "pointerdown",
      (e) => { this._lastPointerWasTouch = (e as PointerEvent).pointerType === "touch"; },
      true,
    );
    this.shadowRoot?.addEventListener("contextmenu", (e) => {
      if (this._lastPointerWasTouch) e.preventDefault();
    });
  }

  private _lastPointerWasTouch = false;

  static get observedAttributes(): string[] {
    return ["pages", "width", "height", "config", "collapsed-page-index", "mode", "force-mobile", "preview-frame", "imp-url"];
  }

  private get editMode(): boolean {
    return this.getAttribute("mode") === "edit";
  }

  private get collapsedPageIdx(): number {
    // Attribute wins (designer canvas / preview), so editor surfaces
    // can force a specific cover. Production never sets it — the
    // bootstrap leaves it off, so we fall back to `config.coverPageIdx`
    // (author's pick at design time) and finally to 0.
    const attr = this.getAttribute("collapsed-page-index");
    if (attr !== null) {
      const n = parseInt(attr, 10);
      return Number.isFinite(n) ? n : 0;
    }
    const cfgIdx = this.configData.coverPageIdx;
    return typeof cfgIdx === "number" && Number.isFinite(cfgIdx) ? cfgIdx : 0;
  }

  /** True when the corner should be rendered. Default-on; the bootstrap
    * explicitly opts OUT by setting `data-can-fold="false"` on serves
    * where the campaign isn't dog-ear-enabled. This keeps the corner
    * visible in the designer canvas (mode="edit"), the designer's
    * preview modal (any device size), and any legacy ad-tag flow that
    * mounts the banner without bootstrap context — i.e., everywhere
    * the pre-dogear `main` showed it. Only real publisher serves on
    * non-CPF campaigns suppress it.
    */
  private get canFold(): boolean {
    return this.getAttribute("data-can-fold") !== "false";
  }

  /** Page index (0-based) that was originally folded by the reader on
    * a prior visit and is being honored by the server this serve. -1
    * when no pin is honored — corners render in the unfolded state.
    */
  private get pinnedPageIdx(): number {
    const raw = this.getAttribute("data-pinned-page");
    if (raw === null) return -1;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? n : -1;
  }

  private get pagesData(): Page[] {
    const attr = this.getAttribute("pages");
    if (attr) {
      try {
        const parsed = JSON.parse(attr) as unknown;
        return Array.isArray(parsed) ? (parsed as Page[]) : [];
      } catch {
        // fall through
      }
    }
    return [];
  }

  private get configData(): BannerConfig {
    const attr = this.getAttribute("config");
    if (attr) {
      try {
        const parsed = JSON.parse(attr) as Partial<BannerConfig>;
        return { ...DEFAULT_CONFIG, ...parsed };
      } catch {
        // fall through
      }
    }
    return { ...DEFAULT_CONFIG };
  }

  connectedCallback(): void {
    // A clicked reader button (close, page arrows) holds focus inside our
    // shadow root, so the host matches the page's :focus — and block themes
    // ring it (WordPress: `:where(.wp-site-blocks :focus){outline-style:solid}`
    // in the text colour), a black box around the slot while the ad fades.
    // That ring frames the slot, not the focused button, which keeps its own
    // focus ring. Inline !important (CSSOM, so strict-CSP safe) beats any
    // page rule.
    this.style.setProperty("outline", "none", "important");
    // Per-creative dog-ear sync — folding any one page should fold
    // every page of the same creative (the pin is for the creative,
    // not a specific page). The dog-ear click handlers only dispatch
    // events; this listener does the actual visual application across
    // all pages and updates the host attribute so a re-render after
    // close → reopen mounts in the right state.
    this.addEventListener("dogear-fold", this.onDogearFold);
    this.addEventListener("dogear-unfold", this.onDogearUnfold);
    if (this.pagesData.length > 0) this.render();
    this.scheduleExpandedPreload();
    this.scheduleImpressionFire();
  }

  attributeChangedCallback(): void {
    if (this.isConnected && this.pagesData.length > 0) this.render();
    this.scheduleExpandedPreload();
    this.scheduleImpressionFire();
  }

  disconnectedCallback(): void {
    // SPA unmount mid-foldout: stop its rAF/resize/timers and drop the root.
    // Silent — no collapse event for a teardown nobody performed.
    this._teardownFoldOut();
    this._rootBgRestore?.();
    this.teardownVideoBg();
    window.removeEventListener("keydown", this.handleKeyDown);
    this.removeEventListener("dogear-fold", this.onDogearFold);
    this.removeEventListener("dogear-unfold", this.onDogearUnfold);
    this._preloadObserver?.disconnect();
    this._preloadObserver = null;
    this.stopImpressionWatch();
    // An unresolved viewability latch dies with its observer; re-arm it so
    // a remount (SPA navigation) can still resolve — the teaser hangs off it.
    if (this._viewableObserver) this._viewablePromise = null;
    this._viewableObserver?.disconnect();
    this._viewableObserver = null;
    this._hiddenRenderRO?.disconnect();
    this._hiddenRenderRO = null;
  }

  private readonly onDogearFold = (e: Event): void => {
    const detail = (e as CustomEvent<{ page?: number }>).detail;
    const page = typeof detail?.page === "number" ? detail.page : 0;
    // Semantic fold state is creative-wide (dataset.folded on every
    // corner — the click toggle reads it), but the VISUAL is one fold at
    // a time, on the top sheet of the pile: rendering the whole pile
    // folded nests the punched corners into a see-through cascade. The
    // reader is the same stacked-sheet model on every device now, so
    // currentPage is always the in-view page.
    const foldIdx = this.currentPage;
    for (const de of this._dogEars) {
      de.wrap.dataset.folded = "1";
      if (de.pageIndex === foldIdx) de.applyFolded();
      else de.applyUnfolded();
    }
    this.setAttribute("data-pinned-page", String(page));
    // Toggle the collapsed view's static dog-ear corner so folding in
    // the expanded reader is visible behind the overlay (and remains
    // visible after the user closes back to collapsed).
    this.shadowRoot?.querySelector<HTMLElement>(".banner")?.classList.add("folded");
  };

  private readonly onDogearUnfold = (): void => {
    for (const de of this._dogEars) {
      de.applyUnfolded();
      de.wrap.dataset.folded = "0";
    }
    this.removeAttribute("data-pinned-page");
    this.shadowRoot?.querySelector<HTMLElement>(".banner")?.classList.remove("folded");
  };

  /**
   * Warm the browser cache for every image used across the expanded
   * pages, so clicking to expand shows all pages populated instead of
   * images popping in as they download. One-shot: fires the first
   * time the banner is ≥25% visible and then disconnects.
   *
   * Fires via `new Image()` at default priority — small post-
   * compression sizes (~200-400KB typical) make this an acceptable
   * tax on the publisher page. Skipped entirely in edit mode (the
   * designer already shows the canvas eagerly) and in preview-frame
   * mode (the designer's preview modal handles its own load timing).
   */
  private scheduleExpandedPreload(): void {
    if (this._preloadFired || this._preloadObserver) return;
    if (this.editMode) return;
    if (this.getAttribute("preview-frame") === "1") return;
    if (typeof IntersectionObserver !== "function") {
      // Very old browsers — fall back to immediate preload rather than
      // no preload. Publisher-page cost is slightly higher; accepted
      // for a vanishing fraction of traffic.
      this.firePreload();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        if (entry.intersectionRatio < 0.25) continue;
        this.firePreload();
        observer.disconnect();
        this._preloadObserver = null;
        return;
      }
    }, { threshold: [0.25] });
    observer.observe(this);
    this._preloadObserver = observer;
  }

  private firePreload(): void {
    if (this._preloadFired) return;
    this._preloadFired = true;
    const urls = collectExpandedImageUrls(this.pagesData);
    for (const url of urls) {
      // Assignment to .src triggers the HTTP request. No DOM insert
      // needed — the browser image cache is populated purely via the
      // loader. Rejections and 404s are silently ignored; the real
      // <img> at expand time would surface any issue.
      const img = new Image();
      img.decoding = "async";
      img.src = url;
    }
    this.preloadExpandedFonts();
  }

  /**
   * Register self-hosted web fonts for the expanded view, warmed during
   * the same one-shot preload as images so the exact brand face is ready
   * by the time the reader clicks to expand. Uses the FontFace API:
   * `document.fonts.add()` makes the face available across the Shadow
   * DOM boundary (a <style> @font-face inside the shadow root would NOT
   * apply to text rendered in the document), and `.load()` IS the
   * preload — no separate fetch needed.
   *
   * Fonts are only ever allow-listed Google families self-hosted on our
   * own CDN (see font-catalog.ts); the collapsed view never loads them.
   * The CSS font stack always carries a system fallback
   * (e.g. "Montserrat, sans-serif"), so if the face fails to load the
   * text still renders cleanly — this is pure enhancement.
   */
  private preloadExpandedFonts(): void {
    if (typeof document === "undefined" || !document.fonts || typeof FontFace !== "function") return;
    const faces = resolveExpandedFonts(this.pagesData);
    const loads: Promise<unknown>[] = [];
    for (const f of faces) {
      try {
        const weight = String(f.weight);
        // Skip if this family+weight is already registered (another banner
        // on the page, or a prior mount). Keyed on weight too, since we now
        // self-host per-weight faces of the same family. Still wait for it
        // if it's mid-load: the refit below must see its metrics.
        let already: FontFace | undefined;
        document.fonts.forEach((ff) => { if (ff.family === f.family && ff.weight === weight) already = ff; });
        if (already) {
          if (already.status === "loading") loads.push(already.loaded.catch(() => {}));
          continue;
        }
        const face = new FontFace(f.family, `url(${f.url}) format("woff2")`, { display: "swap", weight });
        // load() returns a promise; add() on resolve. Failures (404 for a
        // family not yet provisioned, network error) are swallowed — the
        // system fallback in the CSS stack covers it.
        loads.push(face.load().then((loaded) => { document.fonts.add(loaded); }).catch(() => {}));
      } catch {
        // FontFace constructor can throw on a malformed family — ignore.
      }
    }
    // These faces also style the COLLAPSED ad (same family in its stack),
    // which was fitted against the fallback font. Once they land, fit it
    // again, or text that fit before the swap overflows and clips (GH #511).
    // Only the collapsed .design-box: the reader fits (and harmonizes
    // across pages) when it opens.
    if (loads.length) {
      void Promise.all(loads).then(() => {
        this.shadowRoot?.querySelectorAll<HTMLElement>('.design-box [data-autofit="1"]').forEach(autoFitText);
      });
    }
  }

  /** Fire the impression beacon (1×1 tracking pixel) once the banner is
    * viewable by the MRC display standard (viewability.ts): 50% of its
    * pixels on screen — 30% for ads of 970×250 and bigger — on a visible
    * tab for one continuous second. A click counts at once (see
    * wireCollapsedClick). So we don't bill the advertiser for an ad the
    * reader scrolled straight past. One-shot per mount; the
    * `_impressionFired` flag prevents re-fire on scroll-out/scroll-in,
    * attribute thrash, or any later render.
    *
    * Skipped in edit/preview modes (the designer doesn't bill) and
    * when no `imp-url` was provided (defensive — bootstrap always
    * sets one for served winners).
    */
  private scheduleImpressionFire(): void {
    if (this._impressionFired || this._impressionObserver) return;
    if (this.editMode) return;
    if (this.getAttribute("preview-frame") === "1") return;
    const impUrl = this.getAttribute("imp-url");
    if (!impUrl) return;
    // The dog-ear teaser stays instant: it greets the reader the moment
    // the banner is 50% on screen, without waiting out the viewability
    // second. (playTeaserPeel is one-shot per mount.)
    void this.whenViewable().then(() => this.playTeaserPeel());
    if (typeof IntersectionObserver !== "function") {
      // Old browsers — fall through to immediate fire. Same trade-off
      // as preload: small accuracy loss for a tiny share of traffic.
      this.fireImpression(impUrl);
      return;
    }
    const tabVisible = (): boolean => document.visibilityState !== "hidden";
    const gate = createViewableGate(() => this.fireImpression(impUrl), tabVisible());
    const onVisibility = (): void => gate.setTabVisible(tabVisible());
    document.addEventListener("visibilitychange", onVisibility);
    // Both thresholds, so the callback runs when the visible share
    // crosses either; which one applies depends on the ad's rendered size.
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const r = entry.boundingClientRect;
        gate.setInView(entry.isIntersecting && entry.intersectionRatio >= viewableThreshold(r.width, r.height));
      }
    }, { threshold: [0.3, 0.5] });
    observer.observe(this);
    this._impressionObserver = observer;
    this._impressionGate = gate;
    this._onImpressionVisibility = onVisibility;
  }

  /** Tear down the viewability watch (after the impression fires, or on
    * unmount before it does — a remount starts a fresh clock). */
  private stopImpressionWatch(): void {
    this._impressionGate?.dispose();
    this._impressionGate = null;
    this._impressionObserver?.disconnect();
    this._impressionObserver = null;
    if (this._onImpressionVisibility) {
      document.removeEventListener("visibilitychange", this._onImpressionVisibility);
      this._onImpressionVisibility = null;
    }
  }

  /** Resolves the first time the banner is ≥50% visible — the same
    * IAB-style threshold the impression gate uses, kept as a separate
    * observer because the impression one is gated on `imp-url` and
    * edit/preview modes, while this latch must work for any served or
    * demoed banner. One-shot per mount: the promise is cached, so
    * post-viewability re-renders resolve immediately. Browsers without
    * IntersectionObserver resolve at once (same accepted trade-off as
    * the preload/impression fallbacks). */
  private whenViewable(): Promise<void> {
    if (this._viewablePromise) return this._viewablePromise;
    if (typeof IntersectionObserver !== "function") {
      this._viewablePromise = Promise.resolve();
      return this._viewablePromise;
    }
    this._viewablePromise = new Promise((resolve) => {
      const observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting || entry.intersectionRatio < 0.5) continue;
          observer.disconnect();
          this._viewableObserver = null;
          resolve();
          return;
        }
      }, { threshold: [0.5] });
      observer.observe(this);
      this._viewableObserver = observer;
    });
    return this._viewablePromise;
  }

  private fireImpression(impUrl: string): void {
    if (this._impressionFired) return;
    this._impressionFired = true;
    this.stopImpressionWatch();
    // 1×1 image beacon — survives adblockers better than fetch and
    // doesn't compete with banner asset loads at default priority.
    const pixel = new Image();
    pixel.src = impUrl;
    // Tell the bootstrap (outside the shadow root) that THIS is the
    // billed impression moment, so it can record it for frequency
    // capping (docs/design/FREQUENCY_CAPPING.md). Presentation stays
    // here; storage and policy live in the bootstrap, like dog-ears.
    this.dispatchEvent(new CustomEvent("impression", { bubbles: true, composed: true }));
  }

  /** One-shot teaser peel on the collapsed banner: lift the dog-ear
    * corner a shade, then settle it back. A hint that the ad folds, not
    * a fold — it sets no fold state, emits no `dogear-fold`, and never
    * pins. Skipped when the corner is disabled (`canFold` false), when
    * the serve is already pin-folded, in the designer CANVAS (edit
    * mode), and under `prefers-reduced-motion`. Plays once per trigger
    * (`_teaserPlayed` guard). In delivery it fires on the viewability
    * impression; in framed previews (designer modal + publisher
    * approval) it's replayed on each close→collapse so the in-frame
    * 300x250 ad demonstrates the fold exactly like the delivered ad. */
  private playTeaserPeel(): void {
    if (this._teaserPlayed) return;
    if (!this.canFold || this.editMode) return;
    if (this.pinnedPageIdx >= 0) return; // already dog-eared (honored pin)
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    const banner = this.shadowRoot?.querySelector<HTMLElement>(".banner");
    const box = this.shadowRoot?.querySelector<HTMLElement>(".design-box");
    if (!banner || !box) return;
    this._teaserPlayed = true;
    const rtl = resolveReadingRtl(this.configData, this.pagesData);

    // Identical engine to the reader's peelTease (buildDogEar): dogEarPeelFrame
    // per frame drives keptClip on the lifting sheet (the design box) plus
    // cutClip + flapTransform on a paper flap carrying the rotated back.
    // Constants match the reader — peak 0.09, 480ms up / 320ms hold / 400ms
    // down — so the collapsed teaser reads exactly like the page-turn peel.
    const flap = document.createElement("div");
    flap.className = "paper-flap";
    flap.appendChild(buildGrainOverlay());
    // Beside the box in its frame, so the flap's inset:0 is the creative,
    // not the slot (GH #526).
    (box.parentElement ?? banner).appendChild(flap);

    let raf = 0;
    const render = (t: number): void => {
      const r = box.getBoundingClientRect();
      const ff = dogEarPeelFrame(t, r.width || 1, r.height || 1, rtl);
      box.style.clipPath = ff.keptClip ?? "";
      box.style.setProperty("-webkit-clip-path", ff.keptClip ?? "");
      if (ff.cutClip) {
        flap.style.display = "block";
        flap.style.clipPath = ff.cutClip;
        flap.style.transform = ff.flapTransform;
      } else {
        flap.style.display = "none";
      }
    };
    const ease = (u: number): number => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
    const tween = (from: number, to: number, dur: number, onDone?: () => void): void => {
      const start = performance.now();
      const step = (now: number): void => {
        const u = Math.min(1, (now - start) / dur);
        render(from + (to - from) * ease(u));
        if (u < 1) raf = requestAnimationFrame(step);
        else onDone?.();
      };
      raf = requestAnimationFrame(step);
    };
    const clear = (): void => {
      cancelAnimationFrame(raf);
      box.style.clipPath = "";
      box.style.removeProperty("-webkit-clip-path");
      flap.remove();
    };
    // Peak peel depth. The reader uses 0.09, but that's keyed to the SHORT
    // side, so on a 728x90 leaderboard (90px short side) it's only a ~14px
    // nick. Lift the peak on short/wide slots so the fold reads — targeting a
    // minimum absolute peel leg — capped so it stays a teaser. Near-square /
    // portrait slots (short side >= ~210px) keep ~0.09, matching the reader.
    const r0 = box.getBoundingClientRect();
    const shortSide = Math.min(r0.width, r0.height) || 1;
    const MIN_PEEL_LEG_PX = 32;
    const peak = Math.min(0.3, Math.max(0.09, MIN_PEEL_LEG_PX / (shortSide * DOGEAR_PEEL_TRAVEL)));

    // peel up → hold a beat → lay back down → clean up
    tween(0, peak, 480, () => {
      window.setTimeout(() => tween(peak, 0, 400, clear), 320);
    });
  }

  // ─── Navigation ───

  private onKeyDown(e: KeyboardEvent): void {
    if (!this._expanded) return;
    if (e.key === "Escape") this._collapse();
    if (this._foldOut) return; // one poster: no page keys
    // RTL reading: the forward direction is to the LEFT, so the arrows
    // map the opposite way (← advances, → goes back).
    const rtl = resolveReadingRtl(this.configData, this.pagesData);
    if (e.key === "ArrowRight") {
      if (rtl) this.prev();
      else this.next();
    }
    if (e.key === "ArrowLeft") {
      if (rtl) this.next();
      else this.prev();
    }
  }

  private _teardownFoldOut(): void {
    if (!this._foldOut) return;
    this._foldOut.handle.destroy();
    this._foldOut = null;
    this._expanded = false;
    this._dogEars = [];
    this.shadowRoot?.querySelector(".foldout-root")?.remove();
    this.shadowRoot?.querySelector<HTMLElement>(".banner")?.style.removeProperty("opacity");
  }

  private _expand(): void {
    // A Fold-out fly-back still in flight from the last open: land it now,
    // before _expanded flips (finish reads it to know who closed).
    if (this._foldOut) {
      this._foldOut.handle.destroy();
      this._foldOut.finish();
    }
    this._expanded = true;
    this.currentPage = 0;
    this._overlayTeasePlayed = false; // fresh open → one tease available
    window.addEventListener("keydown", this.handleKeyDown);
    if (isFoldout(this.configData)) {
      this.openFoldout();
      return;
    }
    // Defensive: nuke any lingering overlays from a prior expansion whose
    // close animation didn't finish (animationend can be flaky on iOS
    // Safari when the animation runs off-screen because the user scrolled
    // to the end before auto-collapse). Without this, a new overlay
    // mounts next to a half-dead one and inherits its scrolled-to-bottom
    // visual state — the "reopens above viewport" symptom.
    this.shadowRoot?.querySelectorAll(".overlay").forEach((el) => el.remove());
    this.renderOverlay();
    // The slot ad lifts out with the reader: it fades away over the open
    // animation, as the Fold-out's cover does, so a slot wider than the
    // sheet (970x250, 728x90) never shows through beside it — and in framed
    // previews the dog-ear punch looks through to one clean backdrop.
    this.fadeSlotAd(false);
    // Resolve the CTA URL (the `landing-url` attribute) so bootstrap-side
    // prefetch can warm the exact URL the eventual tap will navigate to.
    // Cache-hit on the prefetched HTML requires byte identity, so this must
    // agree with the in-overlay handler's ctaHref below.
    const ctaUrl = this.resolveCtaUrl();
    if (typeof performance !== "undefined" && performance.mark) {
      performance.mark("pv:overlay-open");
    }
    this.dispatchEvent(new CustomEvent("magazine-expand", {
      bubbles:  true,
      composed: true,
      detail:   {
        ctaUrl,
        pageIndex:  0,
        totalPages: this.pagesData.length,
      },
    }));
    this.dispatchPageChanged();
  }

  /** Fold-out (gatefold) delivery: the poster lifts out of the slot and unfolds
    * downward (fold-out.ts). Replaces renderOverlay for format "foldout": no
    * reader overlay, no page events, no framed hide timer — the collapsed
    * frame crossfades into the folded cover instead (onLift). */
  private openFoldout(): void {
    const sr = this.shadowRoot;
    if (!sr) return;
    const cfg = this.configData;
    const pages = this.pagesData;
    // The poster is the portrait master, resolved exactly as the reader does.
    const page = expandedPage(pages[0]);
    const framed = this.getAttribute("preview-frame") === "1";
    const rtl = resolveReadingRtl(cfg, pages);
    const reducedMotion = prefersReducedMotion();
    const collapsed = (): HTMLElement | null => sr.querySelector<HTMLElement>(".banner");
    const root = document.createElement("div");
    root.className = "foldout-root";
    // Same paper-back stock resolution as the reader (see renderOverlay).
    const backStock = paperBackStock(cfg.paperBackColor, page?.bg);
    if (backStock) root.style.setProperty("--paper-back-color", backStock);
    sr.appendChild(root);
    if (!framed) {
      promoteToTopLayer(root);
      this.closeOnRotateOut(root);
    }
    let teaseOff: AbortController | null = null;
    const dropDogEars = (): void => {
      teaseOff?.abort();
      teaseOff = null;
      for (const de of this._dogEars) {
        de.applyUnfolded(); // clear the face's punch clip with its flap
        de.wrap.remove();
      }
      this._dogEars = [];
    };
    let played = false;
    // One collapse signal on every close path (pill, backdrop, drag,
    // Escape, rotate-out): delivery reports it the moment the close
    // commits; framed previews once the fly-back has landed (finish).
    let committed = false;
    const commit = (): void => {
      if (committed) return;
      committed = true;
      // _collapse's bookkeeping, for closes that start inside the fold-out
      this._expanded = false;
      window.removeEventListener("keydown", this.handleKeyDown);
      if (!framed) this.dispatchEvent(new CustomEvent("magazine-collapse", { bubbles: true, composed: true }));
    };
    const finish = (): void => {
      if (this._foldOut?.finish !== finish) return;
      this._foldOut = null;
      commit(); // instant close (destroy) never committed in the module
      dropDogEars();
      root.remove();
      const c = collapsed();
      if (c) c.style.opacity = "";
      if (framed) this.dispatchEvent(new CustomEvent("magazine-collapse", { bubbles: true, composed: true }));
      // Same as the reader's close (restoreCollapsed in _collapse): a
      // keep-frame preview replays the corner teaser on the ad it returned
      // to (GH #533). Skipped if a re-open landed us here (_expand).
      if (framed && this.getAttribute("keep-frame") === "1") {
        this._teaserPlayed = false;
        requestAnimationFrame(() => {
          if (!this._expanded) this.playTeaserPeel();
        });
      }
    };
    const handle = openFoldOut({
      root,
      framed,
      face: () => this.buildStage(page, cfg, { video: false }),
      fitPct: sheetFitPct(this.isMobileReader()),
      // same lighting as the reader's flap, flattened to a soft sheen
      backBackground: paperBackBackground(
        "linear-gradient(315deg, rgba(0,0,0,0.10), rgba(255,255,255,0.18) 50%, rgba(0,0,0,0.06))",
      ),
      closeLabel: pickCloseLabel(pages),
      rtl,
      bottomClose: !this.isMobileReader(),
      fade: cfg.entrance === "fade",
      cols: DISSOLVE_COLS[cfg.dissolveSize as DissolveSize] ?? DISSOLVE_COLS.medium,
      tempo: dealTempo(cfg),
      reducedMotion,
      onLift: (t) => {
        const c = collapsed();
        if (c) c.style.opacity = String(1 - t);
      },
      onTap: () => this.fireCta(),
      onOpened: (face) => {
        if (this.canFold) {
          const dogEarSize = framed ? "7cqmin" : "12cqmin";
          // The fold punches the WHOLE poster, as the reader punches its
          // whole page box: the poster's outline and shadow belong to the
          // sheet, so a hole cut in the top face alone left them drawing the
          // missing corner (GH #540). Pointer hover then also covers the
          // whole poster, not just the top panel (GH #536). The corner sits
          // on the poster too, so its size and the teaser's are measured from
          // the whole sheet, as the reader's are, not the top third (GH #543).
          const sheetBox = face.closest<HTMLElement>(".foldout") ?? face;
          const de = buildDogEar(
            sheetBox, dogEarSize, this, 0, this.pinnedPageIdx >= 0, page?.bg, rtl, true, this.consumeOverlayTease,
          );
          sheetBox.appendChild(de.wrap);
          this._dogEars.push(de);
          // Touch has no hover: play the teaser 350ms after the poster
          // opens, as applyStackLayout does for the reader's top page.
          if (!reducedMotion && this.pinnedPageIdx < 0 && !window.matchMedia("(hover: hover)").matches) {
            teaseOff = new AbortController();
            const t = window.setTimeout(() => de.peelTease(), 350);
            teaseOff.signal.addEventListener("abort", () => window.clearTimeout(t));
          }
        }
        // Entrances play once the unfold lands, across all three copies.
        if (played) return;
        played = true;
        root.querySelectorAll<HTMLElement>("[data-animation-from],[data-animation-to]")
          .forEach((item) => this.playItemAnimation(item));
      },
      onFoldStart: dropDogEars,
      onCloseCommit: commit,
      onClosed: finish,
    });
    this._foldOut = { handle, finish };
    // Shrink-to-fit clamp, same contract as the reader overlay's post-render
    // pass: without it the faces clip any copy taller than its box.
    requestAnimationFrame(() => root.querySelectorAll<HTMLElement>('[data-autofit="1"]').forEach(autoFitText));
    // Hold entrances at their start pose through the unfold, so the reveal
    // never shows resting items that jump backwards when they play.
    if (!reducedMotion) this.poseItemAnimationsAtStart(root);
    if (typeof performance !== "undefined" && performance.mark) {
      performance.mark("pv:overlay-open");
    }
    this.dispatchEvent(new CustomEvent("magazine-expand", {
      bubbles:  true,
      composed: true,
      detail:   { ctaUrl: this.resolveCtaUrl(), pageIndex: 0, totalPages: 1, format: "foldout" },
    }));
  }

  /** Close-on-rotate-out (delivery only) — see the comment at the reader's
    * call site in renderOverlay. Watches until `el` leaves the DOM. */
  private closeOnRotateOut(el: HTMLElement): void {
    const phoneLandscapeMq = window.matchMedia(
      "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)",
    );
    const onRotateOut = (): void => {
      if (!el.isConnected) {
        // Closed — this listener is the only reference left;
        // drop it so rotations after collapse touch nothing.
        phoneLandscapeMq.removeEventListener("change", onRotateOut);
        return;
      }
      if (phoneLandscapeMq.matches) {
        phoneLandscapeMq.removeEventListener("change", onRotateOut);
        this._collapse(true);
      }
    };
    phoneLandscapeMq.addEventListener("change", onRotateOut);
  }

  /** Returns the URL the CTA will open: the `landing-url` attribute (the
    * campaign's landing page). The bootstrap consumes this via the
    * `magazine-expand` event detail to inject prefetch hints whose href
    * matches the eventual navigation exactly. Returns "" when no
    * landing-url is set (defensive — bootstrap will skip injection).
    */
  private resolveCtaUrl(): string {
    return this.getAttribute("landing-url") ?? "";
  }

  private dispatchPageChanged(): void {
    this.dispatchEvent(new CustomEvent("magazine-page-changed", {
      bubbles:  true,
      composed: true,
      detail:   {
        pageIndex:  this.currentPage,
        totalPages: this.pagesData.length,
      },
    }));
  }

  private _collapse(instant = false): void {
    this._expanded = false;
    // The reader is exiting — hand the rotation letterbox back to the
    // publisher's own background before the site becomes visible.
    this._rootBgRestore?.();
    window.removeEventListener("keydown", this.handleKeyDown);
    const framed = this.getAttribute("preview-frame") === "1";
    const foldOut = this._foldOut;
    if (foldOut) {
      if (instant) {
        foldOut.handle.destroy();
        foldOut.finish();
      } else {
        foldOut.handle.close(); // → onCloseCommit reports it
      }
      return;
    }
    const overlay = this.shadowRoot?.querySelector<HTMLElement>(".overlay");
    const keepFrame = framed && this.getAttribute("keep-frame") === "1";
    // Bring the slot ad back NOW, at the start of the close, so the reader
    // cross-fades back to it instead of leaving over an empty slot.
    this.revealCollapsedForClose(instant);
    const restoreCollapsed = (): void => {
      if (!keepFrame) return;
      // Visibility is already restored above; this runs once the reader is
      // gone. Demonstrate the dog-ear on the restored 300x250 ad, like
      // delivery: replay the on-view corner-fold teaser (purely visual — no
      // pin, no event; skipped when already dog-eared, see playTeaserPeel).
      // Reset the one-shot guard so it plays again on each close→collapse,
      // and defer a frame so the un-hidden render has layout to measure.
      this._teaserPlayed = false;
      requestAnimationFrame(() => this.playTeaserPeel());
    };
    // Hide the mobile close pill immediately. It lives on the overlay
    // (not inside the wrapper) so the wrapper's close animation doesn't
    // include it — without this it would float alone over the shrinking
    // wrapper for the full animation duration.
    const closeX = overlay?.querySelector<HTMLElement>(".mobile-close-x");
    if (closeX) closeX.style.display = "none";
    if (overlay) {
      if (instant) {
        // Rotate-out close (and any other caller that must vanish NOW):
        // no close effect, no flight. The OS rotation animation is
        // already tearing the screen apart — an animation played into
        // that window runs against stale geometry (the sheet flying
        // toward a slot position measured in the OLD orientation: the
        // observed mid-rotation scrollbar and cut-off close pill) and
        // the exposed area shows the page's own painted background,
        // which no ad-owned layer can cover mid-snapshot. Removing the
        // overlay synchronously means the post-rotation frame is simply
        // the article again — "tilting closed the ad", nothing broken.
        overlay.remove();
        restoreCollapsed();
        if (framed) this.dispatchEvent(new CustomEvent("magazine-collapse", { bubbles: true, composed: true }));
      } else {
      // Run the close effect (reverse of the open animation) before the
      // overlay is removed — in framed previews too, so the preview plays
      // the same open/close effect delivery does, then drops the frame.
      // fade reverses its open keyframe; CRT powers off.
      {
        const wrapper = overlay.querySelector<HTMLElement>(".expand-wrapper");
        const cfg = this.configData;
        const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const effectName = reducedMotion ? "fade" : resolveExpandEffect(cfg);
        if (wrapper) {
          // The close animation runs on the wrapper — pages are stacked
          // absolutely inside it on every device. Delivery pins it to
          // the viewport; a framed preview must NOT (position:fixed
          // would break out of the phone/card frame to the real
          // viewport; there the wrapper is already in place).
          const animTarget = wrapper;
          if (!framed) {
            wrapper.style.position = "fixed";
            wrapper.style.inset = "0";
          }
          wrapper.classList.remove(`expand-effect-${effectName}`);
          animTarget.classList.add(`expand-effect-${effectName}-closing`);
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            animTarget.removeEventListener("animationend", onEnd);
            overlay.remove();
            // keep-frame hosts: reveal the collapsed render now that the
            // close effect has played, so the frame shows the in-frame ad.
            restoreCollapsed();
            // Framed: tell the host to drop the frame only AFTER the
            // close effect has finished (delivery fires it immediately
            // below, for tracking).
            if (framed) this.dispatchEvent(new CustomEvent("magazine-collapse", { bubbles: true, composed: true }));
          };
          const onEnd = (e: AnimationEvent): void => {
            // Same prefix-filter as the open path — pseudoelement
            // animations also fire here and we only want the
            // wrapper-level keyframes to trigger removal.
            if (!e.animationName.startsWith("expand-effect-")) return;
            finish();
          };
          animTarget.addEventListener("animationend", onEnd);
          // Safety net: if animationend doesn't fire (tab hidden,
          // the page navigated, etc.) remove the overlay anyway so
          // it doesn't ghost on top of the page forever. Match the
          // CSS default for the effect plus a small buffer.
          const cssDefaultMs = effectName === "stack" ? 300 : 400;
          const safetyMs = (cfg.expandDurationMs ?? cssDefaultMs) + 100;
          setTimeout(finish, safetyMs);
        } else {
          // No wrapper — pre-effect-registry layout, fall back to
          // the original 400ms opacity fade.
          overlay.style.opacity = "0";
          setTimeout(() => {
            overlay.remove();
            restoreCollapsed();
            if (framed) this.dispatchEvent(new CustomEvent("magazine-collapse", { bubbles: true, composed: true }));
          }, 400);
        }
      }
      }
    }
    // Let external hosts (designer preview modal, custom wrappers,
    // bootstrap) react to collapse. Delivery fires immediately (tracking);
    // framed previews fire only after the close effect finishes (above),
    // so the host drops the frame once the animation has played.
    if (!framed) {
      this.dispatchEvent(new CustomEvent("magazine-collapse", { bubbles: true, composed: true }));
    }
  }

  /** Replay the open effect (the deal-in) on the
   *  ALREADY-expanded overlay. Used by the designer preview: the magazine
   *  is pre-expanded behind opacity:0 (no two-stage flash), so opening it
   *  re-runs the effect's keyframes on the rendered content for a real
   *  entrance animation. No-op if not currently expanded. Underscore-named
   *  like _expand/_collapse so it survives minification for host calls. */
  _replayExpandEffect(): void {
    const overlay = this.shadowRoot?.querySelector<HTMLElement>(".overlay");
    if (!overlay) return;
    const wrapper = overlay.querySelector<HTMLElement>(".expand-wrapper");
    if (!wrapper) return;
    const reducedMotion =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const effectName = reducedMotion ? "fade" : resolveExpandEffect(this.configData);
    const cls = `expand-effect-${effectName}`;
    // Drop any close-state class + the open class, force a reflow, then
    // re-add — that restarts the CSS animation from its first keyframe.
    wrapper.classList.remove(`${cls}-closing`, cls);
    void wrapper.offsetWidth;
    wrapper.classList.add(cls);
    overlay.scrollTop = 0;
  }

  private next(): void {
    if (this.currentPage < this.pagesData.length - 1) {
      this.currentPage++;
      this.updatePages();
      this.dispatchPageChanged();
    } else {
      // Already on the last page — a "next" gesture (arrow/swipe/key)
      // means the user has read through. The last sheet flies off the
      // pile like every other one, then the reader closes.
      this.flyOffLastAndCollapse();
    }
  }

  /** The slot ad comes back the moment a close starts — the fly-away
    * flights run BEFORE _collapse, so waiting would peel the sheets back to
    * an empty slot and pop the ad in at the end. Default framed previews
    * (the designer modal) leave it hidden: the host drops the whole frame
    * on magazine-collapse, and the ad would flash as "left behind". keep-
    * frame hosts (publisher approval) land on the in-frame ad, like delivery. */
  private revealCollapsedForClose(instant = false): void {
    if (this.getAttribute("preview-frame") === "1" && this.getAttribute("keep-frame") !== "1") return;
    this.fadeSlotAd(true, instant);
  }

  /** Fade the collapsed slot ad (`.banner`) out as the reader opens, back
    * in as it closes, over the open animation's length. Inline opacity, as
    * the Fold-out's lift uses; cleared once shown so nothing lingers. */
  private fadeSlotAd(show: boolean, instant = false): void {
    const c = this.shadowRoot?.querySelector<HTMLElement>(".banner");
    if (!c) return;
    window.clearTimeout(this._slotFadeTimer);
    const ms = instant || prefersReducedMotion() ? 0 : this.expandAnimMs();
    c.style.transition = ms ? `opacity ${ms}ms ease` : "";
    c.style.opacity = show ? "1" : "0";
    if (show) this._slotFadeTimer = window.setTimeout(() => { c.style.opacity = ""; c.style.transition = ""; }, ms);
  }

  /** The reader's open animation length: authored, else the deal (the last
    * sheet lands at (360 + 2·90)·tempo, +80), else the fade's 400ms. */
  private expandAnimMs(): number {
    const cfg = this.configData;
    if (typeof cfg.expandDurationMs === "number" && cfg.expandDurationMs > 0) return cfg.expandDurationMs;
    return resolveExpandEffect(cfg) === "stack" ? Math.round(540 * dealTempo(cfg)) + 80 : 400;
  }

  /** Close request from the CLOSE pill: the WHOLE remaining pile flies
    * away from wherever the reader is — top sheet first, the rest
    * following in a quick stagger — and then the stand closes. The
    * same lift-and-slide direction every sheet uses; closing is just
    * all of them leaving at once. */
  private closeViaFlight(): void {
    if (this._reducedMotion || this._peel) { this._collapse(); return; }
    // Fade entrance: the CLOSE button leaves the way we came in — a
    // plain fade, no scatter. (Page-turn flights, including the last
    // sheet flying off on next/drag, stay in both modes: moving a card
    // out of view is the paper experience, not the entrance theatre.)
    if (resolveExpandEffect(this.configData) === "fade") { this._collapse(); return; }
    const overlay = this.shadowRoot?.querySelector<HTMLElement>(".overlay");
    if (!overlay) { this._collapse(); return; }
    // Settle any in-flight turn so its frame loop can't fight the exits.
    this._finishTurn?.();
    this._finishTurn = null;
    // Chrome out instantly — the clicked pill must not linger.
    overlay.classList.add("last-flight");
    this.revealCollapsedForClose();
    const pages = this.pagesData;
    const rtl = resolveReadingRtl(this.configData, pages);
    const flyers: HTMLElement[] = [];
    for (let i = this.currentPage; i < pages.length; i++) {
      const el = overlay.querySelector<HTMLElement>(`.page-${i}`);
      if (el) flyers.push(el);
    }
    if (flyers.length === 0) { this._collapse(); return; }
    const tempo = dealTempo(this.configData);
    const flyMs = Math.round(360 * tempo);
    const flyStagger = Math.round(90 * tempo);
    // Chrome leaves FIRST, then the sheets: the pill's 120ms exit fade
    // (paper.ts .last-flight) completes inside this beat, so no button
    // hovers over a departing sheet — the close reads as an ordered
    // farewell, not chrome dissolving mid-flight.
    const chromeBeat = 140;
    flyers.forEach((el, k) => {
      el.animate(
        [
          { transform: "none", opacity: 1 },
          {
            transform: `translate(${rtl ? "85%" : "-85%"}, -30%) rotate(${rtl ? 6 : -6}deg)`,
            opacity: 0,
          },
        ],
        // Same tempo as the deal-in, scaled by paper mass — the pile
        // leaves at the speed it arrived, and heavy stock moves slower.
        {
          duration: flyMs,
          delay: chromeBeat + k * flyStagger,
          easing: "cubic-bezier(0.5, 0, 0.8, 0.4)",
          fill: "forwards",
        },
      );
    });
    setTimeout(() => this._collapse(), chromeBeat + flyMs + (flyers.length - 1) * flyStagger + 40);
  }

  /** Send the last sheet away with the same lift-and-slide the drag
    * uses (a committed release from rest), then collapse. Falls back to
    * an immediate collapse when the flight can't run. */
  private flyOffLastAndCollapse(): void {
    if (this._reducedMotion) { this._collapse(); return; }
    if (this._peel) return; // a drag is already in charge
    // Settle any still-running page turn NOW (spam-clicking next lands
    // here inside the previous turn's 850ms window; its frame loop and
    // settle would fight the flight's transforms — the ghost sheet).
    this._finishTurn?.();
    this._finishTurn = null;
    const overlay = this.shadowRoot?.querySelector<HTMLElement>(".overlay");
    const turning = overlay?.querySelector<HTMLElement>(`.page-${this.currentPage}`);
    if (!overlay || !turning) { this._collapse(); return; }
    const feel = this.paperFeel();
    const peel = createInteractivePeel({
      turning,
      under: null,
      rtl: resolveReadingRtl(this.configData, this.pagesData),
      springK: feel.springK,
      springC: feel.springC,
      // The sheet stays retired where the flight ended (off-screen,
      // hidden) — restoring it at center flashed the last frame for a
      // compositor beat on iOS Safari before the re-hide painted.
      retireOnCommit: true,
      onCommit: () => {
        this._peel = null;
        this._collapse();
      },
      onCancel: () => { this._peel = null; },
    });
    if (!peel) { this._collapse(); return; }
    // Chrome out the instant the flight is committed (a clicked CLOSE
    // pill must vanish immediately, not linger over the flying sheet).
    overlay.classList.add("last-flight");
    this.revealCollapsedForClose();
    this._peel = peel;
    peel.scrubTo(0.05);
    peel.release(true, 2.2); // thrown with momentum, like a flick
  }

  private prev(): void {
    if (this.currentPage > 0) {
      this.currentPage--;
      this.updatePages();
      this.dispatchPageChanged();
    }
  }

  // Shared by the touch swipe and the mouse drag. `swipedLeft` is the
  // physical gesture; which page that reaches depends on reading
  // direction — an RTL magazine's NEXT page is on the LEFT, so you
  // drag it rightward (mirrors the arrows/keyboard mapping).
  private swipeNavigate(swipedLeft: boolean): void {
    const rtl = resolveReadingRtl(this.configData, this.pagesData);
    if (swipedLeft !== rtl) this.next();
    else this.prev();
  }

  // ── Interactive peel (thumb-driven forward turn) ─────────────────────
  // The whole sheet is grabbable. A bottom-half-only grab zone used to
  // live here, from the retired rotating-crease model: back then the
  // fold peeled from the bottom corner, so a grab up top would have bent
  // paper nowhere near the thumb. That model is gone — CURL_TUNE.releaseT
  // is 0, which pins the bend at zero every frame (paper.ts), so the
  // sheet is RIGID and simply lifts and slides, x following the drag
  // linearly. A rigid sheet moves identically whether it was grabbed
  // high or low, so the zone bought nothing and cost an invisible
  // midline: the same forward drag peeled below it and fell through to
  // the 50px threshold swipe above it — two physics, ~4x apart.

  /** The resolved paper-weight feel preset for this creative — the source
    * of every peel tuning value (pull gain, commit line, flick, spring). */
  private paperFeel(): PaperFeel {
    return PAPER_FEEL[this.configData.paperWeight ?? "medium"];
  }

  /** Fold progress for the current thumb position (0 at grab, 1 fully
    * peeled). Forward peel: LTR pulls the corner LEFT, RTL pulls RIGHT.
    * The gain (thumb-distance per fold) comes from the paper weight. */
  private peelProgress(clientX: number): number {
    const rtl = resolveReadingRtl(this.configData, this.pagesData);
    const dx = rtl ? clientX - this._peelStartX : this._peelStartX - clientX;
    return dx / (this._peelWidth * this.paperFeel().travel);
  }

  /** Try to start a thumb-driven peel of the current page. Returns true
    * if a peel engaged (a next page exists — or this is the last sheet,
    * which flies off and closes the reader — and no turn is in flight).
    * Anywhere on the sheet grabs: the sheet is rigid, so where the thumb
    * landed does not change the motion. */
  private beginPeel(clientX: number): boolean {
    if (this._peel || this._finishTurn || this._reducedMotion) return false;
    const pages = this.pagesData;
    const overlay = this.shadowRoot?.querySelector<HTMLElement>(".overlay");
    if (!overlay) return false;
    const turning = overlay.querySelector<HTMLElement>(`.page-${this.currentPage}`);
    // The LAST sheet has nothing beneath — it flies off over the
    // backdrop and the reader closes. Same lift-and-slide as every
    // other sheet: the pile empties, the kawaraban is read. This stays
    // even with the "fade" entrance: page turns are the paper
    // experience, not the entrance theatre.
    const isLast = this.currentPage >= pages.length - 1;
    const under = isLast
      ? null
      : overlay.querySelector<HTMLElement>(`.page-${this.currentPage + 1}`);
    const sheet = turning?.querySelector<HTMLElement>(".paper-sheet");
    if (!turning || (!isLast && !under) || !sheet) return false;

    const rect = sheet.getBoundingClientRect();

    const rtl = resolveReadingRtl(this.configData, pages);
    const feel = this.paperFeel();
    const peel = createInteractivePeel({
      turning,
      under,
      rtl,
      springK: feel.springK,
      springC: feel.springC,
      // Last sheet: the reader closes behind it — retire the sheet
      // where the flight ended instead of restoring it (restoring
      // flashed the last frame for a compositor beat on iOS Safari
      // before the re-hide painted).
      retireOnCommit: isLast,
      onCommit: () => {
        this._peel = null;
        if (isLast) {
          // The pile is empty — the last sheet sailed away; close.
          this._collapse();
          return;
        }
        // The peel already played the turn to t=1; advance and re-lay
        // the stack instantly (no second clock turn).
        this.currentPage += 1;
        this.updatePages(false);
        this.dispatchPageChanged();
      },
      onCancel: () => {
        // Nothing turned — restore the resting stack (z/offsets the peel
        // overrode) WITHOUT replaying the current page's item anims.
        this._peel = null;
        overlay.classList.remove("last-flight");
        this.applyStackLayout(overlay, pages.length, this.currentPage, new Set());
      },
    });
    if (!peel) return false;
    // Last sheet in hand: the reader is ending — chrome bows out now,
    // and returns only if the drag cancels.
    if (isLast) {
      overlay.classList.add("last-flight");
      // Grabbing the last sheet may end in a committed flight; put the
      // ad back in the slot now so the flight reveals it, not a hole.
      // (Harmless on cancel: the overlay covers the page anyway, same
      // as delivery where the in-page ad is never hidden.)
      this.revealCollapsedForClose();
    }

    this._peel = peel;
    this._peelStartX = clientX;
    this._peelWidth = rect.width || 1;
    this._peelVel = 0;
    this._peelLastP = 0;
    this._peelLastMs = performance.now();
    peel.scrubTo(0);
    return true;
  }

  /** Feed a live pointer position to the peel in progress, tracking a
    * smoothed progress velocity for the release throw. */
  private movePeel(clientX: number): void {
    if (!this._peel) return;
    const p = this.peelProgress(clientX);
    const now = performance.now();
    const dt = (now - this._peelLastMs) / 1000;
    if (dt > 0) {
      const inst = (p - this._peelLastP) / dt; // progress units / sec
      // EMA — smooth out per-frame jitter while staying responsive to a flick.
      this._peelVel = this._peelVel * 0.6 + inst * 0.4;
    }
    this._peelLastP = p;
    this._peelLastMs = now;
    this._peel.scrubTo(p);
  }

  /** End the peel. Commit if pulled past the distance line OR flicked fast
    * forward; otherwise spring back to flat. Either way the page leaves at
    * the thumb's release speed (momentum). */
  private endPeel(clientX: number): void {
    if (!this._peel) return;
    const feel = this.paperFeel();
    const p = this.peelProgress(clientX);
    const v = this._peelVel;
    const commit = p >= feel.commitAt || v >= feel.flickVel;
    // Clamp the seed so a wild flick can't fling the spring unstable.
    const v0 = Math.max(-12, Math.min(12, v));
    this._peel.release(commit, v0);
  }

  // ═══════════════════════════════════════════════════════════════
  // COLLAPSED STATE
  // ═══════════════════════════════════════════════════════════════

  private render(): void {
    this._teardownFoldOut(); // a rebuild must not orphan an open fold-out
    // Chromium resolves container-query units (the layout items' cqmax
    // font sizes) at their VIEWPORT fallback for elements rendered inside
    // a display:none ancestor, and never re-resolves after reveal — a
    // banner built hidden shows design-space glyph sizes forever. If we
    // render while unlaid-out, arm a one-shot re-render for the moment
    // the element first gets real size. (magazine-preview already guards
    // its own expand path the same way.)
    if (!this.offsetParent && this.offsetWidth === 0 && typeof ResizeObserver === "function") {
      if (!this._hiddenRenderRO) {
        this._hiddenRenderRO = new ResizeObserver(() => {
          if (this.offsetWidth > 0) {
            this._hiddenRenderRO?.disconnect();
            this._hiddenRenderRO = null;
            this.render();
          }
        });
        this._hiddenRenderRO.observe(this);
      }
    }
    // Each render rebuilds the page DOM, so previous dog-ear handles
    // point at orphaned elements — start the per-render collection
    // fresh so the host listener doesn't broadcast to detached nodes.
    this._dogEars = [];
    const w = parseInt(this.getAttribute("width") ?? "300", 10);
    const h = parseInt(this.getAttribute("height") ?? "250", 10);
    const cfg = this.configData;
    const pages = this.pagesData;
    const idx = Math.max(0, Math.min(this.collapsedPageIdx, pages.length - 1));
    const page = pages[idx];
    if (!page) return;

    // Nearest-aspect layout selection: pick whichever authored variant
    // (aspect bucket or legacy exact size) is closest in SHAPE to this
    // slot, then render it fluidly into the slot's actual box. Replaces
    // the old exact `"WxH"` match — see pickCollapsedLayout for why.
    // Returns null when the 16:9 master is the nearest shape.
    const picked = pickCollapsedLayout(page.banners, w, h);
    if (picked) {
      const sizedPage: Page = { ...page, layout: picked.layout, designAspect: `${w}/${h}` };
      this.renderFromLayout(sizedPage, cfg);
      this.wireCollapsedClick();
      return;
    }
    if (page.layout && page.layout.length > 0) {
      this.renderFromLayout(page, cfg);
      this.wireCollapsedClick();
      return;
    }

    // No authored layout. In the DESIGNER (mode="edit") render a clean
    // empty page surface — the size-matrix chip carries the "missing"
    // signal there, and a placeholder box on the canvas just gets in
    // the way of starting to author. In DELIVERY keep the visible
    // placeholder so a publisher sees the creative is broken rather
    // than a silent blank.
    if (this.editMode) {
      this.renderFromLayout({ ...page, layout: [] }, cfg);
      return;
    }
    if (this.shadowRoot) {
      this.shadowRoot.innerHTML = trustedHTML(`
        <style>:host { display: block; } * { box-sizing: border-box; margin: 0; padding: 0; }</style>
        <div style="width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center;
                    background:#1a1a1a;color:#9ca3af;font:11px/1.4 system-ui;text-align:center;padding:8px;
                    border:1px solid #333;border-radius:6px;">
          Creative missing layout
        </div>`);
    }
  }

  private wireCollapsedClick(): void {
    if (this.editMode) return;
    const banner = this.shadowRoot?.querySelector<HTMLElement>(".banner");
    banner?.addEventListener("click", () => {
      // A click is the MRC's "strong user interaction": it makes the ad
      // viewable at once, so count the impression now — before the click
      // beacon — if the viewability second hadn't completed yet.
      this._impressionGate?.fireNow();
      // Click beacon — banner-expansion event in the three-tier model
      // (impression → click → CTA). 1×1 pixel mirrors how the
      // impression and CTA beacons fire; the bootstrap puts the
      // signed URL on click-url at serve time. Fire once per mount so
      // expand → close → expand doesn't re-bill (same signed `rid`).
      if (!this._clickFired) {
        const clickUrl = this.getAttribute("click-url");
        if (clickUrl) {
          this._clickFired = true;
          const pixel = new Image();
          pixel.src = clickUrl;
        }
      }
      // Short-viewport gate (see MIN_EXPAND_VH): go direct to the LP
      // instead of expanding. Evaluated per-tap, not latched at mount —
      // the render is identical in both modes, so deciding here handles
      // rotation in both directions with no mode state, and never
      // touches a counted impression. The single gesture walks both
      // remaining funnel steps, so the CTA beacon fires alongside the
      // click beacon above (same idempotent signed-URL mechanics as the
      // in-overlay CTA handler). Framed previews always expand — the
      // preview iframe is small by construction and expanding is its
      // entire point. No landing-url (defensive) → degraded expand
      // beats a dead tap.
      const framed = this.getAttribute("preview-frame") === "1";
      const ctaHref = this.resolveCtaUrl();
      if (!framed && ctaHref && window.innerHeight < MIN_EXPAND_VH) {
        this.dispatchEvent(new CustomEvent("cta-click", { bubbles: true, composed: true }));
        const ctaTrackingUrl = this.getAttribute("cta-url") ?? "";
        if (ctaTrackingUrl) {
          const pixel = new Image();
          pixel.src = ctaTrackingUrl;
        }
        window.open(ctaHref, "_blank", "noopener,noreferrer");
        return;
      }
      this._expand();
    });
  }

  // Collapsed renderer — items absolutely positioned in %, sized via cq units.
  private applyVideoBgCached(container: HTMLElement, videoBg: VideoBg | undefined): HTMLVideoElement | null {
    const key = videoBg && videoBg.src ? JSON.stringify(videoBg) : null;
    if (!key) {
      this.teardownVideoBg();
      return null;
    }
    const cached = this._videoBgCache;
    if (cached && cached.key === key) {
      // Same spec: MOVE the live element into the fresh design-box.
      // First child so layout items stack above (DOM order = z-order).
      container.insertBefore(cached.el, container.firstChild);
      if (!this.editMode) {
        cached.el.play().catch(() => { /* muted autoplay; refusal leaves the poster */ });
      }
      return cached.el;
    }
    this.teardownVideoBg();
    const el = applyVideoBg(container, videoBg);
    if (el) {
      this._videoBgCache = { key, el };
      if (this.editMode && videoBg) this.freezeVideoForEditing(el, videoBg);
    }
    return el;
  }

  /** The DESIGNER shows a still frame, not a running film: continuous
    * decode of a raw (possibly 100+ MB, 1080p) upload makes every edit
    * heavy and OOM-crashes long sessions. Freeze on the trim-in frame;
    * real playback belongs to the preview dialog and delivery, which
    * render outside edit mode. */
  private freezeVideoForEditing(el: HTMLVideoElement, videoBg: VideoBg): void {
    el.autoplay = false;
    el.loop = false;
    el.pause();
    const frameAt = Math.max(videoBg.inSec ?? 0, 0.001); // tiny seek paints a frame
    const freeze = (): void => {
      try {
        el.currentTime = frameAt;
      } catch { /* metadata race; the poster (if any) still shows */ }
      el.pause();
    };
    if (el.readyState >= 1) freeze();
    else el.addEventListener("loadedmetadata", freeze, { once: true });
  }

  /** Stand-in surface for a POSTERLESS video page (pageSurface returned
    * "transparent" — see its note on why that fallback needs covering):
    * the frame the COLLAPSED banner is already showing, painted into a
    * canvas under the reader's own <video>.
    *
    * The clip is the same file the collapsed ad has had decoded since the
    * slot rendered, so this costs one drawImage and no network — the
    * reader opens on the film instead of on the article showing through
    * the pile. Drawing a cross-origin video TAINTS the canvas, which is
    * fine: we only ever display it. (Reading it back — toDataURL for a
    * CSS background — is what would throw, so don't.)
    *
    * Silently does nothing when there is no decoded frame to copy: a
    * collapsed video for a different spec (only the cover shares the
    * collapsed page's clip), or one that hasn't reached its first frame.
    * The page then stays transparent, which is the documented fallback. */
  private underlayCollapsedFrame(stage: HTMLElement, video: HTMLVideoElement, videoBg: VideoBg): void {
    const cached = this._videoBgCache;
    if (!cached || cached.key !== JSON.stringify(videoBg)) return;
    const source = cached.el;
    if (source.readyState < 2 || !source.videoWidth) return; // < HAVE_CURRENT_DATA: no frame yet

    const canvas = document.createElement("canvas");
    canvas.width = source.videoWidth;
    canvas.height = source.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    try {
      ctx.drawImage(source, 0, 0);
    } catch {
      return; // a decoder mid-seek can refuse the draw
    }
    Object.assign(canvas.style, {
      position: "absolute",
      inset: "0",
      width: "100%",
      height: "100%",
      // Framed exactly like the clip that replaces it, so the hand-off
      // doesn't shift the image.
      objectFit: videoBg.fit ?? "cover",
      pointerEvents: "none",
      zIndex: "0",
    });
    // BEFORE the video in DOM order = underneath it (neither sets an
    // explicit stacking order beyond z-index 0).
    stage.insertBefore(canvas, video);

    // Retire it as soon as the reader's own element has a frame of its
    // own — one rAF past loadeddata so the swap lands on a painted
    // frame rather than a blank one. A video that never loads keeps the
    // still, which is the whole point of having it.
    video.addEventListener(
      "loadeddata",
      () => requestAnimationFrame(() => canvas.remove()),
      { once: true },
    );
  }

  private teardownVideoBg(): void {
    const cached = this._videoBgCache;
    if (!cached) return;
    this._videoBgCache = null;
    // Full media teardown — pausing alone leaves the decoder allocated.
    try {
      cached.el.pause();
      cached.el.removeAttribute("src");
      cached.el.load();
      cached.el.remove();
    } catch { /* teardown is best-effort */ }
  }

  private renderFromLayout(page: Page, cfg: BannerConfig): void {
    const defaultFont = fontMain(cfg);
    const items: LayoutItem[] = page.layout ?? [];
    // Stash the rendered array for _replayItemEntrances: collapsed/edit
    // nodes are plain HTML (renderCollapsedItemHtml) with no per-node
    // animation datasets, so replay resolves entrances by layout index
    // against this snapshot instead.
    this._renderedCollapsedItems = items;
    const editMode = this.editMode;

    const html = items
      .map((item, i) => renderCollapsedItemHtml(item, i, page, defaultFont))
      .join("\n");

    const aspectCss = page.designAspect ?? cfg.designAspect ?? "16/9";

    // The slot owns dimensions in production: the publisher's
    // `.ad-slot` CSS sets max-width and aspect-ratio per `data-w`/
    // `data-h`, so the banner just fills 100%. `width`/`height` attrs
    // are still read for the per-size `page.banners[sizeKey]` lookup,
    // not for styling the host.
    this.style.display = "block";
    this.style.width = "100%";
    this.style.height = "100%";
    this.style.maxWidth = "";
    this.style.aspectRatio = "";

    // Dog-ear visual on the collapsed banner — when this serve is honoring
    // a pin (pinnedPageIdx >= 0), the corner of the design-box is clipped
    // off and a folded triangle is painted in its place. Static visual
    // only: clicking the banner still expands rather than toggling fold.
    // The folded class is toggled live in onDogearFold/onDogearUnfold so
    // folding in the expanded view updates the collapsed view behind it
    // without a full re-render (which would destroy the overlay).
    const startFolded = !editMode && this.pinnedPageIdx >= 0;
    // Paper-back stock for every peeled surface in this banner (tease,
    // thumb-peel, pinned flap): a translucent page background makes the
    // back of the sheet equally translucent — the flap must not sit as
    // an opaque cream sticker on an ad the article shows through. Set on
    // the HOST so the custom property inherits into the whole shadow tree.
    const backStock = paperBackStock(cfg.paperBackColor, page.bg);
    if (backStock) this.style.setProperty("--paper-back-color", backStock);
    else this.style.removeProperty("--paper-back-color");
    const earSize = "7.5cqmin"; // 1.25× the prior 6cqmin — bigger fold corner on collapsed/IAB sizes
    // RTL reading (Arabic / vertical) mirrors the dog-ear to the top-LEFT.
    const rtl = resolveReadingRtl(cfg, this.pagesData);
    const pageClip = rtl
      ? `polygon(${earSize} 0, 100% 0, 100% 100%, 0 100%, 0 ${earSize})`
      : `polygon(0 0, calc(100% - ${earSize}) 0, 100% ${earSize}, 100% 100%, 0 100%)`;
    const flapSide = rtl ? "left: 0;" : "right: 0;";
    const flapClip = rtl ? "polygon(100% 0, 100% 100%, 0 100%)" : "polygon(0 0, 0 100%, 100% 100%)";
    const flapShadow = rtl ? "drop-shadow(3px 3px 3px rgba(0,0,0,0.2))" : "drop-shadow(-3px 3px 3px rgba(0,0,0,0.2))";

    if (!this.shadowRoot) return;
    this.shadowRoot.innerHTML = trustedHTML(`
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        ${SOLID_SHEET_CSS}
        /* The creative's own frame: sized to the creative's aspect inside
           the slot. The fold flaps sit in it, beside the design box, so
           they land on the creative's corner even when the creative is
           smaller than the slot (GH #526). No container-type here: the
           ear size (cqmin) must keep resolving as it always has. */
        .sheet-frame {
          aspect-ratio: ${aspectCss};
          width: 100%;
          max-width: 100%;
          max-height: 100%;
          position: relative;
        }
        .design-box {
          container-type: size;
          position: absolute;
          inset: 0;
          overflow: hidden;
          background: ${page.bg ?? "linear-gradient(135deg,#1a1a1a,#2d2518)"};
          border-radius: ${editMode ? "0" : "4px"};
          box-shadow: ${collapsedEdge(editMode, page.bg)};
        }
        .banner.folded .design-box {
          clip-path: ${pageClip};
          -webkit-clip-path: ${pageClip};
        }
        .collapsed-dogear-flap {
          position: absolute;
          top: 0;
          ${flapSide}
          width: ${earSize};
          height: ${earSize};
          clip-path: ${flapClip};
          /* Follows the shared paper stock (and its alpha) like every
             other peeled surface; the old opaque #d9d2bf stays as the
             fallback tone when no stock override is in play. */
          background: var(--paper-back-color, #d9d2bf);
          filter: ${flapShadow};
          pointer-events: none;
          z-index: 2;
          opacity: 0;
          transition: opacity 0.2s ease;
        }
        .banner.folded .collapsed-dogear-flap { opacity: 1; }
        /* Paper-flap + grain styles, shared with the reader, so the on-view
           teaser peel (playTeaserPeel) renders the lifted corner with the
           same paper-toned back, sheen, shadow and grain as the page turn. */
        ${PAPER_CSS}
      </style>
      <div class="banner${startFolded ? " folded" : ""}" style="
        width:100%;height:100%;
        cursor:${editMode ? "default" : "pointer"};
        display:flex;align-items:center;justify-content:center;
        position:relative;overflow:hidden;
        background:transparent;
        border-radius:${editMode ? "0" : "6px"};
        opacity:${editMode ? "1" : "0"};transition:opacity .18s ease-out;
      ">
        <div class="sheet-frame">
          <div class="design-box">${html}</div>
          <div class="collapsed-dogear-flap"></div>
        </div>
      </div>`);

    // Per-page full-bleed video background. Runs in every mode —
    // collapsed PC, collapsed mobile, and every IAB size — because
    // we inject it into .design-box, which every render path builds.
    const designBox = this.shadowRoot.querySelector<HTMLElement>(".design-box");
    if (designBox) {
      // Same rule the reader follows (pageSurface): a clip that covers the
      // page paints the page — so the box opens on the clip's poster
      // instead of the authored colour, which would otherwise show as a
      // flat blink until the video decodes its first frame. Set inline,
      // never in the <style> block above — see posterBackground. Collapsed
      // has no transparent fallback: a posterless clip keeps the colour
      // (an ad box must not show the article through it) and the reveal
      // gate below waits for its first frame instead.
      const poster = posterBackground(page.videoBg);
      if (poster) designBox.style.background = poster;
      applyTextureBg(designBox, page.textureBg, this.applyVideoBgCached(designBox, page.videoBg));
      // Logo is an EXPANDED-view element. In the collapsed render it shows
      // ONLY in the designer (edit mode), so the author can place it on the
      // expanded master — delivery's collapsed served ad carries no logo.
      if (this.editMode) applyLogo(designBox, this.configData.logo);
    }

    // Auto-fit text items marked data-autofit="1": shrink font-size
    // until scrollHeight fits within the item's clientHeight. Runs in
    // rAF so layout has settled. Applies in edit mode too so the
    // authoring preview matches delivery.
    requestAnimationFrame(() => {
      const shadow = this.shadowRoot;
      if (!shadow) return;
      for (const el of shadow.querySelectorAll<HTMLElement>('[data-autofit="1"]')) {
        autoFitText(el);
      }
    });

    // Atomic reveal: the banner rendered at opacity 0 (layout intact, so
    // the autofit sweep above still measures). Show it only once every
    // image has fetched AND decoded — a served ad must appear whole, not
    // assemble itself piecemeal while its images trickle in. Capped so a
    // dead/glacial image can't hold the slot hostage; edit mode renders
    // visible from the start (the canvas re-renders on every keystroke).
    const bannerEl = this.shadowRoot.querySelector<HTMLElement>(".banner");
    const revealed = !editMode && bannerEl
      ? this.revealWhenImagesReady(bannerEl)
      : Promise.resolve();

    // Tween items that declare animationTo from base state → target.
    // Items without animationFrom/animationTo are static. Edit mode
    // skips animation.
    if (editMode) return;
    const baseOf = (item: LayoutItem): {
      left: number; top: number; rotation: number; scale: number; opacity: number;
    } => ({
      left: item.left ?? 0,
      top: item.top ?? 0,
      rotation: item.rotation ?? 0,
      scale: 1,
      opacity: item.opacity ?? 1,
    });

    if (prefersReducedMotion()) {
      // Motion-sensitive users get the END pose instantly — it's the
      // meaningful state (authors use animationTo for emphasis). Posed
      // at render, NOT at viewability: there is no motion to time, and
      // snapping content as the banner crosses the threshold would be
      // exactly the jump this preference asks to avoid.
      items.forEach((item, i) => {
        const to = item.animationTo;
        if (!to) return;
        const el = this.shadowRoot?.querySelector<HTMLElement>(`[data-layout-idx="${i}"]`);
        if (el) applyTargetState(el, to, resolveTargetValues(to, baseOf(item)));
      });
      return;
    }

    const playAll = (): void => {
      items.forEach((item, i) => {
        const el = this.shadowRoot?.querySelector<HTMLElement>(`[data-layout-idx="${i}"]`);
        if (!el) return;
        const baseValues = baseOf(item);
        // Entrance first: snap to the off-pose NOW (before this frame
        // paints) and tween home. Composable with animationTo below,
        // which rides its own delay.
        if (item.animationFrom) this.playEntrance(el, item.animationFrom, baseValues);
        const to = item.animationTo;
        if (!to) return;
        const delay = targetStartSeconds(to, item.animationFrom);
        setTimeout(() => {
          el.style.transition = transitionFor({ ...to, delay: 0 }, 0.8);
          // Two rAFs: the first lets the browser paint the baseline with
          // the new transition rule committed; the second changes the
          // target properties so the transition actually fires. A single
          // rAF or a sync reflow isn't enough — the browser batches both
          // style mutations and skips the animation.
          requestAnimationFrame(() => requestAnimationFrame(() => {
            applyTargetState(el, to, resolveTargetValues(to, baseValues));
          }));
        }, delay * 1000);
      });
    };

    // The designer's preview modal owns its own timing — play on render
    // as before (mirrors the preload/impression preview-frame carve-out).
    if (this.getAttribute("preview-frame") === "1") {
      playAll();
      return;
    }

    // Delivery: hold the choreography until the reader can actually see
    // it — the atomic reveal has lifted (nothing plays behind the
    // opacity-0 curtain) AND the banner has been ≥50% visible (the same
    // moment the impression counts and the teaser peel plays). Until
    // then, entrance items sit at their OFF-pose (snapped here at render)
    // so a partially-visible banner shows the start state, not resting
    // items that later jump backwards to animate. playEntrance re-snaps
    // the same pose when it plays, which is invisible. Timers are armed
    // per render; a re-render before viewability leaves the old timers
    // mutating detached nodes, which is harmless (same reasoning as the
    // reveal path above).
    items.forEach((item, i) => {
      if (!item.animationFrom) return;
      const el = this.shadowRoot?.querySelector<HTMLElement>(`[data-layout-idx="${i}"]`);
      if (el) applyEntranceStart(el, item.animationFrom, baseOf(item));
    });
    void Promise.all([revealed, this.whenViewable()]).then(playAll);
  }

  /** Rendered-items snapshot for the collapsed/edit canvas — see
    * renderFromLayout and _replayItemEntrances. */
  private _renderedCollapsedItems: LayoutItem[] = [];

  /** Fade `root` in once all of its <img>s are fetched + decoded (or the
    * cap expires — a broken image must not blank the slot forever). decode()
    * resolves only when the bitmap is paint-ready, so the reveal is truly
    * atomic; images that error resolve too and render as their alt/blank.
    * Returns a promise that settles at the reveal, so the item-animation
    * gate can wait for it. */
  private revealWhenImagesReady(root: HTMLElement): Promise<void> {
    const CAP_MS = 2000;
    const imgs = Array.from(root.querySelectorAll("img"));
    const waits: Promise<unknown>[] = imgs.map((img) => {
      if (img.complete && img.naturalWidth > 0) return Promise.resolve();
      if (typeof img.decode === "function") return img.decode().catch(() => undefined);
      return new Promise<void>((res) => {
        img.addEventListener("load", () => res(), { once: true });
        img.addEventListener("error", () => res(), { once: true });
      });
    });
    // A video background is part of "appear whole" too: revealing before
    // its first frame is the flat-colour blink the poster exists to
    // prevent. Only clips with NO poster are waited on — a poster is
    // already painting the film's first frame (see posterBackground), so
    // holding the slot for the clip on top of it would delay the ad for
    // nothing. The same CAP_MS bounds the wait either way.
    for (const video of root.querySelectorAll("video")) {
      if (video.poster || video.readyState >= 2) continue; // HAVE_CURRENT_DATA: a frame is up
      waits.push(new Promise<void>((res) => {
        video.addEventListener("loadeddata", () => res(), { once: true });
        video.addEventListener("error", () => res(), { once: true });
      }));
    }
    const cap = new Promise<void>((res) => setTimeout(res, CAP_MS));
    return Promise.race([Promise.all(waits), cap]).then(() => {
      // A re-render replaces the shadow DOM wholesale; touching the old
      // node then is harmless (it's detached), so no generation check.
      root.style.opacity = "1";
    });
  }

  /** Play one item's entrance: synchronous snap to the off-pose (so the
    * first paint after this call is already the start state — no flash
    * of the resting layout), then tween home after the entrance delay.
    * The transition rule is cleared once the tween lands — the Designer
    * canvas patches styles directly during drags, and a sticky
    * transition would turn cursor-tracking into rubber-banding.
    * Reduced motion skips entirely: the resting layout IS the pose. */
  private playEntrance(
    el: HTMLElement,
    from: import("./types").MotionFrom,
    base: { left: number; top: number; rotation: number; opacity: number },
  ): void {
    if (prefersReducedMotion()) return;
    applyEntranceStart(el, from, base);
    const delay = from.delay ?? 0;
    setTimeout(() => {
      // Double-rAF for the same reason as the animationTo player: the
      // start pose must be committed in a painted frame before the
      // transition properties change, or the browser batches the two
      // writes and skips the tween.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        playEntranceHome(el, from, base);
      }));
    }, delay * 1000);
    setTimeout(() => { el.style.transition = ""; },
      (delay + (from.duration ?? 0.6)) * 1000 + 120);
  }

  /** Replay every rendered item's motion (Designer's ▶ button; runs in
    * edit mode too, where the normal players are suppressed): the
    * animationFrom entrance AND the animationTo end-pose tween, each on
    * its own delay — the same choreography delivery plays. Unlike
    * delivery, the end pose does NOT persist: after it completes, the
    * item is restored to its authored resting values so the canvas is
    * never left corrupted by a preview. Two render paths, two data
    * sources: expanded-reader nodes carry animation datasets
    * (layoutItemToNode); collapsed/edit nodes are plain HTML, so their
    * motion + resting pose resolve by layout index against the render
    * snapshot. Underscore-named like _replayExpandEffect so it survives
    * minification for host calls. */
  _replayItemEntrances(): void {
    if (prefersReducedMotion()) return;
    const nodes = this.shadowRoot?.querySelectorAll<HTMLElement>("[data-layout-idx]") ?? [];
    nodes.forEach((el) => {
      let from = parseJSON<import("./types").MotionFrom>(el.dataset.animationFrom);
      let to = parseJSON<MotionTarget>(el.dataset.animationTo);
      let base = {
        left: Number(el.dataset.baseLeft ?? "0"),
        top: Number(el.dataset.baseTop ?? "0"),
        rotation: Number(el.dataset.baseRotation ?? "0"),
        opacity: Number(el.dataset.baseOpacity ?? "1"),
      };
      if (el.dataset.animItem !== "true") {
        // Collapsed/edit canvas node: no datasets, resolve by index.
        const item = this._renderedCollapsedItems[Number(el.dataset.layoutIdx ?? "-1")];
        if (!item) return;
        from = item.animationFrom ?? null;
        to = item.animationTo ?? null;
        base = {
          left: item.left ?? 0,
          top: item.top ?? 0,
          rotation: item.rotation ?? 0,
          opacity: item.opacity ?? 1,
        };
      }
      if (from) this.playEntrance(el, from, base);
      if (!to) return;
      const toDelay = targetStartSeconds(to, from);
      const toDuration = to.duration ?? 0.8;
      setTimeout(() => {
        el.style.transition = transitionFor({ ...to, delay: 0 }, 0.8);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          applyTargetState(el, to!, resolveTargetValues(to!, base));
        }));
      }, toDelay * 1000);
      // Preview-only restore: hold the end pose for a beat, then snap
      // back to the authored resting values (transitions off so the
      // return is a cut, not a reverse animation).
      setTimeout(() => {
        el.style.transition = "none";
        applyTargetState(el, to!, {
          left: base.left,
          top: base.top,
          rotation: base.rotation,
          scale: 1,
          opacity: base.opacity,
        });
        requestAnimationFrame(() => { el.style.transition = ""; });
      }, (toDelay + toDuration) * 1000 + 700);
    });
  }


  // ═══════════════════════════════════════════════════════════════
  // EXPANDED STATE — full-screen overlay
  // ═══════════════════════════════════════════════════════════════

  // Phone-class reader — decides the sheet fit, the close control, and
  // scrim-tap dismissal. force-mobile lets previews exercise it from a
  // desktop viewport.
  private isMobileReader(): boolean {
    return (
      this.getAttribute("force-mobile") === "1" ||
      window.matchMedia("(max-width: 768px)").matches
    );
  }

  private renderOverlay(): void {
    if (!this.shadowRoot) return;
    const pages = this.pagesData;
    const cfg = this.configData;
    const font = fontMain(cfg);
    const ui = fontUI();
    // The reader is the same floating sheet everywhere; "mobile" only
    // decides the sheet fit (94% vs 88% — see sheetFitPct), the close
    // control, and the scrim-tap-to-close convention. force-mobile
    // lets the designer preview exercise the mobile behavior from a
    // desktop viewport.
    const isMobile = this.isMobileReader();
    // When framed (desktop preview of the mobile variant), the overlay
    // lives inside a host-sized phone frame rather than the full
    // viewport — absolute positioning relative to the shadow host
    // instead of fixed.
    const framed = this.getAttribute("preview-frame") === "1";
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this._reducedMotion = reducedMotion;
    // Fresh overlay → nothing displayed yet; the first updatePages
    // must place the cover without animating a turn from a stale index.
    this._displayedPage = null;
    // …and a fresh read: every page's choreography is owed again.
    this._playedPages.clear();

    // Derive the overlay background from the cover page's bg so the
    // reader chrome harmonizes with the creative's authored palette,
    // tinted *away* from the page color so the page edge still reads
    // as a distinct boundary. Direction depends on luminance —
    // light pages get a darker margin, dark pages get a lighter
    // margin, so contrast is preserved at both ends of the spectrum.
    // Hex parsing only; gradients / named colors fall back to the
    // hardcoded dark default inside buildOverlay.
    // Dim scrim over the publisher's page — the floating magazine
    // sheet reads as a modal: the article stays visible (and
    // recognizable) around the sheet, just pushed back. The pages
    // themselves are opaque (own bg), so only the margin shows the
    // scrim. On mobile the full-bleed pages cover the viewport and the
    // scrim is never seen. (History: started as a cover-derived grey
    // color-mix, then fully transparent per the floating-page
    // direction; the scrim is the middle ground — floating sheet WITH
    // separation from the article so the takeover isn't total.)
    //
    // Scrim everywhere — the reader floats as a modal with the page behind
    // it dimmed but recognizable. The framed preview sits over the faux
    // newspaper article, so a LIGHTER scrim keeps that article readable
    // (dimmed, pushed back) instead of crushing it to flat grey; delivery
    // dims the real publisher page a bit harder. The pages are opaque (own
    // bg) so only the margin/punch shows the scrim; the close/nav glass
    // frosts the dimmed article through it.
    const overlayBg = framed ? "rgba(0,0,0,0.4)" : "rgba(0,0,0,0.55)";
    // The close button + nav arrows hang into the MARGIN (straddling the sheet
    // edge), which sits on a DARK surface in EVERY context — the scrim
    // (rgba(0,0,0,0.55)) in delivery, and the dim modal / dark #44464c screen
    // behind the framed preview. So keep them light-on-dark (and the close
    // pill's frosted glass) everywhere, regardless of cover luminance: that's
    // the "close button I can't see on dark" fix, and it makes the PREVIEW
    // match the delivered ad.
    const marginOnLight = false;
    // Close-button label follows the creative's content language
    // (Japanese content → 「閉じる」, otherwise "Close"). JA/EN for now.
    const closeLabel = pickCloseLabel(pages);
    const overlay = buildOverlay({ font, framed, background: overlayBg });
    // Same tone as the scrim, so the rotation letterbox (see
    // latchRootBg) is indistinguishable from the overlay margin.
    if (!framed) this.latchRootBg(overlayBg);
    // Paper-back stock colour: one CSS var recolours every peeled surface
    // (flap, dog-ear tease, folded corner) while their fiber/mottle/sheen
    // texture layers ride on top unchanged. Unset → the default warm tone.
    // Same alpha-carrying resolution as the collapsed render (keyed to the
    // cover page's bg) so a translucent creative's page-turn backs match
    // its flap instead of flipping back to opaque in the reader.
    const overlayBackStock = paperBackStock(cfg.paperBackColor, pages[0]?.bg);
    if (overlayBackStock) overlay.style.setProperty("--paper-back-color", overlayBackStock);
    // Navigation gestures, unified across touch AND mouse via pointer
    // events (touch fires pointer* with pointerType "touch"; desktop and
    // the framed mobile-preview on a PC use mouse). Two gestures share
    // one pointerdown→up path:
    //
    //   • Interactive peel — a drag starting in the BOTTOM HALF of the
    //     sheet grabs the page; the fold sticks to the thumb (movePeel)
    //     and release commits past the threshold or springs back.
    //   • Threshold swipe — any other horizontal drag drives next/prev
    //     on release (50px). next() past the last page auto-collapses.
    //
    // Peel engagement is DEFERRED until the pointer actually moves past a
    // small slop: a tap (no movement) falls straight through to whatever
    // control is under it — the close pill straddles the sheet's bottom
    // edge (in the grab zone), and a tap on the page navigates to the LP.
    // Capturing the pointer on pointerdown would swallow both. We also
    // never arm on a press that lands directly on a control.
    const PEEL_SLOP = 8;
    let dragStartX: number | null = null;
    let armX = 0;
    let armed = false; // pointerdown was a peel candidate, awaiting slop
    // Swipe/drag turns hold off while a dog-ear tease is mid-tween (the
    // one-per-open demonstration right after the banner is clicked, or a
    // hover tease): both the tease and the interactive peel drive the
    // sheet's clip-path, and a grab mid-tease tears the corner visual.
    // Taps still fall through (controls stay live); only page-turn
    // gestures wait the ~1.2s out.
    const teasing = (): boolean => this._dogEars.some((de) => de.isTeasing());
    overlay.addEventListener("pointerdown", (e) => {
      if (teasing()) { dragStartX = null; armed = false; return; }
      dragStartX = e.clientX;
      armX = e.clientX;
      const tgt = e.target as HTMLElement | null;
      // A press ON a control (close pill, nav arrows, CTA link) is that
      // control's — never a peel.
      armed = !tgt?.closest("a, button, input, select, textarea");
    });
    overlay.addEventListener("pointermove", (e) => {
      if (this._peel) {
        this.movePeel(e.clientX);
        e.preventDefault();
        return;
      }
      if (!armed) return;
      const rtl = resolveReadingRtl(this.configData, this.pagesData);
      const dx = rtl ? e.clientX - armX : armX - e.clientX;
      if (dx <= PEEL_SLOP) return;
      // Slop crossed in the forward direction — try to grab the page from
      // where the press began. One-shot: disarm regardless of outcome.
      armed = false;
      if (this.beginPeel(armX)) {
        try { overlay.setPointerCapture(e.pointerId); } catch { /* older engines */ }
        e.preventDefault();
        this.movePeel(e.clientX);
      }
    });
    const endPointer = (e: PointerEvent): void => {
      armed = false;
      if (this._peel) {
        // The peel owned this gesture — commit-or-spring, no swipe.
        this.endPeel(e.clientX);
        try { overlay.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        dragStartX = null;
        return;
      }
      if (dragStartX === null) return;
      const diff = dragStartX - e.clientX;
      dragStartX = null;
      // A swipe that began just before the tease started still lands
      // here — drop it rather than turning the page under the tween.
      if (teasing()) return;
      if (Math.abs(diff) <= 50) return;
      const swipedLeft = diff > 0;
      // FORWARD is manipulation and belongs to the peel, which can now
      // start anywhere on the sheet — so a forward drag that reaches here
      // is one the peel declined (mid-flight turn, a press that began on
      // a control), and firing a 50px nav turn behind its back is exactly
      // the two-physics split this path used to cause. BACKWARD is not a
      // manipulation at all — the sheet is gone, off past the edge — it is
      // navigation, so a flick and a played animation is the honest form.
      // Reduced motion has no peel at all, so it keeps both directions.
      const rtl = resolveReadingRtl(this.configData, this.pagesData);
      if (swipedLeft === rtl || this._reducedMotion) this.swipeNavigate(swipedLeft);
    };
    overlay.addEventListener("pointerup", endPointer);
    overlay.addEventListener("pointercancel", endPointer);
    // Scroll lock: the overlay owns every touch gesture while the reader
    // is open. touch-action:none (buildOverlay) handles engines with
    // pointer-event gestures; this non-passive preventDefault covers the
    // rest — without it, dragging the reader scrolls the publisher page
    // BEHIND the modal.
    overlay.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
    // A drag shouldn't smear a text selection across the creative.
    overlay.style.userSelect = "none";
    (overlay.style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect = "none";
    // Reading direction drives the deal-in mirror, the dog-ear/peel/nav
    // side, and the counter's corner. Computed once for everything here.
    const readingRtl = resolveReadingRtl(cfg, pages);
    const wrapper = buildExpandWrapper({ cfg, reducedMotion, rtl: readingRtl });
    overlay.appendChild(wrapper);

    // Chrome box: overlays the floating SHEET (same centering + aspect
    // fit), so the nav arrows, close, and page counter sit at the
    // CREATIVE's edges, not the viewport's. The sheet aspect-fits at
    // 88% of the reader, so viewport-anchored chrome would drift far
    // out into the margins; anchoring to this box keeps it on the
    // creative. One reader model on every device now.
    // Mirror createPage's portrait-master selection so the chrome
    // hugs the sheet that actually renders.
    const portrait = pages[0] ? pickExpandedLayout(pages[0]) !== undefined : false;
    const chromeAspect = portrait
      ? "9/16"
      : (pages[0]?.designAspect ?? cfg.designAspect ?? "16/9");
    const chromeBox = document.createElement("div");
    Object.assign(chromeBox.style, {
      position: "absolute",
      inset: "0",
      margin: "auto",
      aspectRatio: chromeAspect,
      // ONE driven dimension; aspect-ratio derives the other — see
      // sheetSizeFor for why setting both squashes the box.
      ...sheetSizeFor(chromeAspect, sheetFitPct(isMobile)),
      pointerEvents: "none",
      zIndex: "100",
    } as Partial<CSSStyleDeclaration>);
    wrapper.appendChild(chromeBox);
    const chromeParent = chromeBox;

    // Close control. Desktop: the labeled pill straddling the sheet's
    // bottom edge. Mobile keeps the ORIGINAL reader's close — a
    // self-contained pill pinned at the viewport's top-left on the
    // scrim (opposite the dog-ear corner; RTL mirrors it), always
    // visible regardless of which page is showing. Both appear in
    // framed previews too, so previews carry the same close control
    // delivery does.
    // Desktop chrome that waits for the enter animation to settle
    // before fading in (populated in the desktop branches below).
    const deferredChrome: HTMLElement[] = [];
    if (isMobile) {
      const closeX = document.createElement("button");
      closeX.className = "mobile-close-x";
      closeX.setAttribute("aria-label", closeLabel);
      Object.assign(closeX.style, {
        position: "absolute",
        top: framed ? "12px" : "max(12px, env(safe-area-inset-top, 0px))",
        [readingRtl ? "right" : "left"]: "12px",
        zIndex: "100",
        height: "40px",
        padding: "0 20px",
        borderRadius: "20px",
        border: "1px solid rgba(255,255,255,0.3)",
        background: "rgba(0,0,0,0.7)",
        color: "rgba(255,255,255,0.95)",
        fontSize: "13px",
        letterSpacing: "2px",
        lineHeight: "1",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        fontFamily: ui,
        boxShadow: "0 4px 14px rgba(0,0,0,0.4)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
      } as Partial<CSSStyleDeclaration>);
      closeX.textContent = closeLabel;
      closeX.addEventListener("click", () => this.closeViaFlight());
      overlay.appendChild(closeX);
      // The original reader's rhythm: hidden while the user interacts,
      // fading in when they pause — a clean beat on expand, then the
      // pill returns after each gesture. (It was scroll-driven in the
      // scroll-stack; touch gestures are the interaction now.)
      closeX.style.transition = "opacity 0.3s ease";
      let pillTimer: number | null = null;
      const setPill = (visible: boolean): void => {
        closeX.style.opacity = visible ? "1" : "0";
        closeX.style.pointerEvents = visible ? "" : "none";
      };
      const schedulePill = (ms: number): void => {
        if (pillTimer !== null) window.clearTimeout(pillTimer);
        pillTimer = window.setTimeout(() => setPill(true), ms);
      };
      overlay.addEventListener("touchstart", (e) => {
        // A tap on the pill itself must not hide it out from under its
        // own click.
        if (e.composedPath().includes(closeX)) return;
        if (pillTimer !== null) window.clearTimeout(pillTimer);
        setPill(false);
      });
      overlay.addEventListener("touchend", (e) => {
        if (e.composedPath().includes(closeX)) return;
        schedulePill(900);
      });
      // A gesture the browser takes over (system edge-swipe, pinch,
      // long-press menu) ends in touchcancel, not touchend — without
      // this the touchstart hide sticks and the pill never returns.
      overlay.addEventListener("touchcancel", () => {
        schedulePill(900);
      });
      setPill(false);
      schedulePill(1200);

      // Gesture hint — a small callout at the bottom, alternating
      // "Swipe to see next page" ⇄ "Tap to see details" (content
      // language, like the close label) on an interval. It keeps
      // coming back until the user's FIRST page turn — on mobile the
      // only navigations are swipe and the corner peel, so a
      // magazine-page-changed event means the gesture has been
      // learned and the hint retires for this reader session.
      // Single-page creatives only get the tap message.
      const ja = closeLabel === "閉じる";
      const hintMsgs =
        pages.length > 1
          ? ja
            ? ["スワイプで次のページへ", "タップして詳細を見る"]
            : ["Swipe to see next page", "Tap to see details"]
          : ja
            ? ["タップして詳細を見る"]
            : ["Tap to see details"];
      const hint = document.createElement("div");
      hint.className = "swipe-hint";
      Object.assign(hint.style, {
        position: "absolute",
        bottom: framed ? "14px" : "max(14px, env(safe-area-inset-bottom, 0px))",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "100",
        height: "32px",
        padding: "0 16px",
        borderRadius: "16px",
        border: "1px solid rgba(255,255,255,0.25)",
        background: "rgba(0,0,0,0.65)",
        color: "rgba(255,255,255,0.92)",
        fontSize: "12px",
        letterSpacing: "1px",
        lineHeight: "1",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        whiteSpace: "nowrap",
        // Informational only — taps pass through to the sheet (CTA).
        pointerEvents: "none",
        fontFamily: ui,
        boxShadow: "0 4px 14px rgba(0,0,0,0.35)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        opacity: "0",
        transition: "opacity 0.4s ease",
      } as Partial<CSSStyleDeclaration>);
      let hintIdx = 0;
      hint.textContent = hintMsgs[0]!;
      overlay.appendChild(hint);
      let hintDone = false;
      let hintTimer: number | null = null;
      const HINT_SHOW_MS = 2600; // message on screen per beat
      const HINT_SWAP_MS = 450;  // fade gap while the text swaps
      const hintCycle = (): void => {
        if (hintDone || !overlay.isConnected) return;
        hint.style.opacity = "1";
        hintTimer = window.setTimeout(() => {
          hint.style.opacity = "0";
          hintTimer = window.setTimeout(() => {
            hintIdx = (hintIdx + 1) % hintMsgs.length;
            hint.textContent = hintMsgs[hintIdx]!;
            hintCycle();
          }, HINT_SWAP_MS);
        }, HINT_SHOW_MS);
      };
      hintTimer = window.setTimeout(hintCycle, 1400); // beat after expand
      // Mid-gesture the hint is clutter — hide it; the cycle re-shows
      // on its next beat if the gesture wasn't a page turn.
      overlay.addEventListener("touchstart", () => {
        if (!hintDone) hint.style.opacity = "0";
      });
      // _expand dispatches an initial page-changed for the cover
      // (pageIndex 0) right after renderOverlay — only a change to a
      // NON-zero page is a real turn, i.e. the gesture was learned.
      const onTurn = (e: Event): void => {
        const d = (e as CustomEvent<{ pageIndex?: number }>).detail;
        if (!d || d.pageIndex === 0) return;
        hintDone = true;
        if (hintTimer !== null) window.clearTimeout(hintTimer);
        hint.style.opacity = "0";
        this.removeEventListener("magazine-page-changed", onTurn);
      };
      this.addEventListener("magazine-page-changed", onTurn);
    } else {
      // Desktop close waits for the enter to finish (see the deferred-
      // chrome reveal below) — chrome fading in while sheets are still
      // dealing reads as clutter arriving mid-ceremony.
      const desktopClose = buildCloseButton({ ui, onClick: () => this.closeViaFlight(), label: closeLabel, onLight: marginOnLight });
      deferredChrome.push(desktopClose);
      chromeParent.appendChild(desktopClose);
    }

    // Close-on-rotate-out (delivery only). The reader is a portrait
    // sheet by design (the 16:9 expanded layout is retired — see
    // pickExpandedLayout), so a PHONE rotated to landscape mid-read
    // renders it as a small card the height of the viewport. Together
    // with the short-viewport tap gate (wireCollapsedClick) — which
    // stops the reader from OPENING into that geometry — this makes the
    // cramped state unreachable: the reader exists only where it fits.
    // The close is INSTANT (_collapse(true)), not the flight: mid-
    // rotation the OS is animating a stretched snapshot, the slot's
    // coordinates are from the old orientation, and the exposed page
    // area shows the site's own background — a flight played into that
    // window renders broken (observed on-device: white bands, a page
    // scrollbar, the close pill cut off). Vanishing synchronously makes
    // the post-rotation frame simply the article again. The collapsed
    // banner is then in a short viewport, so the next tap goes direct
    // to the LP — no dead end. Rotating back and tapping reopens at the
    // cover like any close/reopen; the click beacon is per-serve
    // idempotent so nothing double-counts.
    //
    // Gated on the VIEWPORT being phone-landscape-shaped (short + touch),
    // NOT on isMobileReader: a landscape phone is 844px wide, fails the
    // max-width:768 mobile query, and lands in the DESKTOP chrome branch
    // — so this lives outside the mobile/desktop split. iPads stay ≥744px
    // tall in landscape and desktop windows fail pointer:coarse, so only
    // genuine phone rotation matches. CHANGE-only on purpose: never
    // close at open time, and never for the geometry the reader was
    // deliberately opened into (framed previews are excluded anyway).
    if (!framed) this.closeOnRotateOut(overlay);

    pages.forEach((page, i) => {
      wrapper.appendChild(this.createPage(page, i, cfg));
    });

    // Mobile delivery: tapping the scrim (outside the sheet) dismisses
    // — the universal modal convention, kept from the old mobile
    // scroll-stack reader. A tap that lands on the overlay itself or a
    // page's transparent centering frame is outside the sheet; taps on
    // the sheet (creative, dog-ear, CTA) never bubble with those
    // targets. Delivery only — in a framed preview the surrounding
    // modal/panel owns dismissal. Desktop keeps click-outside inert
    // (deliberate: the close pill + Escape are the exits there).
    if (isMobile && !framed) {
      overlay.addEventListener("click", (e) => {
        const t = e.target as HTMLElement;
        // Outside the sheet, the hit target is the expand-wrapper
        // (page containers are pointer-events:none); the overlay edge
        // and page frames are kept for safety.
        if (
          t === overlay ||
          t.classList.contains("expand-wrapper") ||
          t.classList.contains("magazine-page")
        ) {
          this._collapse();
        }
      });
    }

    // Nav arrows — desktop only, straddling the sheet edges. Mobile
    // keeps the original reader's chrome: swipe + the corner peel are
    // the gestures, and at the 97% mobile fit there's no margin for a
    // straddling arrow anyway. No page counter or dots: nothing is drawn
    // over the creative (GH #495). RTL reading flips each
    // arrow's side + glyph so "next" sits on the left.
    if (!isMobile) {
      for (const direction of ["prev", "next"] as const) {
        const btn = buildNavButton({
          direction,
          onClick: () => (direction === "prev" ? this.prev() : this.next()),
          onLight: marginOnLight,
          rtl: readingRtl,
        });
        deferredChrome.push(btn);
        chromeParent.appendChild(btn);
      }
    }

    // PC chrome enters AFTER the sheets have landed: hold the close pill
    // and nav arrows invisible (and unclickable) until the wrapper's
    // enter animation settles, then fade them in. The settle event also
    // fires from the animation safety net, so the chrome can never be
    // lost to a swallowed animationend. Mobile keeps its own choreography
    // (breathing close pill, gesture hints).
    if (deferredChrome.length > 0) {
      for (const el of deferredChrome) {
        el.style.opacity = "0";
        el.style.pointerEvents = "none";
        el.style.transition = "opacity 0.3s ease";
      }
      overlay.addEventListener(
        "magazine-enter-settled",
        () => {
          for (const el of deferredChrome) {
            el.style.opacity = "1";
            el.style.pointerEvents = "auto";
          }
        },
        { once: true },
      );
    }

    this.shadowRoot.appendChild(overlay);
    if (!framed) promoteToTopLayer(overlay);
    // Two-frame open choreography. Frame 1 does ALL the expensive work
    // invisibly (top-layer first layout, page setup, autofit reflows)
    // while the overlay is still transparent; frame 2 starts the fade.
    // Starting the fade in frame 1 broke Safari: showPopover()'s first
    // style/layout pass blocks the main thread for hundreds of ms AFTER
    // the transition clock starts, so WebKit's first painted frame was
    // already ~93% dark — the light→dark change became a snap, not a
    // fade. Chromium composites the fade off-main-thread and never
    // showed it; costs it one 16ms frame. Measured, not guessed:
    // opacity trajectories 2026-07-19.
    requestAnimationFrame(() => {
      this.updatePages();
      // Auto-fit pass — mirrors the mobile branch so desktop preview
      // also shrinks textFit:"shrink" items to fit their boxes.
      overlay.querySelectorAll<HTMLElement>('[data-autofit="1"]').forEach(autoFitText);
      // Cross-page: unify each field's fitted size to the smallest across pages.
      harmonizeAutofit(overlay);
      // Pre-decode the creative's images before the fade starts. In
      // Chromium the fade is composited, but the dealing sheets' image
      // tiles rasterize on the same raster pipeline — undecoded images
      // made the fade's frame cadence collapse to 25-47ms steps with
      // 30+ luminance jumps (measured 2026-07-19, real creative): the
      // "rattling" light→dark. decode() is off-thread; the 300ms cap
      // means a cold/hung image delays nothing further — the fade just
      // proceeds and that image pops in later, as it always did.
      const pendingDecodes = Array.from(overlay.querySelectorAll("img"))
        .map((im) => (typeof im.decode === "function" ? im.decode().catch(() => {}) : Promise.resolve()));
      const decodeCap = new Promise<void>((r) => window.setTimeout(r, 300));
      void Promise.race([Promise.allSettled(pendingDecodes), decodeCap]).then(() => {
        requestAnimationFrame(() => {
          // Pin the overlay's fade to its own compositor layer for the
          // transition's duration: without the explicit hint Chromium can
          // re-raster the overlay alongside the dealing sheets' tiles and
          // the color ramp inherits their jank. Dropped on transitionend —
          // a permanently-hinted layer wastes memory (same discipline as
          // the wrapper's will-change cleanup).
          overlay.style.willChange = "opacity";
          overlay.addEventListener(
            "transitionend",
            (e) => {
              if (e.target === overlay && e.propertyName === "opacity") overlay.style.willChange = "";
            },
            { once: true },
          );
          overlay.style.opacity = "1";
        });
      });
    });
  }

  private createPage(page: Page, index: number, cfg: BannerConfig): HTMLElement {
    // The expanded reader renders the portrait master on EVERY device
    // as a floating 9:16 sheet with peel turns (swipe or arrows to
    // navigate). See pickExpandedLayout for why the 16:9 desktop
    // master was retired from delivery; it remains the fallback for
    // creatives authored before the portrait unification.
    // The only supported expanded rendering is the authored layout. If it's
    // missing we surface a placeholder rather than falling back to a template
    // the advertiser didn't design.
    const expanded = expandedPage(page);
    if (expanded.layout && expanded.layout.length > 0) {
      return this.createPageFromLayout(expanded, index, cfg);
    }
    const missing = document.createElement("div");
    missing.className = `magazine-page page-${index}`;
    Object.assign(missing.style, {
      position: "absolute",
      inset: "0",
      // Sits over the overlay's dim scrim like a real page does.
      background: "transparent",
      opacity: "0",
      transition: "opacity 0.5s ease",
      pointerEvents: "none",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      color: "#9ca3af",
      fontSize: "14px",
      fontFamily: "system-ui",
    });
    missing.textContent = "This page has no layout.";
    return missing;
  }

  private buildStage(page: Page, cfg: BannerConfig, opts: { video: boolean }): HTMLElement {
    const defaultFont = fontMain(cfg);
    const surface = pageSurface(page);
    const stage = document.createElement("div");
    // .paper-stage: lookup hook for animatePageTurn — during a peel
    // of a dog-eared page, the fold's punch clip moves from the
    // static pageBox onto this element so the notch travels with the
    // peeling sheet (nested clips = intersection with the peel clip).
    stage.classList.add("paper-stage");
    Object.assign(stage.style, {
      position: "absolute",
      inset: "0",
      containerType: "size",
      background: surface.stage,
      overflow: "hidden",
      // The expanded magazine reader is always interactive — a tap
      // navigates to the LP and page-turns are draggable — so the sheet
      // reads as clickable. Set the finger cursor directly on the stage
      // (the element the reader actually hovers) rather than relying on
      // it inheriting from pageBox's CTA-gated cursor, which leaves the
      // sheet showing the default arrow when landing-url resolves late
      // (e.g. in the publisher approval preview). Edit mode keeps the
      // default cursor — the designer canvas isn't a click target.
      cursor: this.editMode ? "default" : "pointer",
    });

    // Full-bleed video behind every layout item, in every expanded
    // view. Inserted first so subsequent layoutItemToNode calls stack
    // on top (DOM order decides z-stack; layout items don't set an
    // explicit z-index).
    const video = opts.video ? applyVideoBg(stage, page.videoBg) : null;
    // "transparent" is pageSurface's posterless fallback — the one case
    // where the page has nothing of its own to show until the clip
    // paints. Borrow the frame the collapsed ad already has decoded.
    if (video && page.videoBg && surface.stage === "transparent") {
      this.underlayCollapsedFrame(stage, video, page.videoBg);
    }
    applyTextureBg(stage, page.textureBg, video);
    applyLogo(stage, this.configData.logo);

    (page.layout ?? []).forEach((item, i) => {
      const node = layoutItemToNode(item, page, defaultFont, i);
      if (node) stage.appendChild(node);
    });

    // Paper grain over the whole composition. Appended after the
    // layout items so it sits on top (they never set z-index);
    // pointer-events:none keeps CTA hit-testing intact. Inside the
    // stage so the dog-ear's punch-out clip applies to it too.
    stage.appendChild(buildGrainOverlay());
    return stage;
  }

  private createPageFromLayout(page: Page, index: number, cfg: BannerConfig): HTMLElement {
    const aspectCss = page.designAspect ?? cfg.designAspect ?? "16/9";
    const surface = pageSurface(page);

    const el = document.createElement("div");
    el.className = `magazine-page page-${index}`;
    // Pages stack absolutely; the active sheet shows, upcoming sheets
    // lie beneath at small offsets (applyStackLayout). Transparent:
    // the sheet floats over the overlay's dim scrim with the
    // publisher's article visible around it — the page container is
    // only a centering frame, not a backdrop.
    Object.assign(el.style, {
      position: "absolute",
      inset: "0",
      background: "transparent",
      opacity: "0",
      transition: "opacity 0.5s ease",
      pointerEvents: "none",
      overflow: "hidden",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
    });

    // pageBox holds the stage + fold affordance together so both
    // share the same dimensions and position. Flex-centering in `el`
    // (for mobile letterboxing and desktop framing) drives pageBox
    // as a whole unit; inside it the fold button lines up with the
    // stage's top-right corner instead of floating in `el`'s corner.
    //
    // On desktop the fold cut-out (and the area behind a turning
    // sheet) reveals the stack's leaf pseudos — i.e. the next page of
    // the magazine — rather than a flat "behind the paper" colour.
    // Mobile keeps the #1a1a1a letterbox surface.
    const pageBox = document.createElement("div");
    Object.assign(pageBox.style, {
      position: "relative",
      aspectRatio: aspectCss,
      // Floating-magazine sizing: the sheet aspect-fits inside the
      // reader so the dimmed page stays visible around it (a sheet
      // that fills the window reads as a takeover, not a magazine
      // lying on the page). Fit is device-classed — 88% desktop, 94%
      // phones (see sheetFitPct). ONE driven dimension; aspect-ratio
      // derives the other — see sheetSizeFor for the squash failure
      // modes this avoids on portrait sheets and narrow viewports.
      ...sheetSizeFor(aspectCss, sheetFitPct(this.isMobileReader())),
      // Transparent so the dog-ear PUNCH and the area beneath a turn
      // see through to the offset leaves / the scrim'd publisher page
      // — not a dark #1a1a1a patch.
      background: "transparent",
    });
    // The STATIC half of the paper treatment: deep ambient shadow +
    // stacked leaves, tinted from the page's own bg so the "rest of
    // the magazine" matches the creative. Stays put during a page
    // turn — only the inner sheet rotates.
    pageBox.classList.add("paper-stack");
    pageBox.style.setProperty("--leaf-bg", surface.leaf);

    // The PEELING half: a thin leaf carrying the creative (stage) and
    // the dog-ear flap. animatePageTurn drives its clip-path per
    // frame during the corner peel — peeling it alone (instead of the
    // whole pageBox) keeps the stack and its shadow grounded, like a
    // real page lifting off a pile.
    const sheet = document.createElement("div");
    Object.assign(sheet.style, {
      position: "absolute",
      inset: "0",
    });
    sheet.classList.add("paper-sheet");

    const stage = this.buildStage(page, cfg, { video: true });

    sheet.appendChild(stage);
    // Dog-ear: fold affordance at the top-right of each expanded
    // page. Unfolded = dotted diagonal where the crease will be.
    // Folded = opaque paper-tone triangle in the bottom-left of the
    // corner area (the flap resting on the page) + the top-right
    // triangle of the corner area is punched out of the page so the
    // reader sees through to the overlay behind. Appended to pageBox
    // (a sibling of stage) so the flap sits outside the stage's
    // clip path and is anchored to the actual page corner, not the
    // outer letterboxed `el` corner.
    //
    // PC uses 12cqmin (min-dim = page height in landscape). Mobile
    // uses a smaller value because min-dim = page width in portrait,
    // and the same 12% reads as a visually larger chunk of the
    // narrower page.
    //
    // Gated on data-can-fold (set by the bootstrap when the campaign
    // opted into CPF and a fold token was minted). Without that
    // surface, buildDogEar isn't invoked at all — the corner doesn't
    // exist on creatives without dog-ear configured.
    if (this.canFold) {
      // Folding any one page bookmarks the entire creative, so every
      // page mounts in the same fold state — `>= 0` means "any page is
      // pinned" rather than the per-page index match used previously.
      //
      // Preview-only shrink: in preview-frame mode (the designer modal +
      // the publisher approval preview) use a subtler corner. Delivered
      // ads never set preview-frame, so real served creatives keep the
      // production sizes.
      // Sized in cqmin of the sheet stage, so the resting corner scales
      // with the floating sheet on every device (the old full-bleed
      // mobile reader had its own tuning; the unified sheet uses the
      // desktop values).
      const framed = this.getAttribute("preview-frame") === "1";
      const dogEarSize = framed ? "7cqmin" : "12cqmin";
      const handle = buildDogEar(
        pageBox,
        dogEarSize,
        this,
        index,
        this.pinnedPageIdx >= 0,
        page.bg,
        resolveReadingRtl(cfg, this.pagesData),
        true, // alignToPeel: px-match the dotted crease to the peel (PC + mobile)
        this.consumeOverlayTease, // one tease per magazine-open, all pages
      );
      // On the rotating sheet, not the static stack — a fold belongs
      // to its page and turns with it.
      sheet.appendChild(handle.wrap);
      this._dogEars.push(handle);
    }
    pageBox.appendChild(sheet);
    el.appendChild(pageBox);

    // Whole-sheet CTA: a deliberate tap anywhere on the sheet opens the
    // landing page in a new tab. This replaces the per-item ctaTarget
    // hotspots — readers expect the ad itself to be the link, and the
    // hotspot model made everything OUTSIDE the (invisible) hotspot a
    // dead zone. ctaTarget survives on items only as a styling hint for
    // the designer.
    //
    // "Deliberate tap" is the load-bearing part — the mobile reader is
    // a scroller, so a drag must never navigate:
    //  - we listen on `click`, which browsers already suppress for
    //    touch gestures that scrolled or stopped a momentum fling,
    //  - plus an explicit pointerdown→click movement gate (12px slop)
    //    for the cases click doesn't cover (mouse drags, slow wobbly
    //    presses that end near where they started on some engines),
    //  - taps on interactive sub-elements (dog-ear corner, links,
    //    buttons) keep their own behavior,
    //  - mid page-turn clicks on desktop don't navigate.
    if (this.getAttribute("landing-url")) {
      pageBox.style.cursor = "pointer";
      let downAt: { x: number; y: number } | null = null;
      pageBox.addEventListener("pointerdown", (e) => {
        downAt = { x: e.clientX, y: e.clientY };
      });
      pageBox.addEventListener("pointercancel", () => { downAt = null; });
      pageBox.addEventListener("click", (e) => {
        const d = downAt;
        downAt = null;
        const t = e.target as HTMLElement | null;
        if (t?.closest(".dogear-corner, a, button")) return;
        // Movement gate. A click with no recorded pointerdown (keyboard
        // / synthetic activation) counts as deliberate.
        if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 12) return;
        if (this._finishTurn) return; // desktop corner-peel in flight
        e.preventDefault();
        e.stopPropagation();
        // Tap-feedback: a brief pressed state on the creative before the
        // new tab opens, so the reader gets confirmation their tap
        // registered. On the stage, NOT the pageBox — applyStackLayout
        // owns pageBox transforms on desktop and a feedback transform
        // there would clobber the stack offsets. In-overlay loading
        // transition is skipped because window.open shifts focus to the
        // new tab. Instant state change for prefers-reduced-motion.
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        stage.style.transition = reduced ? "" : "transform 120ms ease-out, opacity 120ms ease-out";
        stage.style.transform  = "scale(0.96)";
        stage.style.opacity    = "0.85";
        window.setTimeout(() => {
          stage.style.transition = "";
          stage.style.transform  = "";
          stage.style.opacity    = "";
        }, reduced ? 80 : 180);
        this.fireCta();
      });
    }
    return el;
  }

  /** The CTA's non-visual work: perf mark, `cta-click`, the CTA pixel, and
    * the landing page in a new tab. Shared by the reader sheet's tap and the
    * Fold-out poster's tap. No landing-url → nothing to open. */
  private fireCta(): void {
    const ctaHref = this.getAttribute("landing-url") ?? "";
    if (!ctaHref) return;
    if (typeof performance !== "undefined" && performance.mark) {
      performance.mark("pv:cta-tap");
    }
    this.dispatchEvent(new CustomEvent("cta-click", { bubbles: true, composed: true }));
    const ctaTrackingUrl = this.getAttribute("cta-url") ?? "";
    if (ctaTrackingUrl) {
      const pixel = new Image();
      pixel.src = ctaTrackingUrl;
    }
    window.open(ctaHref, "_blank", "noopener,noreferrer");
  }

  // Play a layout item node's motion when its page becomes active:
  // the animationFrom entrance (snap off-pose, tween home) and/or the
  // animationTo end-pose tween. Reads both off dataset (stashed by
  // layoutItemToNode).
  private playItemAnimation(item: HTMLElement): void {
    const baseValues = itemBase(item);
    const from = parseJSON<import("./types").MotionFrom>(item.dataset.animationFrom);
    if (from) this.playEntrance(item, from, baseValues);
    const to = parseJSON<MotionTarget>(item.dataset.animationTo);
    if (!to) return;
    if (prefersReducedMotion()) {
      applyTargetState(item, to, resolveTargetValues(to, baseValues));
      return;
    }
    const delay = targetStartSeconds(to, from);
    setTimeout(() => {
      item.style.transition = transitionFor({ ...to, delay: 0 }, 0.8);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        applyTargetState(item, to, resolveTargetValues(to, baseValues));
      }));
    }, delay * 1000);
  }

  // `animate=false` forces an instant swap (no clock page-turn) — used
  // when an interactive peel has ALREADY played the turn visually and
  // just needs the bookkeeping (stack shift, item anims, counter, nav).
  private updatePages(animate = true): void {
    const overlay = this.shadowRoot?.querySelector<HTMLElement>(".overlay");
    if (!overlay) return;

    const pages = this.pagesData;
    const current = this.currentPage;

    // Paper page-turn: animate real navigation (a from→to pair) when
    // motion is allowed — every device uses the peel now (swipe and
    // arrows both land here). The initial render after expand has
    // _displayedPage === null and just places the cover. A turn
    // already in flight is settled instantly first, so spamming
    // next/prev lands each page in a consistent resting state.
    const prevIdx = this._displayedPage;
    this._displayedPage = current;
    if (this._finishTurn) this._finishTurn();
    const turnFrom =
      animate && prevIdx !== null && prevIdx !== current && !this._reducedMotion
        ? prevIdx
        : null;

    // Physical page stack: upcoming pages are VISIBLE, laid beneath
    // the active sheet at small offsets — peel the top sheet and the
    // next one is literally the sheet beneath; the pile shrinks as
    // you read (and shifts forward one slot after each turn, via the
    // .paper-stack transform transition). This also grounds the
    // dog-ear: the punched corner reveals the next sheet the fold
    // lies on, not a hole to the scrim. During a turn the from/to
    // pair is owned by animatePageTurn; everything else lays out now,
    // and onDone re-lays the full stack.
    const turnPair: Set<number> =
      turnFrom !== null ? new Set([turnFrom, current]) : new Set();
    this.applyStackLayout(overlay, pages.length, current, turnPair);

    pages.forEach((_, i) => {
      const el = overlay.querySelector<HTMLElement>(`.page-${i}`);
      if (!el) return;
      const isActive = i === current;

      if (isActive && this._playedPages.has(i)) {
        // Already read: this page played its choreography when it first
        // opened. Turning back to it shows the page as the reader left
        // it — items at their end pose, no replay, no re-posing at the
        // entrance start.
        this.settleItemAnimations(el);
      } else if (isActive) {
        const playAll = (): void => {
          this._playedPages.add(i);
          el.querySelectorAll<HTMLElement>("[data-anim-item]").forEach((item) => {
            this.playItemAnimation(item);
          });
        };
        if (turnFrom !== null) {
          // A clock turn (arrows/keys) is peeling the sheet above this
          // page RIGHT NOW — playing here runs the choreography beneath
          // the outgoing sheet, spent by the time the page is actually
          // open. Pose the entrance start instead (invisible: the sheet
          // still covers it, and the reveal then shows the START state,
          // same design as the collapsed viewability gate) and play in
          // animatePageTurn's onDone below, when the page IS open.
          this.poseItemAnimationsAtStart(el);
        } else if (
          prevIdx === null && !this._reducedMotion &&
          this.getAttribute("preview-frame") !== "1"
        ) {
          // First layout after expand: the open effect (deal/fade) is
          // still playing over this cover. Hold at the entrance start
          // until the enter settles so the motion greets the reader
          // instead of playing into the effect. magazine-enter-settled
          // bubbles from the expand wrapper with its own safety net
          // (render-overlay), so this can never hold forever. Preview
          // frames keep play-on-render (the designer owns its timing);
          // reduced motion has no choreography to time.
          this.poseItemAnimationsAtStart(el);
          const playedFor = current;
          overlay.addEventListener(
            "magazine-enter-settled",
            () => {
              if (this._expanded && this._displayedPage === playedFor) playAll();
            },
            { once: true },
          );
        } else {
          // Page already revealed — an interactive peel that finished
          // (bookkeeping pass), reduced motion, or a preview frame. The
          // open moment is now.
          playAll();
        }
      } else if (i !== turnFrom) {
        // The outgoing page of a turn keeps its items posed until the
        // sheet has rotated away (reset in onDone) — resetting now
        // would visibly snap them mid-turn.
        // A read page holds its END pose while it waits off-stage: it
        // may be flipped back to, and re-opening it must not stage a
        // replay. Only unread pages reset/pose for their first play.
        if (this._playedPages.has(i)) {
          this.settleItemAnimations(el);
          return;
        }
        this.resetItemAnimations(el);
        // UPCOMING pages (still in the pile) hold their entrance START
        // pose while they wait — the interactive peel progressively
        // reveals the sheet beneath, and resting items there meant the
        // text was ALREADY READ mid-drag, then snapped away and
        // replayed when the turn landed (shown → hidden → shown again).
        // Posed in the pile, the reveal shows the start state and the
        // choreography plays exactly once, at the open. Read pages
        // (behind) stay at rest — they're off the pile and hidden.
        // Reduced motion keeps resting poses everywhere: there is no
        // choreography to time, and off-poses would just hide content.
        if (i > current && !this._reducedMotion) this.poseItemAnimationsAtStart(el);
      }

      const divider = el.querySelector<HTMLElement>(".divider");
      if (divider) divider.style.width = isActive ? "48px" : "0";
    });

    if (turnFrom !== null) {
      const outgoing = overlay.querySelector<HTMLElement>(`.page-${turnFrom}`);
      const incoming = overlay.querySelector<HTMLElement>(`.page-${current}`);
      if (outgoing && incoming) {
        this._finishTurn = animatePageTurn({
          outgoing,
          incoming,
          direction: current > turnFrom ? "next" : "prev",
          rtl: resolveReadingRtl(this.configData, pages),
          onDone: () => {
            this._finishTurn = null;
            // Full stack re-layout: the turned pair lands in its
            // resting slots and the remaining pile shifts forward
            // (the .paper-stack transform transition animates the
            // slide while the page is still settling).
            this.applyStackLayout(overlay, pages.length, current, new Set());
            // The outgoing page has been READ — it keeps the end pose
            // it played into, whichever direction it is flipped back
            // from. Only a page that never played (no motion items,
            // reduced motion, navigated away mid-hold) resets; a PREV
            // turn then sends it back to the pile as upcoming, so
            // re-pose its entrance start — its pile sliver must not
            // flash the copy, and its first open still plays cleanly.
            if (turnFrom !== null && this._playedPages.has(turnFrom)) {
              this.settleItemAnimations(outgoing);
            } else {
              this.resetItemAnimations(outgoing);
              if (turnFrom !== null && turnFrom > current) {
                this.poseItemAnimationsAtStart(outgoing);
              }
            }
            // The page is open NOW — play its motion (posed at the
            // entrance start when the turn began). Skipped when
            // navigation already moved on (spamming next/prev settles
            // this turn instantly and the newer updatePages pass owns
            // the newer page's timing).
            // An already-read incoming page has nothing to play — it
            // was settled at its end pose when the turn began.
            if (this._displayedPage === current && !this._playedPages.has(current)) {
              this._playedPages.add(current);
              incoming.querySelectorAll<HTMLElement>("[data-anim-item]").forEach((item) => {
                this.playItemAnimation(item);
              });
            }
          },
        });
      }
    }

    const prevBtn = overlay.querySelector<HTMLElement>(".nav-prev");
    const nextBtn = overlay.querySelector<HTMLElement>(".nav-next");
    if (prevBtn) prevBtn.style.display = current > 0 ? "flex" : "none";
    if (nextBtn) nextBtn.style.display = current < pages.length - 1 ? "flex" : "none";
  }

  // Lay the desktop pages out as a physical stack: the active sheet
  // on top at the origin, upcoming sheets visible beneath at small
  // diagonal offsets (depth-capped at 2 — deeper pages sit exactly
  // under the depth-2 sheet, fully covered), read pages hidden. The
  // z band stays in single digits so a turn (z 30/20 in paper.ts)
  // and the reader chrome (z 10+) always ride above the pile.
  // `skip` excludes the from/to pair of an in-flight turn, whose
  // visibility belongs to animatePageTurn until its onDone.
  private applyStackLayout(
    overlay: HTMLElement,
    pageCount: number,
    current: number,
    skip: Set<number>,
  ): void {
    // RTL reading: the pile fans to the bottom-LEFT (mirror the x offset)
    // so upcoming sheets peek out on the same side as the peel + dog-ear.
    const rtl = resolveReadingRtl(this.configData, this.pagesData);
    for (let i = 0; i < pageCount; i++) {
      if (skip.has(i)) continue;
      const el = overlay.querySelector<HTMLElement>(`.page-${i}`);
      if (!el) continue;
      const box = el.querySelector<HTMLElement>(".paper-stack");
      const depth = i - current;
      if (depth < 0) {
        // Already read — off the pile.
        el.style.opacity = "0";
        el.style.pointerEvents = "none";
        el.style.zIndex = "";
        if (box) box.style.transform = "";
      } else {
        // Offset caps at depth 2, but z keeps strictly decreasing with
        // RAW depth — pages sharing the capped offset slot must still
        // stack in reading order or a later sibling (equal z, later in
        // DOM) would paint its edge over the nearer sheet.
        const d = Math.min(depth, 2);
        el.style.opacity = "1";
        el.style.pointerEvents = depth === 0 ? "auto" : "none";
        el.style.zIndex = String(Math.max(6 - depth, 1));
        if (box) box.style.transform = d === 0 ? "" : `translate(${(rtl ? -d : d) * 6}px, ${d * 6}px)`;
      }
    }

    // Fold VISUAL only on the top sheet. The bookmark is creative-wide
    // (every page is semantically pinned), but rendering every sheet
    // in the pile folded nests the punched corners into a cascade of
    // ledges tunnelling to the scrim — real paper folds ONE leaf,
    // which lies on the intact corner of the next. Under-sheets render
    // unfolded; the new top sheet inherits the fold at each turn's
    // settle (skip covers the in-flight pair, so the peeling sheet
    // keeps its notch while it lifts).
    const folded = this.pinnedPageIdx >= 0;
    const touchTease =
      !this._reducedMotion && !window.matchMedia("(hover: hover)").matches;
    for (const de of this._dogEars) {
      if (skip.has(de.pageIndex)) continue;
      const isTop = de.pageIndex === current;
      // Under-sheets show NO corner affordance at all — their dashed
      // fold hint would otherwise peek through the top sheet's punch.
      de.wrap.style.visibility = isTop ? "" : "hidden";
      if (folded && isTop) de.applyFolded();
      else de.applyUnfolded();
      // Touch: schedule the corner demonstration when a page becomes
      // the top sheet — the touch counterpart of the hover tease.
      // teasePlayed only stops re-SCHEDULING for the same page; the
      // per-open budget inside peelTease is what limits actual plays
      // to one per magazine-open (flapping on every swipe was too much).
      if (touchTease && isTop && !folded && !de.teasePlayed) {
        de.teasePlayed = true;
        // Fire-time guard: if the reader is already mid-drag when the
        // 350ms delay elapses, the invitation is moot (they are already
        // turning pages) — and playing it would fight the drag for the
        // sheet clip. Skipping does not refund the per-open budget:
        // an engaged reader needs no tease.
        window.setTimeout(() => { if (!this._peel) de.peelTease(); }, 350);
      }
    }
  }

  // Reset a page's animated items to their authored base state so
  // re-entering the page replays the motion. Used for every inactive
  // page on navigation, and for the outgoing page of a paper turn
  // once its sheet has rotated out of view.
  /** Snap a page's motion items to their entrance START pose (no-op for
    * items without animationFrom — they rest at base until their
    * animationTo tween). Used while a page is being revealed (clock turn
    * in flight, open effect still playing) so the reveal shows the start
    * state, never resting items that jump backwards when the deferred
    * playItemAnimation fires — the same design the collapsed canvas's
    * viewability gate uses. */
  private poseItemAnimationsAtStart(pageEl: HTMLElement): void {
    pageEl.querySelectorAll<HTMLElement>("[data-anim-item]").forEach((item) => {
      const from = parseJSON<import("./types").MotionFrom>(item.dataset.animationFrom);
      if (!from) return;
      applyEntranceStart(item, from, itemBase(item));
    });
  }

  private resetItemAnimations(pageEl: HTMLElement): void {
    pageEl.querySelectorAll<HTMLElement>("[data-anim-item]").forEach((item) => {
      applySettledState(item, null, itemBase(item));
    });
  }

  /** Snap a page's motion items to the pose their choreography ENDS in
    * (resting base + any animationTo end state), transitions off. The
    * shape of a page that has already been read: used everywhere a
    * played page is re-staged — turned back to, waiting in the pile
    * after a back-turn, or landing from a turn it already played. */
  private settleItemAnimations(pageEl: HTMLElement): void {
    pageEl.querySelectorAll<HTMLElement>("[data-anim-item]").forEach((item) => {
      applySettledState(item, parseJSON<MotionTarget>(item.dataset.animationTo), itemBase(item));
    });
  }
}

// Dog-ear fold affordance. Lives in the top-right corner of an
// expanded page. Click to toggle folded.
//
// Unfolded: a dotted diagonal line runs from the top-left of the
// corner area to the bottom-right (i.e., where the crease will be).
// Nothing else visible — the page content below isn't obscured.
//
// Folded:
//   1. The bottom-left triangle of the corner area is painted with
//      the opaque paper-tone fold flap.
//   2. Drop-shadow on the flap, offset down-left, so the shadow shows
//      outside the flap's left and bottom edges (the two non-
//      hypotenuse sides) — reading as the lifted paper resting on
//      the page beneath.
//   3. The top-right triangle of the corner area is clipped off the
//      page (the stage) so the reader sees through to whatever is
//      behind the page — the "empty space" where the corner used to
//      be before it got folded away.
interface DogEarHandle {
  wrap: HTMLElement;
  // Which page this corner belongs to — applyStackLayout uses it to
  // show the folded VISUAL only on the top sheet of the desktop pile
  // (placeholder pages don't build a dog-ear, so handle order alone
  // can't be trusted as the page index).
  pageIndex: number;
  applyFolded: () => void;
  applyUnfolded: () => void;
  /** One peel-and-return demonstration of the corner. Hover devices
    * fire it on hover entry; touch devices get it from applyStackLayout
    * on the top sheet (see teasePlayed). Both paths are additionally
    * capped by the banner's per-open tease budget (teaseGate): at most
    * ONE tease plays per magazine-open across all pages. The old
    * per-corner IntersectionObserver fired ALL pages at once in the
    * unified reader, where every sheet occupies the same box. */
  peelTease: () => void;
  teasePlayed: boolean;
  /** True while a tease tween is running — the open-tease on the first
    * page (and hover teases) animate the sheet's clip, and a swipe or
    * drag starting mid-tease would fight it for the same geometry.
    * Gestures wait it out (see the overlay pointer handlers). */
  isTeasing: () => boolean;
}

// ─── Reader-chrome contrast + locale helpers ──────────────────────
//
// The expanded reader's overlay controls (close, nav arrows, page
// counter, dots, dog-ear crease hint) are authored light-on-dark for
// the default #1a1a1a reader. When the creative's authored background
// is light, that low-opacity white chrome blends into it. These pick a
// readable ink direction from the background's luminance.

/** Rec.709 relative luminance (0–1) of a #rrggbb color, or null when
 *  the value isn't 6-digit hex (named colors / gradients fall through). */
function hexLuminance(color: string | undefined): number | null {
  const hex = color?.trim().match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!hex) return null;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** True when a surface is light enough that light-on-dark chrome would
 *  blend in (→ use dark ink). Non-hex backgrounds return false, keeping
 *  the light-on-dark default that matches the reader's #1a1a1a base. */
function isLightSurface(bg: string | undefined): boolean {
  const lum = hexLuminance(bg);
  return lum != null && lum >= 0.5;
}

/** Detects Japanese text (hiragana, katakana, CJK, half-width kana). */
function hasJapanese(s: string): boolean {
  // Hiragana+Katakana (U+3040–30FF), CJK Unified (U+3400–9FFF),
  // half-width katakana (U+FF66–FF9F).
  return /[぀-ヿ㐀-鿿ｦ-ﾟ]/.test(s);
}

// TOP-LAYER promotion (delivery only): position:fixed is computed
// against the nearest transformed/filtered ANCESTOR, so a publisher
// wrapper with transform/will-change traps the reader inside the
// article column (observed: 51% viewport coverage in the hostile
// suite). The Popover API's top layer escapes ancestor transforms,
// overflow clipping, AND z-index stacking in one move. "manual" =
// no light-dismiss and no UA Escape handling (the reader owns its
// exits). Framed previews must stay INSIDE their frames, and
// engines without popover keep today's behavior — same code path,
// just not promoted. Shared by the reader overlay and the Fold-out root.
function promoteToTopLayer(el: HTMLElement): void {
  if (typeof el.showPopover !== "function") return;
  el.setAttribute("popover", "manual");
  // The [popover] UA stylesheet imposes its own box (auto inset,
  // fit-content sizing, border, padding, background: canvas) —
  // neutralize it so the overlay keeps its designed fullscreen
  // scrim geometry. Inline styles win over UA popover rules.
  // Size by inset-STRETCH (auto width/height), never viewport
  // units: 100vh is the LARGE viewport, so with the mobile URL
  // bar visible the overlay overhangs the visible area and the
  // centered sheet's bottom gets clipped — whether that happens
  // depended on scroll position at tap time. Stretch tracks the
  // real layout viewport exactly like the pre-popover
  // fixed+inset:0 overlay did.
  el.style.inset = "0";
  el.style.width = "auto";
  el.style.height = "auto";
  el.style.margin = "0";
  el.style.border = "none";
  el.style.padding = "0";
  try {
    el.showPopover();
  } catch {
    // Already-showing / detached edge states — the element still
    // renders in normal flow, which is the pre-popover behavior.
  }
}

/** The page the expanded views render (reader sheets and the Fold-out poster):
 *  the portrait master as a 9:16 page, or — for creatives authored before
 *  it — the page itself with its 16:9 `layout`. See pickExpandedLayout. */
function expandedPage(page: Page): Page {
  const portrait = pickExpandedLayout(page);
  return portrait ? { ...page, layout: portrait, designAspect: "9/16" } : page;
}

/** Picks the close-button label from the creative's content language.
 *  JA/EN only for now: any Japanese in the page text → 「閉じる」. */
function pickCloseLabel(pages: Page[]): string {
  const text = pages
    .map((p) =>
      [p.headline, p.sub, p.body, p.caption, p.tag, p.ctaLabel]
        .concat((p.layout ?? []).map((it) => (it as { text?: string }).text))
        .filter(Boolean)
        .join(" "),
    )
    .join(" ");
  return hasJapanese(text) ? "閉じる" : "Close";
}

/** All text across the creative's pages — headline/sub/body/etc. plus
 *  every layout item's text. Shared by language + direction detection. */
function collectPageText(pages: Page[]): string {
  return pages
    .map((p) =>
      [p.headline, p.sub, p.body, p.caption, p.tag, p.ctaLabel]
        .concat((p.layout ?? []).map((it) => (it as { text?: string }).text))
        .filter(Boolean)
        .join(" "),
    )
    .join(" ");
}

/** Arabic / Arabic-Supplement / presentation-forms ranges. */
function hasArabic(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}

/** Any text item set to Japanese tategaki (vertical-rl). */
function hasVerticalWriting(pages: Page[]): boolean {
  return pages.some((p) =>
    (p.layout ?? []).some(
      (it) => (it as { writingMode?: string }).writingMode === "vertical-rl",
    ),
  );
}

/** Resolve the reader's RTL flag. config.readingDirection forces it;
 *  "auto" (default) → RTL when the content is Arabic or uses vertical-rl
 *  writing (both read right-to-left). Drives the peel corner, dog-ear
 *  corner, and nav arrows. */
function resolveReadingRtl(cfg: BannerConfig, pages: Page[]): boolean {
  const dir = cfg.readingDirection ?? "auto";
  if (dir === "rtl") return true;
  if (dir === "ltr") return false;
  return hasArabic(collectPageText(pages)) || hasVerticalWriting(pages);
}

function buildDogEar(
  // The page's outer box (.paper-stack on desktop). The fold clips
  // THIS — stack, leaves, sheet, stage, everything — so the punched
  // corner is a hole through the whole magazine to the article
  // behind, not a reveal of some internal surface.
  pageBox: HTMLElement,
  size: string = "12cqmin",
  host: HTMLElement,
  pageIndex: number,
  initiallyFolded: boolean,
  // Page background — the unfolded crease hint is a pale cream that
  // vanishes on light/cream pages, so on a light bg we ink it dark.
  bg?: string,
  // RTL reading (Arabic / vertical) puts the dog-ear on the top-LEFT.
  rtl = false,
  // When true, the resting corner's size is measured from the sheet in
  // PIXELS so its dotted crease lands exactly on the animated peel's
  // crease (cqmin doesn't convert 1:1 to the peel's px geometry). Used
  // on mobile, where the corner should match the auto-peel.
  alignToPeel = false,
  // Check-and-consume budget shared across ALL pages of one magazine
  // open: returns true exactly once, so the reader sees at most one
  // tease per open regardless of how many pages they turn or hover.
  // Absent (designer/standalone contexts) = unlimited, old behavior.
  teaseGate?: () => boolean,
): DogEarHandle {
  // The folded clip punches the corner through the WHOLE pageBox —
  // but a clip-path confines ALL painting to its polygon, so a
  // box-tight polygon would truncate the sheet's contact shadow. The
  // polygon extends 120px beyond the box on all sides and only dips
  // in at the corner notch, which stays cut exactly at the page
  // edge. The region beside the notch is excluded too, so the shadow
  // is notched at the hole — paper that isn't there casts no shadow.
  // RTL mirrors every x across the box (top-right notch → top-left).
  // Parameterised by fold size so the hover hint can interpolate the
  // page's clip-path between unfolded (sz=0, a degenerate notch ≈ full
  // rect) and folded — both 7-point polygons, so clip-path animates
  // smoothly between them.
  const foldClipFor = (sz: string): string => rtl
    ? `polygon(calc(100% + 120px) -120px, ${sz} -120px, ${sz} 0, ` +
      `0 ${sz}, -120px ${sz}, ` +
      `-120px calc(100% + 120px), calc(100% + 120px) calc(100% + 120px))`
    : `polygon(-120px -120px, calc(100% - ${sz}) -120px, calc(100% - ${sz}) 0, ` +
      `100% ${sz}, calc(100% + 120px) ${sz}, ` +
      `calc(100% + 120px) calc(100% + 120px), -120px calc(100% + 120px))`;
  // Peak peel depth, shared by the hover/auto peel and (when alignToPeel)
  // the resting-corner px sync below.
  const PEEL_MAX = 0.09;
  // `let` so alignToPeel can recompute it from the measured px leg.
  let pageClip = foldClipFor(size);

  // Respect prefers-reduced-motion: skip the CSS transitions so the
  // fold/unfold visual change is instant rather than animated. Per
  // spec — accessibility-first, no JS-driven animation either way.
  const reduceMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const wrap = document.createElement("button");
  wrap.type = "button";
  // Lookup hook only (no styling): animatePageTurn measures this box
  // to notch the curling back layer when the page is dog-eared.
  wrap.classList.add("dogear-corner");
  wrap.setAttribute("aria-label", initiallyFolded ? "Unfold page" : "Fold page");
  wrap.dataset.folded = initiallyFolded ? "1" : "0";
  Object.assign(wrap.style, {
    position: "absolute",
    top: "0",
    ...(rtl ? { left: "0" } : { right: "0" }),
    width: size,
    height: size,
    padding: "0",
    margin: "0",
    background: "transparent",
    border: "none",
    cursor: "pointer",
    zIndex: "5",
  });

  // Unfolded hint: dashed diagonal SVG line from top-left to
  // bottom-right of the corner area, previewing where the crease
  // will appear once folded. Geometry matches the fold triangle's
  // hypotenuse exactly. vector-effect=non-scaling-stroke keeps
  // stroke-width + dash lengths in screen pixels regardless of the
  // SVG's scaled-to-fit size.
  const SVG_NS = "http://www.w3.org/2000/svg";
  const hint = document.createElementNS(SVG_NS, "svg");
  hint.setAttribute("viewBox", "0 0 100 100");
  hint.setAttribute("preserveAspectRatio", "none");
  Object.assign(hint.style, {
    position: "absolute",
    inset: "0",
    pointerEvents: "none",
    transition: reduceMotion ? "none" : "opacity 0.2s ease",
  });
  // Crease diagonal: top-left→bottom-right (LTR corner) or
  // top-right→bottom-left (RTL corner). Mirror the x endpoints.
  const diagX1 = rtl ? "100" : "0";
  const diagX2 = rtl ? "0" : "100";
  const hintLine = document.createElementNS(SVG_NS, "line");
  hintLine.setAttribute("x1", diagX1);
  hintLine.setAttribute("y1", "0");
  hintLine.setAttribute("x2", diagX2);
  hintLine.setAttribute("y2", "100");
  // Pale cream reads on dark pages; on a light page it disappears, so
  // ink the crease hint dark instead. Folded flap keeps its paper tone.
  const dogEarOnLight = isLightSurface(bg);
  hintLine.setAttribute("stroke", dogEarOnLight ? "#000000" : "#d9d2bf");
  hintLine.setAttribute("stroke-opacity", dogEarOnLight ? "0.4" : "0.5");
  hintLine.setAttribute("stroke-width", "1.5");
  hintLine.setAttribute("stroke-dasharray", "4 4");
  hintLine.setAttribute("vector-effect", "non-scaling-stroke");
  hint.appendChild(hintLine);
  wrap.appendChild(hint);

  // Folded crease: a solid hairline along the fold diagonal (the
  // dashed hint is hidden while folded). The punched side of the
  // diagonal is clipped off the page entirely, so the line renders
  // its flap-side half — a fine crease right at the cut edge.
  const crease = document.createElementNS(SVG_NS, "svg");
  crease.setAttribute("viewBox", "0 0 100 100");
  crease.setAttribute("preserveAspectRatio", "none");
  Object.assign(crease.style, {
    position: "absolute",
    inset: "0",
    pointerEvents: "none",
    opacity: "0",
    transition: reduceMotion ? "none" : "opacity 0.25s ease",
  });
  const creaseLine = document.createElementNS(SVG_NS, "line");
  creaseLine.setAttribute("x1", diagX1);
  creaseLine.setAttribute("y1", "0");
  creaseLine.setAttribute("x2", diagX2);
  creaseLine.setAttribute("y2", "100");
  creaseLine.setAttribute("stroke", dogEarOnLight ? "#000000" : "#ffffff");
  creaseLine.setAttribute("stroke-opacity", dogEarOnLight ? "0.30" : "0.35");
  creaseLine.setAttribute("stroke-width", "1");
  creaseLine.setAttribute("vector-effect", "non-scaling-stroke");
  crease.appendChild(creaseLine);
  wrap.appendChild(crease);

  // Folded: bottom-left triangle via clip-path. Vertices (0,0),
  // (0,100%), (100%,100%). Its three edges are:
  //   - left edge: x=0 (non-hypotenuse)
  //   - bottom edge: y=100% (non-hypotenuse)
  //   - hypotenuse: diagonal from top-left to bottom-right
  // drop-shadow offset (-2px, 2px) casts shadow outside the left and
  // bottom edges (onto the page surface); the hypotenuse-side shadow
  // falls into the flap body and is covered by the fill.
  const flap = document.createElement("div");
  Object.assign(flap.style, {
    position: "absolute",
    inset: "0",
    // LTR fold = bottom-left triangle; RTL fold = bottom-right triangle.
    clipPath: rtl ? "polygon(100% 0, 100% 100%, 0 100%)" : "polygon(0 0, 0 100%, 100% 100%)",
    background: "transparent",
    filter: "none",
    transition: reduceMotion ? "none" : "background 0.25s ease, filter 0.25s ease",
    pointerEvents: "none",
  });
  // Texture on the folded-over paper back — same grain as the page
  // faces and the peel flap. Hidden until folded (the grain child
  // would otherwise render a noise triangle on the unfolded corner).
  const flapGrain = buildGrainOverlay();
  flapGrain.style.opacity = "0";
  flapGrain.style.transition = reduceMotion ? "none" : "opacity 0.25s ease";
  flap.appendChild(flapGrain);
  wrap.appendChild(flap);

  // ── Hover affordance: a REAL corner peel, reusing the page-turn ──
  // Hovering anywhere on the page lifts the dog-ear's top corner a
  // little, using paper.ts's peel geometry (dogEarPeelFrame): the SHEET
  // is clipped to the kept side (revealing the page beneath) while a
  // `.paper-flap` sibling renders the folded-over corner — exactly the
  // motion of a page turn, just small and reversible. Pointer-fine only
  // (touch taps to fold for real); skipped under reduced-motion / while
  // actually folded. Drives its own rAF so it never touches the WAAPI/
  // CSS state used by applyFolded.
  let peelRaf: number | null = null;
  let peelFlap: HTMLElement | null = null;
  let peelT = 0;
  let peeling = false; // a teaser cycle is in flight
  const stopPeelRaf = (): void => {
    if (peelRaf !== null) { cancelAnimationFrame(peelRaf); peelRaf = null; }
  };
  // Desktop sheets carry `.paper-sheet`; mobile sheets don't (no
  // floating stack), but the dog-ear wrap is a direct child of the sheet
  // either way — so fall back to the parent.
  const peelSheet = (): HTMLElement | null =>
    wrap.closest<HTMLElement>(".paper-sheet") ?? wrap.parentElement;
  // Hard reset — used on real fold/unfold so the hint never lingers.
  const clearPeel = (): void => {
    stopPeelRaf();
    peelT = 0;
    peeling = false;
    const sheet = peelSheet();
    if (sheet) sheet.style.clipPath = "";
    if (peelFlap) { peelFlap.remove(); peelFlap = null; }
  };
  const renderPeel = (sheet: HTMLElement, t: number): void => {
    const r = sheet.getBoundingClientRect();
    const ff = dogEarPeelFrame(t, r.width || 1, r.height || 1, rtl);
    sheet.style.clipPath = ff.keptClip ?? "";
    if (peelFlap) {
      if (ff.cutClip) {
        peelFlap.style.display = "block";
        peelFlap.style.clipPath = ff.cutClip;
        peelFlap.style.transform = ff.flapTransform;
      } else {
        peelFlap.style.display = "none";
      }
    }
  };
  const tweenPeel = (to: number, dur: number, onDone?: () => void): void => {
    const sheet = peelSheet();
    if (!sheet) return;
    if (to > 0 && !peelFlap) {
      // The flap is a SIBLING of the sheet (in pageBox), so the sheet's
      // keptClip doesn't clip it away; its own cutClip+transform place it.
      // Above the corner button (z 5): the Fold-out mounts both in
      // .foldout, where a lower flap let the dotted crease hint draw
      // across the folded paper.
      peelFlap = document.createElement("div");
      peelFlap.className = "paper-flap";
      peelFlap.appendChild(buildGrainOverlay());
      Object.assign(peelFlap.style, {
        position: "absolute", inset: "0", display: "none",
        pointerEvents: "none", zIndex: "6",
      });
      pageBox.appendChild(peelFlap);
    }
    stopPeelRaf();
    const from = peelT;
    const startT = performance.now();
    const ease = (u: number): number => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
    const step = (now: number): void => {
      const u = Math.min(1, (now - startT) / dur);
      peelT = from + (to - from) * ease(u);
      renderPeel(sheet, peelT);
      if (u < 1) peelRaf = requestAnimationFrame(step);
      else { peelRaf = null; onDone?.(); }
    };
    peelRaf = requestAnimationFrame(step);
  };

  // Teaser: peel the corner up, hold a beat, then lay it back to the
  // ORIGINAL position so the corner is ready for the user to fold for
  // real. One cycle per hover (guarded), then it rests.
  // After a tease, suppress re-teasing for a randomized 4-8s so the hint reads
  // as occasional/spontaneous instead of firing on EVERY hover (which is just
  // annoying). Re-rolled each time for an organic cadence. (`peeling` only
  // guards the ~1.2s tween itself — this adds the quiet gap after it.)
  let teaseBlockedUntil = 0;
  const peelTease = (): void => {
    const now = Date.now();
    if (peeling || wrap.dataset.folded === "1" || !peelSheet() || now < teaseBlockedUntil) return;
    // Per-open budget LAST, after the cheap guards — a skipped attempt
    // (mid-peel, already folded) must not burn the open's single tease.
    if (teaseGate && !teaseGate()) return;
    teaseBlockedUntil = now + 4000 + Math.random() * 4000;
    peeling = true;
    // 2× slower than before (240/160/200 → 480/320/400) so the peel reads
    // as a gentle invitation rather than a quick twitch.
    tweenPeel(PEEL_MAX, 480, () => {
      window.setTimeout(() => {
        tweenPeel(0, 400, clearPeel); // back to flat + drop the flap/clip
      }, 320);
    });
  };

  // Visual application factored out so we can render a pre-folded
  // page on initial mount (honored pin) without going through a click.
  const applyFolded = (): void => {
    clearPeel(); // a real fold supersedes any hover peel in progress
    // Clip the whole pageBox: the punched corner is a hole through
    // the magazine (stack, leaves, sheet, content) to the article
    // behind it. The flap sits on the kept side of the diagonal, so
    // it survives the clip.
    pageBox.style.clipPath = pageClip;
    // -webkit-clip-path isn't in the standard CSSStyleDeclaration
    // typings, so go through setProperty to avoid an `any` cast.
    pageBox.style.setProperty("-webkit-clip-path", pageClip);
    // Back of the folded corner: the magazine's shared paper stock
    // (same textured fill as the peel flap — every page's back is the
    // same paper), with a sheen brightest at the crease.
    // Sheen brightest at the crease — mirror the gradient angle for RTL.
    const flapSheen = rtl
      ? "linear-gradient(135deg, rgba(255,255,255,0.30), rgba(255,255,255,0) 55%)"
      : "linear-gradient(225deg, rgba(255,255,255,0.30), rgba(255,255,255,0) 55%)";
    flap.style.background = paperBackBackground(flapSheen);
    flap.style.backgroundBlendMode = PAPER_BACK_BLEND;
    flapGrain.style.opacity = "0.05";
    // A folded flap rests ON the page, so it casts a real shadow
    // underneath — offset down-left (toward the page) for a top-right
    // fold. drop-shadow because the flap is clipped to a triangle —
    // it traces the clipped silhouette; box-shadow would draw around
    // the full element box. Two layers: a tight contact shadow at the
    // crease + a softer ambient falloff.
    // Shadow offsets toward the page (down + away from the fold edge):
    // down-left for a top-right fold, down-right for a top-left (RTL) fold.
    flap.style.filter = rtl
      ? "drop-shadow(4px 5px 4px rgba(0,0,0,0.45)) drop-shadow(10px 14px 14px rgba(0,0,0,0.30))"
      : "drop-shadow(-4px 5px 4px rgba(0,0,0,0.45)) drop-shadow(-10px 14px 14px rgba(0,0,0,0.30))";
    // Fold triangle takes over; hide the hint, show the crease.
    hint.style.opacity = "0";
    crease.style.opacity = "1";
    wrap.setAttribute("aria-label", "Unfold page");
    // Keep the folded flag in sync with the VISUAL state. syncCornerToPeel
    // (and the click toggle) read dataset.folded; if it lingers at "1" on
    // a sheet we've visually unfolded, the corner observer re-clips it —
    // which is exactly how a reopened pin folded every under-sheet (each
    // mounts folded="1", applyStackLayout unfolds the under-sheets but
    // left the flag set, so the observer punched the fold back through
    // them to the scrim instead of resting on the next sheet).
    wrap.dataset.folded = "1";
  };
  const applyUnfolded = (): void => {
    clearPeel();
    pageBox.style.clipPath = "";
    pageBox.style.removeProperty("-webkit-clip-path");
    flap.style.background = "transparent";
    flap.style.filter = "none";
    flap.style.transform = "";
    flapGrain.style.opacity = "0";
    hint.style.opacity = "1";
    crease.style.opacity = "0";
    wrap.setAttribute("aria-label", "Fold page");
    wrap.dataset.folded = "0";
  };

  // Hover corner-peel — fires when the pointer enters the PAGE (so the
  // hint is easy to notice anywhere on the creative), not just the tiny
  // corner. Pointer-fine devices only (touch taps to fold for real);
  // skipped under reduced-motion / while actually folded.
  const supportsHover =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: hover)").matches;
  if (!reduceMotion && supportsHover) {
    // Pointer devices: one peel-and-return teaser per hover entry; then
    // it rests so the user can fold the corner themselves. Touch
    // devices get the teaser from applyStackLayout instead — top sheet
    // only, once. (An IntersectionObserver per corner did this when the
    // mobile reader was a scroll-stack; with every sheet stacked in the
    // same box, it fired all pages simultaneously on open.)
    pageBox.addEventListener("pointerenter", peelTease);
  }

  // alignToPeel (mobile): size the resting corner from the sheet in px so
  // its dotted crease lands exactly on the animated peel's crease. cqmin
  // doesn't convert 1:1 to the peel's px geometry, so measure + match,
  // and keep it matched across resize/rotate.
  if (alignToPeel) {
    const syncCornerToPeel = (): void => {
      const sheet = peelSheet();
      if (!sheet) return;
      // Measure the sheet's UNTRANSFORMED layout box (offsetWidth/Height),
      // NOT getBoundingClientRect — the rect bakes in ancestor transforms.
      // The CRT power-on entrance holds the wrapper at scaleY(0.005) for
      // the first ~500ms, so a getBoundingClientRect taken in the opening
      // rAF reported a ~0px-tall sheet and sized the corner to a degenerate
      // leg: no dotted crease, no hit area, so a tap on the corner fell
      // through to the sheet and fired the CTA (→ LP). Worse, the
      // ResizeObserver below watches layout size (transform-invariant), so
      // it never re-fired when the animation settled — only a real window
      // resize did, which is why the corner "appeared on resize". The wrap
      // is a px child of the sheet, so its leg belongs in the sheet's own
      // pre-transform space, which is exactly what offset metrics give; at
      // rest this equals the old rect value, so non-CRT creatives are
      // unchanged.
      const sw = sheet.offsetWidth;
      const sh = sheet.offsetHeight;
      if (!sw || !sh) return;
      const leg = Math.min(sw, sh) * PEEL_MAX * DOGEAR_PEEL_TRAVEL;
      wrap.style.width = `${leg}px`;
      wrap.style.height = `${leg}px`;
      pageClip = foldClipFor(`${leg}px`); // real-fold clip uses the same leg
      if (wrap.dataset.folded === "1") {
        pageBox.style.clipPath = pageClip;
        pageBox.style.setProperty("-webkit-clip-path", pageClip);
      }
    };
    requestAnimationFrame(syncCornerToPeel);
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(syncCornerToPeel);
      requestAnimationFrame(() => { const s = peelSheet(); if (s) ro.observe(s); });
    }
  }

  if (initiallyFolded) applyFolded();

  // A mouse press must not focus the corner: a focused button rings blue
  // on the next keypress (even a screenshot shortcut). Tab still focuses
  // it, with its ring, for keyboard users (GH #539).
  wrap.addEventListener("mousedown", (e) => e.preventDefault());
  wrap.addEventListener("click", (e) => {
    e.stopPropagation();
    const folded = wrap.dataset.folded === "1";
    const eventName = folded ? "dogear-unfold" : "dogear-fold";
    // Apply state is handled at the banner host so all pages stay in
    // sync — folding any one page bookmarks the whole creative, so
    // every page should mount/render in the same fold state. The host
    // listener calls applyFolded/applyUnfolded on every dog-ear it
    // built.
    //
    // Bubble + composed so the bootstrap (outside the shadow root)
    // also sees the event and persists the pin / POSTs /v1/dogear-event.
    host.dispatchEvent(new CustomEvent(eventName, {
      bubbles:  true,
      composed: true,
      detail:   { page: pageIndex },
    }));
  });

  return { wrap, pageIndex, applyFolded, applyUnfolded, peelTease, teasePlayed: false, isTeasing: () => peeling };
}

// ─── Brand logo overlay ────────────────────────────────────────────
//
// A single creative-wide logo rendered ON TOP of the layout in every
// mode and on every page, at the position carried by BannerConfig.logo
// (percent of the design box). Always object-fit:contain so it never
// crops. pointer-events:none so it doesn't block clicks/drags.
function applyLogo(container: HTMLElement, logo: BannerConfig["logo"]): HTMLImageElement | null {
  if (!logo || !logo.src) return null;
  const img = document.createElement("img");
  img.src = logo.src;
  img.alt = "";
  img.className = "pv-logo";
  Object.assign(img.style, {
    position: "absolute",
    left: `${logo.left}%`,
    top: `${logo.top}%`,
    width: `${logo.width}%`,
    height: `${logo.height}%`,
    objectFit: "contain",
    pointerEvents: "none",
    zIndex: "50",
  });
  container.appendChild(img);
  return img;
}

// ─── Page surface ──────────────────────────────────────────────────
//
// What an expanded page paints underneath its layout: the `stage`
// background (the creative's own surface) and the `leaf` tone the sheet
// beneath it carries (PAPER_CSS .paper-sheet / .paper-stack). They move
// together — a stage that stops painting the page colour while the sheet
// under it keeps painting it has changed nothing.
//
// A video background IS the page's surface, so the page paints no colour
// of its own under it. The authored `bg` would only ever show in the gap
// before the clip decodes its first frame — a flash of flat colour that
// reads as a broken page, worst on the cover of a multi-page creative
// where that gap is the reader's first sight of the ad. What fills the
// gap instead is the video's own poster (the publish transcode writes one
// for every clip), framed exactly as the clip will be, so the page opens
// on the film's first frame and the video starts moving underneath it.
//
// A posterless draft falls through to transparent — the dimmed article
// showing through, which reads as paper settling rather than a
// mis-rendered page. That is the fallback rather than the rule because
// the sheets BENEATH this one stay face-up in the pile (the dog-ear punch
// reveals them by design — see updatePages), so a fully transparent cover
// shows the next page's copy through itself until the clip paints.
//
// A TRANSLUCENT clip (opacity < 1) keeps the authored colour: there the
// author is deliberately mixing the video into the page's background, so
// the colour is part of the composition, not something the video hides.
export function pageSurface(page: Page): { stage: string; leaf: string } {
  const colour = page.bg ?? "#0a0a0b";
  if (!videoCoversPage(page.videoBg)) return { stage: colour, leaf: colour };
  return { stage: posterBackground(page.videoBg) ?? "transparent", leaf: "transparent" };
}

/** True when the clip is the page's WHOLE surface — so nothing the page
  * paints under it is ever meant to be seen. A translucent clip is not:
  * there the author is mixing the video into the page's own background. */
function videoCoversPage(videoBg: VideoBg | undefined): boolean {
  return !!videoBg?.src && (videoBg.opacity ?? 1) >= 1;
}

/** CSS background that paints the clip's poster, framed exactly as the
  * clip will be, so the hand-off from still to moving image doesn't shift
  * the picture. Null when there is no poster to paint (or the clip isn't
  * the whole surface). Callers must apply it as an inline style, NEVER
  * interpolated into a <style> block: the URL comes from creative JSON,
  * and a `</style>` inside it would close the element and let markup in. */
function posterBackground(videoBg: VideoBg | undefined): string | null {
  if (!videoCoversPage(videoBg) || !videoBg?.poster) return null;
  // url() takes a quoted string; escape what would close it early.
  const src = videoBg.poster.replace(/["\\]/g, "\\$&");
  return `url("${src}") center / ${videoBg.fit === "contain" ? "contain" : "cover"} no-repeat`;
}

// ─── Video background ──────────────────────────────────────────────
//
// Full-bleed per-page video that renders behind every layout item in
// every mode (collapsed PC / mobile, all IAB sizes). Called from both
// render paths — pass the container that holds the layout items
// (.design-box in collapsed, stage in expanded) and the VideoBg spec.
// Returns the inserted <video> (or null) so callers can keep a handle
// if they want to wire additional behavior.
function applyVideoBg(container: HTMLElement, videoBg: VideoBg | undefined): HTMLVideoElement | null {
  if (!videoBg || !videoBg.src) return null;
  const fit: "cover" | "contain" = videoBg.fit ?? "cover";
  const opacity = videoBg.opacity ?? 1;
  const loop = videoBg.loop ?? true;
  const muted = videoBg.muted ?? true;
  const autoplay = videoBg.autoplay ?? true;

  const video = document.createElement("video");
  video.src = videoBg.src;
  if (videoBg.poster) video.poster = videoBg.poster;
  video.muted = muted;
  if (autoplay) video.autoplay = true;
  // Loop attribute only when no explicit trim window — trim-loop logic
  // below takes over in that case so the native loop doesn't fight it.
  const hasTrim = typeof videoBg.inSec === "number" || typeof videoBg.outSec === "number";
  if (loop && !hasTrim) video.loop = true;
  video.playsInline = true;
  // iOS requires the `playsinline` attribute in markup form, not just
  // the DOM property — set it explicitly so inline playback works
  // across browsers.
  video.setAttribute("playsinline", "");
  if (muted) video.setAttribute("muted", "");
  Object.assign(video.style, {
    position: "absolute",
    inset: "0",
    width: "100%",
    height: "100%",
    objectFit: fit,
    opacity: String(opacity),
    pointerEvents: "none",
    zIndex: "0",
  });

  if (hasTrim) {
    const inSec = typeof videoBg.inSec === "number" ? Math.max(0, videoBg.inSec) : 0;
    const outSec = typeof videoBg.outSec === "number" ? videoBg.outSec : undefined;
    video.addEventListener("loadedmetadata", () => {
      if (inSec > 0) {
        try { video.currentTime = inSec; } catch { /* ignore seek errors on unsupported codecs */ }
      }
    });
    if (outSec !== undefined) {
      video.addEventListener("timeupdate", () => {
        if (video.currentTime >= outSec) {
          if (loop) {
            try { video.currentTime = inSec; } catch { /* seek races can throw on some browsers */ }
            video.play().catch(() => { /* autoplay can be denied without user gesture */ });
          } else {
            video.pause();
          }
        }
      });
    }
  }

  // First child of the container so subsequent layout items stack on
  // top. Items use position:absolute without explicit z-index, so DOM
  // order decides the stack.
  container.insertBefore(video, container.firstChild);

  // Explicit play for autoplay=true browsers that gate on a play()
  // call (Safari sometimes refuses to start when only the attribute
  // is present). Swallow the promise rejection — if autoplay is denied
  // the poster still shows and the user gets something visible.
  if (autoplay) {
    video.play().catch(() => { /* autoplay policy may refuse without mute+gesture */ });
  }

  return video;
}

// ─── Texture background ────────────────────────────────────────────
//
// Full-bleed per-page image texture that renders behind every layout
// item in every mode. Mirrors applyVideoBg's call contract: pass the
// container that holds the layout items plus the TextureBg spec, and
// the video node (if any) so the texture stacks just above the video
// and the solid bg color but below the layout items. Returns the
// inserted layer (or null). Exported for unit tests.
export function applyTextureBg(
  container: HTMLElement,
  textureBg: TextureBg | undefined,
  afterNode: Node | null,
): HTMLElement | null {
  if (!textureBg || !textureBg.src) return null;
  const mode: "tile" | "cover" = textureBg.mode ?? "tile";
  const opacity = textureBg.opacity ?? 1;

  const layer = document.createElement("div");
  Object.assign(layer.style, {
    position: "absolute",
    inset: "0",
    // JSON.stringify quotes the URL so commas/parens/spaces in the CDN
    // path can't break out of the url() token.
    backgroundImage: `url(${JSON.stringify(textureBg.src)})`,
    opacity: String(opacity),
    pointerEvents: "none",
    zIndex: "0",
  });
  if (mode === "cover") {
    layer.style.backgroundSize = "cover";
    layer.style.backgroundRepeat = "no-repeat";
    // Focal point: which part of the image stays visible under the crop.
    const fx = Math.max(0, Math.min(100, textureBg.focusX ?? 50));
    const fy = Math.max(0, Math.min(100, textureBg.focusY ?? 50));
    layer.style.backgroundPosition = `${fx}% ${fy}%`;
  } else {
    layer.style.backgroundRepeat = "repeat";
    // Fixed px tile size keeps the pattern's physical scale constant as
    // the fluid creative grows (it just tiles more); "auto" = natural.
    layer.style.backgroundSize =
      typeof textureBg.scale === "number" && textureBg.scale > 0
        ? `${textureBg.scale}px`
        : "auto";
  }
  if (textureBg.blend && textureBg.blend !== "normal") {
    layer.style.mixBlendMode = textureBg.blend;
  }

  // Stack just above the video (afterNode), below the layout items.
  // Both video and items sit at the z-index:0 level, so DOM order
  // decides the paint order (see applyVideoBg's note).
  if (afterNode && afterNode.parentNode === container) {
    container.insertBefore(layer, afterNode.nextSibling);
  } else {
    container.insertBefore(layer, container.firstChild);
  }
  return layer;
}
