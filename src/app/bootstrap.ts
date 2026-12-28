/**
 * Minimal bootstrap (weather-even-g2-style):
 *   1. Initialise bridge (6s timeout, mock-mode fallback inside bridge).
 *   2. Restore saved game, build store.
 *   3. setupPage once, falling back to a rebuild (a WebView reload finds the old page
 *      still registered); populate activeContainerIds. If the page is still missing,
 *      each user input tries the rebuild again.
 *   4. Subscribe events behind a single re-entrancy boolean.
 *   5. store.subscribe → scheduler.schedule (single-in-flight + queue-one-more);
 *      navigation-only changes debounce image tiles (text stays live). A frame with a
 *      failed send is re-sent on a short timer, a few times, without waiting for input.
 *   6. Debounced autosave on game/setting change.
 *   7. DISMISS_MESSAGE timer driven by transient ui.message state.
 *
 * No watchdogs, no priority queue, no bridge reinit, no flush-stall/hang detection,
 * no idle visual reconcile, no suspension guard. SDK + native layer own BLE health.
 */
import { OsEventTypeList, waitForEvenAppBridge, type EvenHubEvent } from "@evenrealities/even_hub_sdk";
import { createStore } from "../state/store";
import { initialState } from "../state/reducer";
import { EvenHubBridge } from "../evenhub/bridge";
import { resetActiveContainers } from "../evenhub/active-containers";
import {
  ALL_CONTAINER_IDS,
  WIN_ANIMATION_CONTAINER_IDS,
  composeStartupPage,
  composeInputModePage,
  composeWinAnimationPage,
} from "../render/page";
import { sendFrame, resetSendMemo, type SendFrameStats } from "../render/send";
import {
  isPerfLoggingEnabled,
  markPerfSessionStart,
  perfLogLazy,
  perfNowMs,
  getLastInputTrace,
  recordInput,
} from "../perf/log";
import { isLinkCongested } from "../evenhub/congestion";
import { renderFrame, resetFrameMemo } from "../render/frame";
import { createScheduler } from "./scheduler";
import { createEventGuard } from "./event-guard";
import { mapEvenHubEvent } from "../input/action-map";
import { resetTapCooldown } from "../input/gestures";
import { loadGame, saveGame } from "../storage/save-game";
import type { ThemeSdk } from "../storage/theme-storage";
import { whenCardAssetsReady, whenCardSuitAssetsReady } from "../render/card-canvas";
import { activateKeepAlive, isKeepAliveActive } from "../utils/keep-alive";
import { error as logError } from "../utils/logger";
import type { GameState } from "../game/types";
import { WIN_ANIMATION_TICK_MS, WIN_BOARD_HOLD_MS } from "../state/constants";

const AUTOSAVE_DEBOUNCE_MS = 500;

/**
 * DEV EXPERIMENT — run the compressMode A/B harness instead of the game. Flip to
 * true LOCALLY (with PERF_LOG_DOM_ENABLED on), rebuild, read the [Perf][CompressAB]
 * [Summary] lines on-device, then flip back. Default false; the harness module is
 * only imported when this is on, so it stays out of normal builds.
 */
const COMPRESS_AB_TEST_ENABLED = false;
const MESSAGE_DISMISS_MS = 1500;
const IMAGE_COOLDOWN_MS = 250;
/** Navigation image cooldown while the BLE link is congested (see congestion.ts). */
const CONGESTED_IMAGE_COOLDOWN_MS = 750;
/** Delay before flushing tiles a congested (maxTiles-capped) frame left unsent. */
const CONGESTED_REFLUSH_DELAY_MS = 400;
/**
 * Waits before re-sending a frame whose text or tiles failed or timed out. They add
 * up to 55 s because congestion lasts 30-70 s (see congestion.ts). After the last one
 * nothing more is tried until the next state change.
 */
const RESEND_DELAYS_MS: ReadonlyArray<number> = [1000, 3000, 6000, 15_000, 30_000];

/** Resolve an OsEventTypeList value to its enum name for log lines. */
function eventTypeName(et: number | undefined): string {
  if (et === undefined || et === null) return "none";
  return (OsEventTypeList as unknown as Record<number, string>)[et] ?? String(et);
}

