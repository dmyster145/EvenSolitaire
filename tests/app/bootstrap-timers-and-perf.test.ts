/**
 * Wired tests (real bootstrap, bridge, scheduler, send path; fake host) for the timer-driven
 * behaviours in bootstrap.ts that no other test reaches: the transient-message auto-dismiss,
 * the win board hold that starts the cascade, the exit-dialog safety timeout, and the
 * per-event / per-frame perf log lines. Harness follows display-recovery.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as realSdk from "@evenrealities/even_hub_sdk";
import type { AppState } from "../../src/state/types";
import { nativeMenuItemID, WIN_BOARD_HOLD_MS, type MenuOption } from "../../src/state/constants";

type HostEvent = Record<string, unknown>;

function newHost() {
  return {
    handler: null as null | ((e: HostEvent) => void),
    live: new Set<number>(),
    frames: 0,
    states: [] as AppState[],
    saved: "",
    images: 0,
    rebuilds: 0,
    frameResets: 0,
    shutdownModes: [] as number[],
    /** Number of upcoming image sends to refuse. */
    failImages: 0,
  };
}
let host = newHost();

vi.mock("@evenrealities/even_hub_sdk", async (original) => ({
  ...(await original<typeof realSdk>()),
  waitForEvenAppBridge: async () => ({
    createStartUpPageContainer: async (page: { imageObject: { containerID: number }[]; textObject: { containerID: number }[] }) => {
      host.live = new Set([...page.imageObject, ...page.textObject].map((c) => c.containerID));
      return 0;
    },
    rebuildPageContainer: async (page: { imageObject: { containerID: number }[]; textObject: { containerID: number }[] }) => {
      host.rebuilds += 1;
      host.live = new Set([...page.imageObject, ...page.textObject].map((c) => c.containerID));
      return true;
    },
    updateImageRawData: async ({ containerID: id }: { containerID: number }) => {
      host.images += 1;
      if (host.failImages > 0) {
        host.failImages -= 1;
        return "sendFailed";
      }
      return host.live.has(id) ? "success" : "sendFailed";
    },
    textContainerUpgrade: async ({ containerID: id }: { containerID: number }) => host.live.has(id),
    shutDownPageContainer: async (mode: number) => {
      host.shutdownModes.push(mode);
      return true;
    },
    setLocalStorage: async () => true,
    getLocalStorage: async () => host.saved,
    onEvenHubEvent: (handler: (e: HostEvent) => void) => {
      host.handler = handler;
      return () => {
        host.handler = null;
      };
    },
  }),
}));

vi.mock("../../src/render/frame", () => ({
  resetFrameMemo: () => {
    host.frameResets += 1;
  },
  renderFrame: async (state: AppState) => {
    host.frames += 1;
    host.states.push(state);
    const text = JSON.stringify([state.ui.focus, state.game.waste.length, state.ui.winAnimation?.stamps]);
    const bytes = () => new TextEncoder().encode(text);
    const quad = state.ui.winAnimation?.phase === "playing" || state.ui.winBoardHold;
    return {
      topPng: quad ? new Uint8Array() : bytes(),
      ...(quad ? { topLeftPng: bytes(), topRightPng: bytes() } : {}),
      bottomLeftPng: bytes(),
      bottomRightPng: bytes(),
      infoText: text,
    };
  },
}));
vi.mock("../../src/render/card-canvas", () => ({
  whenCardAssetsReady: (f: () => void) => f(),
  whenCardSuitAssetsReady: (f: () => void) => f(),
}));
vi.mock("../../src/utils/keep-alive", () => ({ activateKeepAlive: () => {}, isKeepAliveActive: () => true }));

const EV = realSdk.OsEventTypeList;
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const swipe = () => host.handler!({ textEvent: { eventType: EV.SCROLL_BOTTOM_EVENT } });
const menu = (option: MenuOption) => host.handler!({ menuItemClickEvent: { itemID: nativeMenuItemID(option) } });
const system = (eventType: number) => host.handler!({ sysEvent: { eventType } });
const lastState = () => host.states[host.states.length - 1]!;

async function boot(): Promise<void> {
  const { initApp } = await import("../../src/app/bootstrap");
  const done = initApp();
  await wait(1000);
  await done;
}

