/**
 * Wired tests (real bootstrap, bridge, scheduler, send path) for the ways the
 * glasses could stop drawing while input still worked: a page that did not come up
 * at startup, and an SDK call that failed or never answered.
 *
 * The fake host keeps the page it was last given and refuses sends to containers
 * that are not on it, like the glasses do. It also records every display call that
 * starts while another is unanswered; only tests where the app gave up on a call may
 * have any. (Storage calls are not counted: autosave has always run beside sends.)
 *
 * That a create is refused (1) after a WebView reload, and that a rebuild then takes
 * the old page over, was seen on G2 hardware in our other apps; it is not in the SDK docs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as realSdk from "@evenrealities/even_hub_sdk";
import type { AppState } from "../../src/state/types";
import {
  IMAGE_TILE_BOTTOM_LEFT,
  IMAGE_TILE_BOTTOM_RIGHT,
  IMAGE_TILE_TOP,
  IMAGE_TILE_TOP_LEFT,
} from "../../src/render/layout";
import { nativeMenuItemID, type MenuOption } from "../../src/state/constants";

type HostEvent = Record<string, unknown>;
type Page = { imageObject: { containerID: number }[]; textObject: { containerID: number }[]; menuObject: unknown };
type Call = { op: "create" | "rebuild" | "image" | "text" | "shutdown"; at: number; id?: number; content?: string; page?: Page; mode?: number };

const later = (ms: number, answer: unknown) => new Promise((resolve) => setTimeout(() => resolve(answer), ms));
/** A call the app has to give up on: it stays in the host, so later calls overlap it. */
const never = (): Promise<never> => {
  host.mayOverlap = true;
  return new Promise(() => {});
};

function newHost() {
  return {
    handler: null as null | ((e: HostEvent) => void),
    calls: [] as Call[],
    live: new Set<number>(),
    noBridge: false,
    frames: 0,
    readTheme: vi.fn(async () => ""),
    /** Time each normal answer takes. */
    latency: 0,
    unanswered: [] as string[],
    overlaps: [] as string[],
    mayOverlap: false,
    /** Overrides for one call; return undefined for the normal answer. */
    onCreate: (): unknown => undefined,
    onRebuild: (): unknown => undefined,
    onImage: (_id: number): unknown => undefined,
    onText: (): unknown => undefined,
  };
}
let host = newHost();
/** Call times are relative to the last clearCalls(). */
let origin = 0;
const now = () => Date.now() - origin;

/** Record a display call and answer it: the test's override, else the normal answer. */
async function answer(call: Call, override: unknown, normal: () => unknown): Promise<unknown> {
  const h = host;
  h.calls.push(call);
  if (h.unanswered.length > 0) h.overlaps.push(`${call.op} during ${h.unanswered.join("+")}`);
  h.unanswered.push(call.op);
  try {
    if (override !== undefined) return await override;
    if (h.latency > 0) await later(h.latency, null);
    return normal();
  } finally {
    h.unanswered.splice(h.unanswered.indexOf(call.op), 1);
  }
}

function show(page: Page): void {
  host.live = new Set([...page.imageObject, ...page.textObject].map((c) => c.containerID));
}

vi.mock("@evenrealities/even_hub_sdk", async (original) => ({
  ...(await original<typeof realSdk>()),
  waitForEvenAppBridge: async () => host.noBridge ? Promise.reject(new Error("no host")) : ({
    createStartUpPageContainer: (page: Page) =>
      answer({ op: "create", at: now(), page }, host.onCreate(), () => (show(page), 0)),
    rebuildPageContainer: (page: Page) =>
      answer({ op: "rebuild", at: now(), page }, host.onRebuild(), () => (show(page), true)),
    updateImageRawData: ({ containerID: id }: { containerID: number }) =>
      answer({ op: "image", at: now(), id }, host.onImage(id), () => (host.live.has(id) ? "success" : "sendFailed")),
    textContainerUpgrade: ({ containerID: id, content }: { containerID: number; content: string }) =>
      answer({ op: "text", at: now(), id, content }, host.onText(), () => host.live.has(id)),
    shutDownPageContainer: (mode: number) => answer({ op: "shutdown", at: now(), mode }, undefined, () => true),
    setLocalStorage: async () => true,
    getLocalStorage: async (key: string) => key === "solitaire-theme" ? host.readTheme() : "",
    onEvenHubEvent: (handler: (e: HostEvent) => void) => {
      host.handler = handler;
      return () => {
        host.handler = null;
      };
    },
  }),
}));