/** One-line descriptor of a host event, for perf-log correlation. */
function describeEvenHubEvent(event: EvenHubEvent): string {
  if (!event) return "kind=null";
  if (event.sysEvent) return `kind=sys type=${eventTypeName(event.sysEvent.eventType)}`;
  if (event.listEvent) {
    const item = event.listEvent.currentSelectItemIndex ?? -1;
    return `kind=list type=${eventTypeName(event.listEvent.eventType)} item=${item}`;
  }
  if (event.textEvent) return `kind=text type=${eventTypeName(event.textEvent.eventType)}`;
  if (event.menuItemClickEvent) return `kind=menu itemID=${event.menuItemClickEvent.itemID ?? -1}`;
  if (event.audioEvent) return "kind=audio";
  const keys = Object.keys(event);
  return `kind=other keys=${keys.length > 0 ? keys.join(",") : "-"}`;
}

export async function initApp(connectTheme?: (sdk: ThemeSdk) => void): Promise<void> {
  // Pre-warm the perf sinks and stamp the session boundary before any
  // instrumented path can log (no-op when perf logging is disabled).
  markPerfSessionStart();

  const hub = new EvenHubBridge();
  await hub.init();

  // Dev-only visual-test fixtures (?fixture=runs). Must run after hub.init() —
  // touching the bridge before the SDK handshake breaks page creation — and
  // before loadGame() reads the save. The typeof guard keeps node-environment
  // tests (where vitest sets DEV=true but there is no window) off this branch.
  if (
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("fixture")
  ) {
    const { applyDevFixtureFromUrl } = await import("./dev-fixture");
    await applyDevFixtureFromUrl();
  }

  const saved = await loadGame();
  const initial = saved
    ? { ...initialState, game: saved.game, ui: { ...initialState.ui, moveAssist: saved.moveAssist } }
    : undefined;
  const store = createStore(initial);
  let lastPersistedSnapshot: { game: GameState; moveAssist: boolean } | null = saved
    ? { game: saved.game, moveAssist: saved.moveAssist }
    : null;

  // Image-tile sends are ~0.3-0.7s over BLE; text is cheap. During rapid
  // navigation (spam-swipe) we push text every change for live feedback but
  // suppress image tiles, then flush one image once input stops for
  // IMAGE_COOLDOWN_MS. Material changes (a move/draw/setting) bypass this.
  //
  // renderSeq is the "latest board wins" sequence: EVERY state-driven schedule
  // bumps it, and an in-flight frame aborts its remaining image tiles when it
  // observes a newer sequence — a move must not queue behind a stale flush
  // (during link congestion a 3-tile flush can take many seconds).
  let suppressImages = false;
  let imageDeferred = false;
  let renderSeq = 0;
  let imageCooldownTimer: ReturnType<typeof setTimeout> | null = null;
  /** Re-sends used since the last state change or fully delivered frame. */
  let resendCount = 0;
  let shutdownStarted = false;

  const scheduler = createScheduler(async () => {
    try {
      await renderAndSendOnce();
    } finally {
      // This frame's stamps are on the glasses (or the frame failed); either way
      // advance physics now. Arming in `finally` keeps one bad frame from
      // stalling the cascade forever.
      scheduleNextWinAnimationTick();
    }
  });

  async function renderAndSendOnce(): Promise<void> {
    if (shutdownStarted) return;
    const perfEnabled = isPerfLoggingEnabled();
    const frameStartMs = perfEnabled ? perfNowMs() : 0;
    const inputTrace = perfEnabled ? getLastInputTrace() : null;
    const imagesOn = !suppressImages;
    const startSeq = renderSeq;
    const frame = await renderFrame(store.getState());
    const renderDoneMs = perfEnabled ? perfNowMs() : 0;
    let stats: SendFrameStats;
    if (suppressImages) {
      imageDeferred = true;
      stats = await sendFrame(hub, frame, { images: false });
    } else {
      // Abort the image flush if any newer state arrives mid-send (navigation
      // or a move), so fresh updates aren't stuck behind stale image tiles.
      // While the link is congested, cap the frame at one tile: a full flush
      // can take many seconds at degraded send rates, and the remaining tiles
      // are re-flushed below once the tile in flight lands.
      stats = await sendFrame(hub, frame, {
        shouldAbortImages: () => renderSeq !== startSeq,
        maxTiles: isLinkCongested() ? 1 : undefined,
      });
      imageDeferred = renderSeq !== startSeq || stats.tilesRemaining > 0;
    }
    // hub.isReady(): without a bridge (browser/dev) every send "fails"; don't chase those.
    if (hub.isReady() && (stats.textFailed || stats.tilesFailed > 0)) {
      // The send memo has no entry for what failed, so another run sends exactly
      // that. A newer state already has its own run queued. This also replaces the
      // congested re-flush below, which would retry a failing tile without end.
      imageDeferred = true;
      if (renderSeq === startSeq) armResend();
    } else if (stats.tilesRemaining > 0) {
      // Congested partial flush with the user possibly idle: nothing else
      // would push the remaining tiles, so arm a delayed follow-up. Each
      // partial flush re-arms until the frame is fully on the glasses.
      if (!imageCooldownTimer) armImageFlush(CONGESTED_REFLUSH_DELAY_MS);
    } else if (!imageDeferred) {
      resendCount = 0;
    }
    if (perfEnabled) {
      const endMs = perfNowMs();
      perfLogLazy(() => {
        // inputAge is only meaningful when this frame was input-triggered;
        // the analyzer filters stale traces by age.
        const inputPart = inputTrace
          ? ` input=${inputTrace.name}#${inputTrace.seq} inputAge=${(frameStartMs - inputTrace.tMs).toFixed(1)}ms`
          : "";
        return (
          `[Perf][Frame] render=${(renderDoneMs - frameStartMs).toFixed(1)}ms ` +
          `send=${(endMs - renderDoneMs).toFixed(1)}ms images=${imagesOn ? 1 : 0} ` +
          `tiles=${stats.tilesSent} failed=${stats.tilesFailed} skipMemo=${stats.tilesSkippedMemo} ` +
          `skipInactive=${stats.tilesSkippedInactive} skipEmpty=${stats.tilesSkippedEmpty} ` +
          `remaining=${stats.tilesRemaining} aborted=${stats.aborted ? 1 : 0} ` +
          `text=${stats.textSent ? 1 : 0}${inputPart} t=${frameStartMs.toFixed(0)}`
        );
      });
    }
  }

  function clearImageCooldownTimer(): void {
    if (imageCooldownTimer) {
      clearTimeout(imageCooldownTimer);
      imageCooldownTimer = null;
    }
  }

  /**
   * One timer serves the navigation cooldown, the congested re-flush and the
   * re-send of failed parts, so they can never run against each other.
   */
  function armImageFlush(delayMs: number, isResend = false): void {
    clearImageCooldownTimer();
    if (shutdownStarted) return;
    imageCooldownTimer = setTimeout(() => {
      imageCooldownTimer = null;
      // The dialog dismissal or its timeout repaints everything.
      if (isResend && exitDialogPending) return;
      suppressImages = false;
      if (imageDeferred) scheduler.schedule();
    }, delayMs);
  }

  function armResend(): void {
    // A pending flush (navigation cooldown) already covers what failed.
    if (imageCooldownTimer || resendCount >= RESEND_DELAYS_MS.length) return;
    armImageFlush(RESEND_DELAYS_MS[resendCount]!, true);
    resendCount += 1;
  }

  // Force an image-inclusive render+send now (first paint, asset-ready,
  // page rebuild, and material game/settings changes). Bumping renderSeq
  // aborts any in-flight frame's remaining tiles — the follow-up run renders
  // the newest state instead of finishing a stale flush.
  function scheduleWithImages(): void {
    renderSeq += 1;
    suppressImages = false;
    clearImageCooldownTimer();
    scheduler.schedule();
  }

  // Schedule a render once card assets are ready. They may already be ready
  // (callbacks fire immediately) or arrive after setupPage.
  let assetsReadyKinds = 0;
  function onAssetReady(): void {
    assetsReadyKinds += 1;
    // Two callbacks: card images and suit glyphs.
    if (assetsReadyKinds >= 2) {
      scheduleWithImages();
    }
  }
  whenCardAssetsReady(onAssetReady);
  whenCardSuitAssetsReady(onAssetReady);

  // Set up the glasses page. This is the gameplay layout, not the only one: swapToPage
  // rebuilds into the win-animation layout (and back), so the live-container set below
  // is a snapshot that later swaps replace. It is briefly emptied mid-swap.
  // Read it, never assume it stays ALL_CONTAINER_IDS.
  //
  // The startup create works once per glasses session: after a WebView reload it is
  // refused because the previous page is still registered. A rebuild with the same
  // containers and menu takes that page over. (Seen on G2 hardware in our other apps;
  // the SDK docs do not mention it.)
  let setupOk = await hub.setupPage(composeStartupPage());
  if (!setupOk && hub.isReady()) setupOk = await hub.rebuildPage(composeInputModePage());
  /** One of our pages has come up; until then nothing may be sent. */
  let pageUp = setupOk || !hub.isReady();
  /** The last create/rebuild failed: rebuild on the next user input. */
  let pageNeedsRebuild = !pageUp;
  let pageRepair: Promise<void> | null = null;
  if (pageUp) {
    // Populate the live-container set so sendFrame writes through.
    // When the bridge isn't ready (browser/dev), we still allow rendering for tests.
    resetActiveContainers(ALL_CONTAINER_IDS);
    resetSendMemo();
    resetFrameMemo();
  } else {
    logError("[Solitaire] page setup failed — retrying on the next input.");
  }

  // Dev compressMode A/B: take over the session as a dedicated send-latency rig
  // and skip the normal game loop. Runs after setupPage so a live container exists.
  if (COMPRESS_AB_TEST_ENABLED) {
    const { runCompressAbTest } = await import("./compress-ab");
    await runCompressAbTest(hub);
    return;
  }

  // First paint (will await assets if needed via scheduler).
  scheduleWithImages();

  // Asset callbacks can schedule a frame before the glasses page is ready.
  if (connectTheme && hub.isReady()) {
    connectTheme({
      get: async (key) => (await waitForEvenAppBridge()).getLocalStorage(key),
      set: async (key, value) => (await waitForEvenAppBridge()).setLocalStorage(key, value),
    });
  }

  // ----- input -----
  // ----- exit dialog state -----
  // The page stays live under shutDownPageContainer(1). The host can repeat
  // FOREGROUND_ENTER on opening and FOREGROUND_EXIT when the user taps "No".
  let lastExitDialogOpen: number | null = null;
  let exitDialogPending = false;
  let exitDialogSafetyTimeout: ReturnType<typeof setTimeout> | null = null;

  function openExitDialog(): void {
    if (shutdownStarted) return;
    const now = Date.now();
    if (lastExitDialogOpen !== null && now - lastExitDialogOpen < 1000) return;
    lastExitDialogOpen = now;
    if (store.getState().ui.mode === "select_destination") {
      store.dispatch({ type: "CANCEL_SELECTION" });
    }
    exitDialogPending = true;
    if (exitDialogSafetyTimeout) clearTimeout(exitDialogSafetyTimeout);
    exitDialogSafetyTimeout = setTimeout(restoreAfterExitDialog, 20_000);
    void hub.showExitUI();
  }

  function clearExitDialog(): void {
    exitDialogPending = false;
    if (exitDialogSafetyTimeout) {
      clearTimeout(exitDialogSafetyTimeout);
      exitDialogSafetyTimeout = null;
    }
  }

  function restoreAfterExitDialog(): void {
    if (!exitDialogPending) return;
    clearExitDialog();
    if (pageNeedsRebuild) {
      repairPage();
      return;
    }
    // Resend every tile while preserving the cascade's accumulated trail.
    resetSendMemo();
    scheduleWithImages();
  }

  const guardedEventHandler = createEventGuard<EvenHubEvent>((event) => {
    handleSystemSysEvent(event);
    const action = mapEvenHubEvent(event, store.getState());
    if (!action) return;
    if (isPerfLoggingEnabled()) recordInput(action.type);
    if (action.type === "NEW_GAME") resetTapCooldown();
    if (action.type === "OPEN_EXIT_APP_UI") {
      openExitDialog();
      return;
    }
    if (!isKeepAliveActive()) activateKeepAlive();
    store.dispatch(action);
    // After the dispatch: if this input started a page swap, that swap is the rebuild.
    if (pageNeedsRebuild) repairPage();
  });
  const unsubscribeEvents = hub.onEvent((event: EvenHubEvent) => {
    // Log EVERY incoming host event before any guard/mapping: correlating
    // send slowdowns with what the host delivers (foreground swaps, system
    // events — or nothing at all) is the point of this capture.
    // Logs EVERY host event through the on-screen perf console (the retrieval
    // path on hardware). describeEvenHubEvent names menu clicks as `kind=menu
    // itemID=N`, so the native-menu experiment reads out here: enable perf DOM
    // logging alongside NATIVE_MENU_ENABLED and the whole event stream — swipes,
    // presses, any menu-open sysEvent, and the click — is captured and Copy-able.
    perfLogLazy(() => `[Perf][Event] ${describeEvenHubEvent(event)} t=${perfNowMs().toFixed(0)}`);
    guardedEventHandler(event);
  });

  // Webview visibility flips (notification overlays, app backgrounding) are a
  // prime suspect for Chromium timer throttling — stamp every change.
  if (isPerfLoggingEnabled() && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      perfLogLazy(() => `[Perf][Vis] state=${document.visibilityState} t=${perfNowMs().toFixed(0)}`);
    });
  }

  function handleSystemSysEvent(event: EvenHubEvent): void {
    const et = event.sysEvent?.eventType;

    if (et === OsEventTypeList.ABNORMAL_EXIT_EVENT || et === OsEventTypeList.SYSTEM_EXIT_EVENT) {
      clearExitDialog();
      void shutdown();
      return;
    }

    if (et === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
      restoreAfterExitDialog();
    }
  }

  // ----- store effects: render + autosave + message dismiss + image cooldown -----
  let pendingSave: ReturnType<typeof setTimeout> | null = null;
  let pendingMessageDismiss: ReturnType<typeof setTimeout> | null = null;
  let saveInProgress = false;
  let pendingSavePayload: { game: GameState; moveAssist: boolean } | null = null;
  let winAnimationTimer: ReturnType<typeof setTimeout> | null = null;
  let winBoardHoldTimer: ReturnType<typeof setTimeout> | null = null;

  function clearWinAnimationTimer(): void {
    if (winAnimationTimer) {
      clearTimeout(winAnimationTimer);
      winAnimationTimer = null;
    }
  }

  /**
   * Arm the next physics tick, paced by RENDER COMPLETION rather than a wall clock.
   *
   * A fixed interval loses trail: the scheduler is single-in-flight with a queue
   * depth of one, so ticks that fire while a send is in flight get coalesced and
   * their stamps are never drawn — the arc comes out as disconnected fragments.
   * Ticking only after a frame has actually gone out guarantees every stamp is
   * painted exactly once, so the trail stays continuous no matter how slow the
   * link is. A slow link makes the cascade take longer; it can no longer make it
   * come apart.
   */
  function scheduleNextWinAnimationTick(): void {
    if (winAnimationTimer) return;
    if (store.getState().ui.winAnimation?.phase !== "playing") return;
    winAnimationTimer = setTimeout(() => {
      winAnimationTimer = null;
      if (store.getState().ui.winAnimation?.phase !== "playing") return;
      // Never advance physics while a frame is still going out: schedule() would
      // fold this tick into the follow-up slot and its stamps would be dropped.
      // Wait for the in-flight frame instead — the trail must not skip.
      if (scheduler.isBusy()) {
        scheduleNextWinAnimationTick();
        return;
      }
      store.dispatch({ type: "WIN_ANIMATION_TICK" });
    }, WIN_ANIMATION_TICK_MS);
  }

  /**
   * The animation runs on a 2x2 image page so the flying card is visible across
   * the whole board; gameplay runs on the 3-tile page. Swap containers on the
   * way in and out, holding the tick timer until the new page is live so no
   * frame is sent to a container that no longer exists.
   */
  let winAnimationPageActive = false;
  let winAnimationPageSwapInFlight = false;

  async function swapToPage(
    page: ReturnType<typeof composeWinAnimationPage> | ReturnType<typeof composeInputModePage>,
    containerIds: ReadonlyArray<number>
  ): Promise<void> {
    resetActiveContainers([]);
    const ok = await hub.rebuildPage(page);
    pageNeedsRebuild = !ok && hub.isReady();
    if (pageNeedsRebuild) {
      logError("[Solitaire] rebuildPage failed — retrying on the next input.");
      // No page of ours has ever come up, so there is nothing to send to.
      if (!pageUp) return;
    }
    pageUp = true;
    resetActiveContainers(containerIds);
    resetSendMemo();
    resetFrameMemo();
  }

  function rebuildCurrentPage(): Promise<void> {
    return winAnimationPageActive
      ? swapToPage(composeWinAnimationPage(), WIN_ANIMATION_CONTAINER_IDS)
      : swapToPage(composeInputModePage(), ALL_CONTAINER_IDS);
  }

  /** Rebuild the current layout after a failed create or swap. One attempt at a time. */
  function repairPage(): void {
    if (pageRepair || winAnimationPageSwapInFlight || exitDialogPending || shutdownStarted) return;
    pageRepair = (async () => {
      // Never rebuild under a frame still being sent. With no live containers that
      // frame drops its remaining tiles, so this waits for one send at most.
      resetActiveContainers([]);
      await scheduler.idle();
      // Still flagged, so the next input tries again.
      if (exitDialogPending || shutdownStarted) return;
      await rebuildCurrentPage();
      scheduleWithImages();
    })().finally(() => {
      pageRepair = null;
    });
  }

  async function syncWinAnimationPage(useAnimationPage: boolean): Promise<void> {
    if (winAnimationPageSwapInFlight || useAnimationPage === winAnimationPageActive) return;
    winAnimationPageSwapInFlight = true;
    try {
      if (pageRepair) await pageRepair;
      if (useAnimationPage) {
        await swapToPage(composeWinAnimationPage(), WIN_ANIMATION_CONTAINER_IDS);
        winAnimationPageActive = true;
      } else {
        await swapToPage(composeInputModePage(), ALL_CONTAINER_IDS);
        winAnimationPageActive = false;
      }
      // Kick the loop: this render's completion arms the first tick, and each
      // tick's render arms the next. Self-sustaining, one tick per frame.
      scheduleWithImages();
    } finally {
      winAnimationPageSwapInFlight = false;
    }
  }

  store.subscribe((state, prevState) => {
    if (state === prevState) return;

    const gameOrSettingsChanged =
      state.game !== prevState.game || state.ui.moveAssist !== prevState.ui.moveAssist;
    const matchesPersisted =
      lastPersistedSnapshot != null &&
      state.game === lastPersistedSnapshot.game &&
      state.ui.moveAssist === lastPersistedSnapshot.moveAssist;
    if (gameOrSettingsChanged && !matchesPersisted) {
      queueAutosave(state.game, state.ui.moveAssist);
    }

    const winAnimationChanged = state.ui.winAnimation !== prevState.ui.winAnimation;
    resendCount = 0;

    if (gameOrSettingsChanged || winAnimationChanged) {
      // Material change (move/draw/setting), or an animation tick: show the board
      // promptly. Animation frames must NOT take the deferred path below — image
      // suppression would hold back every frame of the cascade.
      scheduleWithImages();
    } else {
      // Navigation/selection-only (spam-swipe): push text immediately for
      // live feedback, defer the image until the user pauses. Bumping the
      // sequence also aborts any image flush already in flight. A congested
      // link gets a longer cooldown so image frames queue less often while
      // per-tile sends run seconds long.
      renderSeq += 1;
      suppressImages = true;
      scheduler.schedule();
      armImageFlush(isLinkCongested() ? CONGESTED_IMAGE_COOLDOWN_MS : IMAGE_COOLDOWN_MS);
    }

    // Auto-play the cascade on a win, after holding the finished board so the
    // player can actually look at it. Guarded on winAnimation being absent and
    // on no hold already pending, so it arms once.
    if (state.game.won && !state.ui.winAnimation && !winBoardHoldTimer) {
      // Arm before dispatching: the dispatch re-enters this subscription
      // synchronously and must see the hold already pending.
      winBoardHoldTimer = setTimeout(() => {
        winBoardHoldTimer = null;
        // Re-check: the player may have tapped for a new game during the hold,
        // in which case starting now would snapshot empty foundations and run
        // the demo deck over a fresh board.
        const current = store.getState();
        if (!current.game.won || current.ui.winAnimation) return;
        store.dispatch({ type: "WIN_ANIMATION_START", fromWin: true });
      }, WIN_BOARD_HOLD_MS);
      store.dispatch({ type: "WIN_BOARD_HOLD", active: true });
      return;
    }
    if (!state.game.won && winBoardHoldTimer) {
      clearTimeout(winBoardHoldTimer);
      winBoardHoldTimer = null;
    }

    // Cascade finished — by running out of cards or by the user tapping to skip.
    // A real win deals a fresh game (the page swap back to the 3-tile layout is
    // driven by `animating` going false below). A menu preview must leave the
    // in-progress game exactly as it was.
    const finished =
      state.ui.winAnimation?.phase === "done" && prevState.ui.winAnimation?.phase === "playing";
    if (finished) {
      if (state.ui.winAnimation?.fromWin) {
        resetTapCooldown();
        store.dispatch({ type: "NEW_GAME" });
      } else {
        store.dispatch({ type: "WIN_ANIMATION_DISMISS" });
      }
    }

    const animating = state.ui.winAnimation?.phase === "playing";
    // The 2x2 page goes up for the HOLD, not just the cascade, so the rebuild
    // and the four-tile initial paint are absorbed by the hold window instead of
    // stalling the moment the animation should start. The board is pixel
    // identical in both layouts, so the swap is invisible.
    const wantAnimationPage = animating || (state.ui.winBoardHold ?? false);
    if (wantAnimationPage !== winAnimationPageActive) {
      // Ticking is gated on the 2x2 page being live, so the first stamped frame
      // lands on containers that exist.
      clearWinAnimationTimer();
      void syncWinAnimationPage(wantAnimationPage);
    } else if (!animating) {
      clearWinAnimationTimer();
    }
    // NB: no arming here. The tick is armed only when a render+send completes,
    // in the scheduler callback. Arming from this subscription would start a
    // timer while that render is still in flight; the tick would then land
    // mid-send, get folded into the scheduler's follow-up slot, and its stamps
    // would never be drawn — which is exactly the partial-trail bug.

    // Transient message (e.g. "Invalid move"): re-arm a single auto-dismiss
    // timer whenever the message changes, so only the latest one is tracked.
    if (state.ui.message !== prevState.ui.message) {
      if (pendingMessageDismiss) {
        clearTimeout(pendingMessageDismiss);
        pendingMessageDismiss = null;
      }
      if (state.ui.message) {
        pendingMessageDismiss = setTimeout(() => {
          pendingMessageDismiss = null;
          store.dispatch({ type: "DISMISS_MESSAGE" });
        }, MESSAGE_DISMISS_MS);
      }
    }
  });

  function queueAutosave(game: GameState, moveAssist: boolean): void {
    pendingSavePayload = { game, moveAssist };
    if (pendingSave) clearTimeout(pendingSave);
    pendingSave = setTimeout(() => {
      pendingSave = null;
      void runSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  async function runSave(): Promise<void> {
    if (saveInProgress || !pendingSavePayload) return;
    saveInProgress = true;
    try {
      while (pendingSavePayload) {
        const payload = pendingSavePayload;
        pendingSavePayload = null;
        await saveGame(payload.game, payload.moveAssist);
        lastPersistedSnapshot = payload;
      }
    } finally {
      saveInProgress = false;
    }
  }

  async function shutdown(): Promise<void> {
    if (shutdownStarted) return;
    shutdownStarted = true;
    // Drop the in-flight frame's remaining tiles, so draining the scheduler waits
    // for one send at most (each has a time limit).
    renderSeq += 1;
    if (pendingMessageDismiss) {
      clearTimeout(pendingMessageDismiss);
      pendingMessageDismiss = null;
    }
    clearImageCooldownTimer();
    clearWinAnimationTimer();
    if (winBoardHoldTimer) {
      clearTimeout(winBoardHoldTimer);
      winBoardHoldTimer = null;
    }
    if (pendingSave) {
      clearTimeout(pendingSave);
      pendingSave = null;
    }
    if (pendingSavePayload) {
      // Persist the last queued snapshot synchronously before tearing down.
      try {
        await saveGame(pendingSavePayload.game, pendingSavePayload.moveAssist);
      } catch (err) {
        logError("[Solitaire] final save failed:", err);
      }
      pendingSavePayload = null;
    }
    try {
      unsubscribeEvents();
    } catch {
      /* best effort */
    }
    await scheduler.shutdown();
    await hub.shutdown();
  }
}