let logSpy: ReturnType<typeof vi.spyOn>;
const logLines = (needle: string) =>
  logSpy.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes(needle));

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => {});
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  host = newHost();
});
afterEach(async () => {
  const perf = await import("../../src/perf/log");
  perf.resetPerfLogState();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function enablePerf(): Promise<void> {
  const perf = await import("../../src/perf/log");
  perf.setPerfLoggingEnabledForTests(true);
}

/** A saved game that is already won: every card on the foundations. */
function wonSave(): string {
  const suits = ["S", "H", "D", "C"] as const;
  const foundations = suits.map((s) => ({
    cards: Array.from({ length: 13 }, (_, i) => ({ id: `${i + 1}${s}`, rank: i + 1, suit: s, faceUp: true })),
  }));
  const tableau = Array.from({ length: 7 }, () => ({ hidden: [], visible: [] }));
  return JSON.stringify({
    game: { stock: [], waste: [], foundations, tableau, moves: 90, won: true },
    moveAssist: true,
    savedAt: 1,
  });
}

describe("transient message auto-dismiss", () => {
  it("clears the message after 1.5 s, as a state change of its own", async () => {
    await boot();
    // Draw until the stock recycles so a message exists.
    for (let i = 0; i < 60 && !lastState().ui.message; i++) {
      menu("Draw Card");
      await wait(50);
    }
    expect(lastState().ui.message).toBeTruthy();

    const framesBefore = host.frames;
    await wait(1400);
    expect(lastState().ui.message).toBeTruthy();
    await wait(300);
    expect(lastState().ui.message).toBeUndefined();
    expect(host.frames).toBeGreaterThan(framesBefore);
  });
});

describe("win board hold", () => {
  it("holds the finished board for 2 s, then starts the cascade", async () => {
    host.saved = wonSave();
    await boot();
    swipe(); // first state change after boot arms the hold
    await wait(200);
    expect(lastState().ui.winBoardHold).toBe(true);
    expect(lastState().ui.winAnimation).toBeUndefined();

    await wait(WIN_BOARD_HOLD_MS);
    expect(lastState().ui.winAnimation).toBeDefined();
    expect(lastState().ui.winAnimation!.fromWin).toBe(true);
  });
});

describe("exit dialog", () => {
  it("cancels the selection made by the first half of a quick double-tap", async () => {
    await boot();
    menu("Draw Card");
    await wait(500);
    swipe();
    await wait(500);
    system(EV.CLICK_EVENT);
    await wait(150);
    expect(lastState().ui.mode).toBe("select_destination");
    system(EV.DOUBLE_CLICK_EVENT);
    await wait(500);
    expect(host.shutdownModes).toEqual([1]);
    expect(lastState().ui.mode).toBe("browse");
    expect(lastState().ui.selection).toEqual({});
  });

  it("preserves the cascade trail when No follows a double-tap during the win hold", async () => {
    host.saved = wonSave();
    await boot();
    swipe();
    await wait(500);
    expect(lastState().ui.winBoardHold).toBe(true);
    system(EV.DOUBLE_CLICK_EVENT);
    system(EV.FOREGROUND_ENTER_EVENT);
    await wait(WIN_BOARD_HOLD_MS);
    expect(host.shutdownModes).toEqual([1]);
    expect(lastState().ui.winAnimation?.phase).toBe("playing");
    const resets = host.frameResets;
    const images = host.images;
    system(EV.FOREGROUND_EXIT_EVENT);
    await wait(1);
    expect(host.frameResets).toBe(resets);
    expect(host.images).toBe(images + 4);
  });
});

describe("perf log lines", () => {
  it("names every host event kind in the log", async () => {
    await enablePerf();
    await boot();
    swipe();
    system(EV.DOUBLE_CLICK_EVENT);
    host.handler!({ listEvent: { eventType: EV.CLICK_EVENT, currentSelectItemIndex: 3 } });
    menu("Draw Card");
    host.handler!({ audioEvent: {} });
    host.handler!({ somethingElse: 1 });
    await wait(100);

    const lines = logLines("[Perf][Event]");
    expect(lines.some((l: string) => l.includes("kind=text type=SCROLL_BOTTOM_EVENT"))).toBe(true);
    expect(lines.some((l: string) => l.includes("kind=sys type=DOUBLE_CLICK_EVENT"))).toBe(true);
    expect(lines.some((l: string) => l.includes("kind=list type=CLICK_EVENT item=3"))).toBe(true);
    expect(lines.some((l: string) => l.includes(`kind=menu itemID=${nativeMenuItemID("Draw Card")}`))).toBe(true);
    expect(lines.some((l: string) => l.includes("kind=audio"))).toBe(true);
    expect(lines.some((l: string) => l.includes("kind=other keys=somethingElse"))).toBe(true);
  });

  it("logs a Frame line per sent frame that credits the input that caused it", async () => {
    await enablePerf();
    await boot();
    logSpy.mockClear();
    swipe();
    await wait(1000);

    const frames = logLines("[Perf][Frame]");
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((l: string) => /input=\S+#\d+ inputAge=/.test(l))).toBe(true);
    expect(frames[0]).toMatch(/tiles=\d+ failed=0/);
  });

  it("stays silent when perf logging is off", async () => {
    await boot();
    swipe();
    await wait(1000);
    expect(logLines("[Perf]")).toEqual([]);
  });
});