// Frames without a canvas: every tile's bytes and the text follow the state, so an
// unchanged state gives unchanged bytes, as the real renderer does.
vi.mock("../../src/render/frame", () => ({
  resetFrameMemo: () => {},
  renderFrame: async (state: AppState) => {
    host.frames += 1;
    const { focus, winAnimation, winBoardHold } = state.ui;
    const text = JSON.stringify([focus, state.game.waste.length, winAnimation?.stamps]);
    const bytes = () => new TextEncoder().encode(text);
    const quad = winAnimation?.phase === "playing" || winBoardHold;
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
const ops = (op: Call["op"]) => host.calls.filter((c) => c.op === op);
const imageIds = () => ops("image").map((c) => c.id);
const sends = () => host.calls.filter((c) => c.op === "image" || c.op === "text");

async function boot(ms = 1000): Promise<void> {
  const { initApp } = await import("../../src/app/bootstrap");
  const done = initApp();
  await wait(ms);
  await done;
}
/** Boot, then forget the calls so far. */
async function bootQuiet(): Promise<void> {
  await boot();
  expect(imageIds()).toEqual([IMAGE_TILE_TOP.id, IMAGE_TILE_BOTTOM_LEFT.id, IMAGE_TILE_BOTTOM_RIGHT.id]);
  clearCalls();
}
function clearCalls(): void {
  host.calls = [];
  origin = Date.now();
}
const swipe = () => host.handler!({ textEvent: { eventType: EV.SCROLL_BOTTOM_EVENT } });
const menu = (option: MenuOption) => host.handler!({ menuItemClickEvent: { itemID: nativeMenuItemID(option) } });
const system = (eventType: number) => host.handler!({ sysEvent: { eventType } });

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.resetModules();
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The deal and the animation's path are random; a short path ends (and swaps pages) early.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  host = newHost();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (!host.mayOverlap) expect(host.overlaps).toEqual([]);
});

describe("startup page", () => {
  it("connects the phone theme once after a startup rebuild and paints while storage is pending", async () => {
    host.onCreate = () => 1;
    host.latency = 20;
    host.readTheme.mockImplementation(async () => {
      await later(5000, null);
      return "dark";
    });
    const { initApp } = await import("../../src/app/bootstrap");
    const connected = vi.fn();
    const done = initApp((sdk) => {
      connected(host.live.size);
      void sdk.get("solitaire-theme");
    });
    await wait(1000);
    await done;
    expect(connected).toHaveBeenCalledTimes(1);
    expect(connected).toHaveBeenCalledWith(host.live.size);
    expect(host.live.size).toBeGreaterThan(0);
    expect(host.readTheme).toHaveBeenCalledTimes(1);
    expect(imageIds()).toHaveLength(3);
  });

  it("takes over the page still registered from before a reload, with the same content", async () => {
    host.onCreate = () => 1;
    await boot();
    expect(host.calls.slice(0, 2).map((c) => c.op)).toEqual(["create", "rebuild"]);
    const [created, rebuilt] = [ops("create")[0]!.page!, ops("rebuild")[0]!.page!];
    expect(rebuilt.menuObject).toBeDefined();
    expect({ ...rebuilt }).toEqual({ ...created });

    clearCalls();
    swipe();
    await wait(1000);
    expect(ops("text")).toHaveLength(1);
    expect(imageIds()).toHaveLength(3);
    expect(ops("rebuild")).toHaveLength(0);
  });

  it("rebuilds after a create that never answers", async () => {
    host.onCreate = never;
    await boot(9000);
    expect(ops("rebuild")).toHaveLength(1);
    expect(imageIds()).toHaveLength(3);
  });

  it("when the rebuild is refused too, the next input heals it and still counts", async () => {
    host.onCreate = () => 1;
    host.onRebuild = () => false;
    await boot(30_000);
    expect(ops("rebuild")).toHaveLength(1);
    expect(sends()).toEqual([]);

    host.onRebuild = () => undefined;
    clearCalls();
    swipe();
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(1);
    expect(imageIds()).toHaveLength(3);
    // The focus moved by that same input is what is drawn (start focus is the stock).
    expect(ops("text").at(-1)!.content).not.toContain('"stock"');

    swipe();
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(1);
  });

  it("keeps one rebuild in flight, and tries again on the input after it gave up", async () => {
    host.onCreate = () => 1;
    host.onRebuild = () => false;
    await boot();
    host.onRebuild = never;
    clearCalls();
    for (let i = 0; i < 4; i++) {
      swipe();
      await wait(500);
    }
    expect(ops("rebuild")).toHaveLength(1);
    await wait(8000);
    expect(ops("rebuild")).toHaveLength(1);
    expect(sends()).toEqual([]);

    host.onRebuild = () => undefined;
    swipe();
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(2);
    expect(imageIds()).toHaveLength(3);
  });

  it("an animation started by the healing input gets its own page", async () => {
    host.onCreate = () => 1;
    host.onRebuild = () => false;
    await boot();
    host.onRebuild = () => undefined;
    clearCalls();
    menu("Play Animation");
    await wait(300);
    expect(ops("rebuild")).toHaveLength(1);
    expect(host.live.has(IMAGE_TILE_TOP_LEFT.id)).toBe(true);
    expect(imageIds()).toContain(IMAGE_TILE_TOP_LEFT.id);
  });

  it("a page swap waits for the rebuild already in flight", async () => {
    host.onCreate = () => 1;
    host.onRebuild = () => false;
    await boot();
    host.onRebuild = () => later(3000, true);
    clearCalls();
    swipe();
    await wait(500);
    menu("Play Animation");
    await wait(2000);
    expect(ops("rebuild")).toHaveLength(1);
    await wait(3000);
    expect(ops("rebuild").map((c) => c.at)).toEqual([0, 3000]);
    expect(ops("rebuild")[1]!.page!.imageObject).toHaveLength(4);
  });
});

describe("a send that fails or never answers", () => {
  /** Answer `bad` for the first `times` sends of one tile. */
  function badTile(id: number, times: number, bad: () => unknown): void {
    let left = times;
    host.onImage = (tile) => (tile === id && left-- > 0 ? bad() : undefined);
  }

  it("re-sends only the failed tile, once, without input", async () => {
    await bootQuiet();
    badTile(IMAGE_TILE_BOTTOM_LEFT.id, 1, () => "sendFailed");
    menu("Draw Card");
    await wait(900);
    expect(imageIds()).toHaveLength(3);
    await wait(30_000);
    expect(imageIds().slice(3)).toEqual([IMAGE_TILE_BOTTOM_LEFT.id]);
    expect(ops("image")[3]!.at).toBe(1000);
    // "Draw Card" shows a message whose dismissal is a state change of its own.
    expect(ops("text").length).toBeLessThanOrEqual(2);
  });

  it("gives up an image that never answers after 8 s and re-sends it", async () => {
    await bootQuiet();
    badTile(IMAGE_TILE_TOP.id, 1, never);
    swipe();
    await wait(30_000);
    const images = ops("image");
    // 250 ms cooldown, 8 s limit, the other two tiles, 1 s, the hung tile again.
    expect(images.map((c) => [c.id, c.at])).toEqual([
      [IMAGE_TILE_TOP.id, 250],
      [IMAGE_TILE_BOTTOM_LEFT.id, 8250],
      [IMAGE_TILE_BOTTOM_RIGHT.id, 8250],
      [IMAGE_TILE_TOP.id, 9250],
    ]);
    clearCalls();
    swipe();
    await wait(1000);
    expect(imageIds()).toHaveLength(3);
  });

  it("gives up a text that never answers after 8 s and sends it again", async () => {
    await bootQuiet();
    let left = 1;
    host.onText = () => (left-- > 0 ? never() : undefined);
    swipe();
    await wait(30_000);
    const texts = ops("text");
    expect(texts).toHaveLength(2);
    expect(texts[1]!.content).toBe(texts[0]!.content);
    expect(texts[1]!.at).toBe(8000);
    expect(imageIds()).toHaveLength(3);
  });

  it("re-sends a failed text when no image follow-up is due", async () => {
    await bootQuiet();
    let left = 1;
    host.onText = () => (left-- > 0 ? false : undefined);
    menu("Draw Card");
    await wait(30_000);
    expect(ops("text").slice(0, 2).map((c) => c.at)).toEqual([0, 1000]);
    expect(imageIds()).toHaveLength(3);
  });

  it("stops after re-sends at 1, 3, 6, 15 and 30 s; the next state change starts over", async () => {
    await bootQuiet();
    badTile(IMAGE_TILE_TOP.id, Number.POSITIVE_INFINITY, () => "sendFailed");
    swipe();
    await wait(120_000);
    const topSends = () => ops("image").filter((c) => c.id === IMAGE_TILE_TOP.id).map((c) => c.at);
    expect(topSends()).toEqual([250, 1250, 4250, 10_250, 25_250, 55_250]);

    clearCalls();
    swipe();
    await wait(120_000);
    expect(topSends()).toEqual([250, 1250, 4250, 10_250, 25_250, 55_250]);
  });

  it("a delivered frame resets the count", async () => {
    await bootQuiet();
    badTile(IMAGE_TILE_TOP.id, 5, () => "sendFailed");
    swipe();
    await wait(60_000);
    const topSends = () => ops("image").filter((c) => c.id === IMAGE_TILE_TOP.id);
    expect(topSends()).toHaveLength(6); // all five re-sends used, the last one landed

    // A repaint without a state change (exit dialog answered "No") that fails once.
    menu("Exit");
    system(EV.FOREGROUND_ENTER_EVENT);
    await wait(100);
    clearCalls();
    badTile(IMAGE_TILE_TOP.id, 1, () => "sendFailed");
    system(EV.FOREGROUND_EXIT_EVENT);
    await wait(5000);
    expect(topSends().map((c) => c.at)).toEqual([0, 1000]);
  });

  it("a text that fails while navigating goes out again with the cooldown's images", async () => {
    await bootQuiet();
    let left = 1;
    host.onText = () => (left-- > 0 ? false : undefined);
    swipe();
    await wait(5000);
    expect(ops("text").map((c) => c.at)).toEqual([0, 250]);
    expect(ops("image").map((c) => c.at)).toEqual([250, 250, 250]);
  });

  it("ignores a success that arrives after the limit", async () => {
    await bootQuiet();
    host.mayOverlap = true;
    badTile(IMAGE_TILE_TOP.id, 1, () => later(8500, "success"));
    swipe();
    await wait(30_000);
    // The late "success" (at 8750) must not mark the tile as shown: it is sent again.
    expect(ops("image").filter((c) => c.id === IMAGE_TILE_TOP.id).map((c) => c.at)).toEqual([250, 9250]);
  });

  it("does not cut the navigation cooldown short", async () => {
    await bootQuiet();
    badTile(IMAGE_TILE_TOP.id, 1, () => "sendFailed");
    swipe();
    await wait(1150); // failed at 250, re-send due at 1250
    swipe();
    await wait(240);
    expect(ops("image").filter((c) => c.at > 250)).toEqual([]);
    await wait(20);
    expect(ops("image").filter((c) => c.at > 250).map((c) => c.at)).toEqual([1400, 1400, 1400]);
  });

  it("a tile failing on a congested link does not loop", async () => {
    await bootQuiet();
    host.onImage = () => later(2600, "success");
    swipe();
    await wait(20_000);
    host.onImage = () => "sendFailed";
    clearCalls();
    swipe();
    await wait(120_000);
    expect(ops("image").map((c) => c.at)).toEqual([750, 1750, 4750, 10_750, 25_750, 55_750]);
  });

  it("does not re-send while the exit dialog is pending", async () => {
    await bootQuiet();
    badTile(IMAGE_TILE_TOP.id, 1, () => "sendFailed");
    swipe();
    await wait(500);
    menu("Exit");
    clearCalls();
    await wait(15_000);
    expect(sends()).toEqual([]);
  });

  it("closes within the limit of one send, and sends nothing more", async () => {
    await bootQuiet();
    host.onImage = never;
    swipe();
    await wait(1000); // the top tile hangs since 250
    system(EV.SYSTEM_EXIT_EVENT);
    await wait(60_000);
    expect(imageIds()).toEqual([IMAGE_TILE_TOP.id]);
    expect(ops("shutdown").map((c) => c.at)).toEqual([8250]);
    expect(host.calls.at(-1)!.op).toBe("shutdown");
  });
});

describe("win-animation page swap", () => {
  it("a rebuild that never answers does not end drawing", async () => {
    await bootQuiet();
    let left = 1;
    host.onRebuild = () => (left-- > 0 ? never() : undefined);
    menu("Play Animation");
    await wait(7900);
    expect(imageIds()).toEqual([]); // nothing goes out during the swap
    await wait(1000);
    host.handler!({ textEvent: { eventType: EV.CLICK_EVENT } }); // skip: back to the board
    await wait(2000);
    clearCalls();
    swipe();
    await wait(1000);
    expect(imageIds()).toEqual([IMAGE_TILE_TOP.id, IMAGE_TILE_BOTTOM_LEFT.id, IMAGE_TILE_BOTTOM_RIGHT.id]);
    expect(host.live.has(IMAGE_TILE_TOP.id)).toBe(true);
  });

  it("a refused rebuild on the way back is tried again on the next input", async () => {
    await bootQuiet();
    menu("Play Animation");
    await wait(500);
    host.onRebuild = () => false;
    host.handler!({ textEvent: { eventType: EV.CLICK_EVENT } });
    await wait(2000);
    expect(host.live.has(IMAGE_TILE_TOP.id)).toBe(false);

    host.onRebuild = () => undefined;
    clearCalls();
    swipe();
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(1);
    expect(host.live.has(IMAGE_TILE_TOP.id)).toBe(true);
    expect(imageIds()).toContain(IMAGE_TILE_TOP.id);
  });
});

describe("exit dialog", () => {
  async function expectNextDraw(): Promise<void> {
    clearCalls();
    system(EV.CLICK_EVENT);
    await wait(1000);
    expect(JSON.parse(ops("text").at(-1)!.content!)[1]).toBe(3);
    expect(imageIds()).toEqual([IMAGE_TILE_TOP.id, IMAGE_TILE_BOTTOM_LEFT.id, IMAGE_TILE_BOTTOM_RIGHT.id]);
    expect(ops("rebuild")).toHaveLength(0);
  }

  it("opens once and repaints once after No despite duplicate host events", async () => {
    await bootQuiet();
    system(EV.DOUBLE_CLICK_EVENT);
    await wait(110);
    system(EV.DOUBLE_CLICK_EVENT);
    await wait(110);
    expect(ops("shutdown").map((call) => call.mode)).toEqual([1]);

    system(EV.FOREGROUND_ENTER_EVENT);
    await wait(110);
    system(EV.FOREGROUND_ENTER_EVENT);
    await wait(110);
    expect(sends()).toEqual([]);
    expect(ops("rebuild")).toHaveLength(0);

    system(EV.FOREGROUND_EXIT_EVENT);
    await wait(110);
    system(EV.FOREGROUND_EXIT_EVENT);
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(0);
    expect(ops("text")).toHaveLength(1);
    expect(imageIds()).toEqual([IMAGE_TILE_TOP.id, IMAGE_TILE_BOTTOM_LEFT.id, IMAGE_TILE_BOTTOM_RIGHT.id]);
    await expectNextDraw();
  });

  it("ignores another exit request within a second even past the gesture debounce", async () => {
    await bootQuiet();
    system(EV.DOUBLE_CLICK_EVENT);
    await wait(999);
    system(EV.DOUBLE_CLICK_EVENT);
    expect(ops("shutdown")).toHaveLength(1);
    await wait(600);
    system(EV.DOUBLE_CLICK_EVENT);
    expect(ops("shutdown")).toHaveLength(2);
  });

  it("ignores a double-tap that arrives while the app is closing", async () => {
    await bootQuiet();
    system(EV.CLICK_EVENT); // a move still to be saved: closing waits for it
    system(EV.SYSTEM_EXIT_EVENT);
    system(EV.DOUBLE_CLICK_EVENT);
    await wait(25_000);
    expect(ops("shutdown").filter((call) => call.mode === 1)).toEqual([]);
  });

  it("repaints at 20 s and keeps drawing after No at 25 s", async () => {
    await bootQuiet();
    system(EV.DOUBLE_CLICK_EVENT);
    system(EV.FOREGROUND_ENTER_EVENT);
    await wait(19_999);
    expect(sends()).toEqual([]);
    await wait(5001);
    system(EV.FOREGROUND_EXIT_EVENT);
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(0);
    expect(ops("text").map((call) => call.at)).toEqual([20_000]);
    expect(imageIds()).toEqual([IMAGE_TILE_TOP.id, IMAGE_TILE_BOTTOM_LEFT.id, IMAGE_TILE_BOTTOM_RIGHT.id]);
    await expectNextDraw();
  });
});

describe("page bookkeeping", () => {
  /**
   * Leave the animation with the rebuild refused, so the board's page is missing, and
   * stop 200 ms into the frame that follows, while its text (`text`) is unanswered.
   */
  async function loseBoardPageMidSend(text: () => unknown): Promise<void> {
    menu("Play Animation");
    await wait(2000);
    host.onRebuild = () => false;
    let left = 1;
    host.onText = () => (left-- > 0 ? text() : undefined);
    clearCalls();
    host.handler!({ textEvent: { eventType: EV.CLICK_EVENT } });
    await wait(200); // past the scroll suppression that follows a tap
    host.onRebuild = () => undefined;
    expect(host.unanswered).toEqual(["text"]);
    expect(ops("rebuild")).toHaveLength(1);
  }
  async function cancelExit(): Promise<void> {
    menu("Exit");
    await wait(100);
    system(EV.FOREGROUND_ENTER_EVENT);
    await wait(1000);
    system(EV.FOREGROUND_EXIT_EVENT);
    await wait(1000);
  }

  it("a refused rebuild after a cancelled exit is tried again on the next input", async () => {
    host.onCreate = () => 1;
    host.onRebuild = () => false;
    await boot();
    clearCalls();
    await cancelExit();
    expect(ops("rebuild")).toHaveLength(1);
    expect(sends()).toEqual([]);
    host.onRebuild = () => undefined;
    clearCalls();
    swipe();
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(1);
    expect(imageIds()).toHaveLength(3);
  });

  it("a rebuild that worked after a cancelled exit settles an earlier failure", async () => {
    host.onCreate = () => 1;
    host.onRebuild = () => false;
    await boot();
    host.onRebuild = () => undefined;
    clearCalls();
    await cancelExit();
    expect(ops("rebuild")).toHaveLength(1);
    expect(imageIds()).toHaveLength(3);
    clearCalls();
    swipe();
    await wait(1000);
    expect(ops("rebuild")).toHaveLength(0);
    expect(imageIds()).toHaveLength(3);
  });

  it("a repair waits for the send in flight, then draws what the input changed", async () => {
    await bootQuiet();
    await loseBoardPageMidSend(() => later(2600, true));
    menu("Draw Card");
    await wait(500);
    swipe(); // a second input must not start a second rebuild
    await wait(1800);
    expect(ops("rebuild")).toHaveLength(1);
    await wait(10_000);
    expect(ops("rebuild").map((c) => c.at)).toEqual([0, 2600]);
    expect(host.live.has(IMAGE_TILE_TOP.id)).toBe(true);
    expect(JSON.parse(ops("text").at(-1)!.content!)[1]).toBe(1); // the drawn card
    expect(imageIds()).toContain(IMAGE_TILE_TOP.id);
  });

  it("a repair behind a send that never answers starts at the 8 s limit", async () => {
    await bootQuiet();
    await loseBoardPageMidSend(never);
    // Until the page is back every text hangs: a further send would add 8 s to the wait.
    host.onText = () => (host.live.has(IMAGE_TILE_TOP.id) ? undefined : never());
    swipe();
    await wait(20_000);
    expect(ops("rebuild").map((c) => c.at)).toEqual([0, 8000]);
    expect(host.live.has(IMAGE_TILE_TOP.id)).toBe(true);
  });
});

describe("one display call at a time", () => {
  // The check itself is in afterEach; these give every answer a real duration.
  it.each([
    ["healthy", 300],
    ["congested", 2600],
  ])("navigation, moves, a re-send (%s link)", async (_name, latency) => {
    host.latency = latency;
    await boot(20_000);
    for (let i = 0; i < 6; i++) {
      swipe();
      await wait(170 * (i + 1));
      menu("Draw Card");
      await wait(410);
    }
    await wait(60_000);
    let left = 2;
    host.onImage = () => (left-- > 0 ? later(latency, "sendFailed") : undefined);
    clearCalls();
    swipe();
    await wait(60_000);
    expect(imageIds().length).toBeGreaterThan(3);
    expect(host.unanswered).toEqual([]);
  });

  it("a refused startup and its repair", async () => {
    host.latency = 2600;
    host.onCreate = () => later(2600, 1);
    host.onRebuild = () => later(2600, false);
    await boot(20_000);
    host.onRebuild = () => undefined;
    for (let i = 0; i < 4; i++) {
      swipe();
      await wait(900);
    }
    await wait(30_000);
    expect(ops("rebuild")).toHaveLength(2);
    expect(imageIds()).toContain(IMAGE_TILE_TOP.id);
  });
});

it("without a host (browser), failed sends are not chased", async () => {
  host.noBridge = true;
  await boot();
  const drawn = host.frames;
  expect(drawn).toBeGreaterThan(0);
  await wait(120_000);
  expect(host.frames).toBe(drawn);
});
