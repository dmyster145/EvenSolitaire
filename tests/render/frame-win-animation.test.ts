import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Frame-level behaviour of the win-animation cascade (renderWinAnimationFrame and
 * stampFlyingCard in frame.ts): which tiles are re-encoded for a tick, where each
 * stamped card lands on its row canvas, and what happens when the trail ends.
 *
 * card-canvas and png-utils are replaced at the seam: stamps are observed as
 * drawFaceUpCard calls, encodes as (label, bytes) pairs. Each encode returns fresh
 * bytes, so "tile skipped" is visible as the same Uint8Array coming back.
 */
const drawFaceUpCard = vi.fn();
vi.mock("../../src/render/card-canvas", () => ({
  drawFaceUpCard: (...args: unknown[]) => drawFaceUpCard(...args),
  drawFacedownCard: () => {},
  drawEmptySlot: () => {},
  pathRoundRect: () => {},
}));
const encodes: string[] = [];
vi.mock("../../src/render/png-utils", () => ({
  canvasToGreyscaleIndexedPngUint8Bytes: async (_canvas: unknown, label: string) => {
    encodes.push(label);
    return new Uint8Array([encodes.length]);
  },
}));

import { installCanvasStub, type CanvasStub } from "./canvas-harness";
import { renderFrame, resetFrameMemo } from "../../src/render/frame";
import {
  CARD_TOP_W,
  CARD_TOP_H,
  FULL_SCREEN_CENTER_Y,
  IMAGE_TILE_TOP_LEFT,
  VIRTUAL_IMAGE_WIN_OVERLAY,
} from "../../src/render/layout";
import { winAnimationTileOrder } from "../../src/render/tile-order";
import type { AppState } from "../../src/state/types";
import type { Card } from "../../src/game/types";

const HALF_W = Math.floor(VIRTUAL_IMAGE_WIN_OVERLAY.width / 2);
const KING: Card = { id: "KS", rank: 13, suit: "S", faceUp: true };

type Pos = { centerX: number; centerY: number };

function winState(stamps: Pos[], phase: "playing" | "done" = "playing", hold = false): AppState {
  const foundations = [{ cards: [] }, { cards: [] }, { cards: [] }, { cards: [] }];
  const tableau = Array.from({ length: 7 }, () => ({ hidden: [], visible: [] }));
  return {
    game: { stock: [], waste: [], foundations, tableau, moves: 0, won: true },
    ui: {
      mode: "browse",
      focus: { area: "stock", index: 0 },
      selection: {},
      menuOpen: false,
      menuSelectedIndex: 0,
      moveAssist: false,
      winAnimation: {
        phase,
        fromWin: true,
        foundationCards: [[], [], [], []],
        flyingCard: null,
        flyX: 0,
        flyY: 0,
        flyVx: 0,
        flyVy: 0,
        nextFoundationIndex: 0,
        bounceCount: 0,
        lastStampX: 0,
        lastStampY: 0,
        stamps: stamps.map((s) => ({ card: KING, ...s })),
      },
      winBoardHold: hold,
    },
  } as unknown as AppState;
}

/** Tiles (by label suffix) encoded since the last call. */
function takeEncodes(): string[] {
  return encodes.splice(0).sort();
}

describe("frame: win animation cascade", () => {
  let stub: CanvasStub;

  beforeEach(() => {
    stub = installCanvasStub();
    resetFrameMemo();
    drawFaceUpCard.mockClear();
    encodes.length = 0;
  });
  afterEach(() => stub.restore());

  it("paints the board into all four quadrant tiles on the first frame, with no centered top tile", async () => {
    const frame = await renderFrame(winState([]));

    expect(takeEncodes()).toEqual([
      "crop:tile-4-bottom-left",
      "crop:tile-4-bottom-right",
      "crop:tile-4-top-left",
      "crop:tile-4-top-right",
    ]);
    expect(frame.topPng.length).toBe(0);
    expect(frame.topLeftPng?.length).toBe(1);
    expect(frame.topRightPng?.length).toBe(1);
    expect(frame.bottomLeftPng.length).toBe(1);
    expect(frame.bottomRightPng.length).toBe(1);
    expect(frame.tileOrder).toEqual([]);
  });

  it("re-encodes only the tile a stamp touches and carries the other three forward byte-for-byte", async () => {
    const first = await renderFrame(winState([]));
    takeEncodes();

    // Upper-left corner: clear of the y=144 crop split and of the x-midline.
    const second = await renderFrame(winState([{ centerX: 40, centerY: 40 }]));

    expect(takeEncodes()).toEqual(["crop:tile-4-top-left"]);
    expect(second.topLeftPng).not.toBe(first.topLeftPng);
    expect(second.topRightPng).toBe(first.topRightPng);
    expect(second.bottomLeftPng).toBe(first.bottomLeftPng);
    expect(second.bottomRightPng).toBe(first.bottomRightPng);
  });

  it("re-encodes the bottom tiles for a stamp whose lower edge reaches below the y=144 split", async () => {
    await renderFrame(winState([]));
    takeEncodes();

    // centerY 100 + 40 = 140 < 144 stays top-only; 110 + 40 = 150 reaches the bottom tiles.
    await renderFrame(winState([{ centerX: 40, centerY: 100 }]));
    expect(takeEncodes()).toEqual(["crop:tile-4-top-left"]);
    await renderFrame(winState([{ centerX: 40, centerY: 110 }]));
    expect(takeEncodes()).toEqual(["crop:tile-4-bottom-left", "crop:tile-4-top-left"]);
  });

  it("touches both the left and right tiles for a stamp straddling the vertical midline", async () => {
    await renderFrame(winState([]));
    takeEncodes();

    await renderFrame(winState([{ centerX: HALF_W, centerY: 40 }]));
    expect(takeEncodes()).toEqual(["crop:tile-4-top-left", "crop:tile-4-top-right"]);
  });

  it("returns the memoized tiles without encoding when no stamp lands anywhere", async () => {
    const first = await renderFrame(winState([]));
    takeEncodes();

    const second = await renderFrame(winState([]));

    expect(takeEncodes()).toEqual([]);
    expect(second.topLeftPng).toBe(first.topLeftPng);
    expect(second.topRightPng).toBe(first.topRightPng);
    expect(second.bottomLeftPng).toBe(first.bottomLeftPng);
    expect(second.bottomRightPng).toBe(first.bottomRightPng);
  });

  it("stamps the card at its floored top-left corner on the row it sits in", async () => {
    await renderFrame(winState([]));
    drawFaceUpCard.mockClear();

    await renderFrame(winState([{ centerX: 100.7, centerY: 60.4 }]));

    // Fully inside the top row: one draw, no counterpart in the tableau row.
    expect(drawFaceUpCard).toHaveBeenCalledTimes(1);
    const [, x, y, w, h, card] = drawFaceUpCard.mock.calls[0]!;
    expect(x).toBe(Math.floor(100.7 - CARD_TOP_W / 2));
    expect(y).toBe(Math.floor(60.4 - CARD_TOP_H / 2));
    expect(w).toBe(CARD_TOP_W);
    expect(h).toBe(CARD_TOP_H);
    expect(card).toBe(KING);
  });

  it("draws a card straddling the row seam into both rows, offset by the seam height", async () => {
    await renderFrame(winState([]));
    drawFaceUpCard.mockClear();

    await renderFrame(winState([{ centerX: 100, centerY: FULL_SCREEN_CENTER_Y }]));

    const ys = drawFaceUpCard.mock.calls.map((c) => c[2] as number).sort((a, b) => a - b);
    const topRowY = FULL_SCREEN_CENTER_Y - CARD_TOP_H / 2;
    // Tableau row's origin sits at the seam, so the same card is drawn CARD_TOP_H/2 above it.
    const tableauRowY = -CARD_TOP_H / 2;
    expect(ys).toEqual([tableauRowY, topRowY]);
  });

  it("stamps every position of the tick, oldest first, and reports the tile send order", async () => {
    await renderFrame(winState([]));
    drawFaceUpCard.mockClear();
    const path = [
      { centerX: 40, centerY: 60 },
      { centerX: 60, centerY: 50 },
      { centerX: 80, centerY: 40 },
    ];

    const frame = await renderFrame(winState(path));

    expect(drawFaceUpCard.mock.calls.map((c) => c[1])).toEqual(
      path.map((p) => Math.floor(p.centerX - CARD_TOP_W / 2))
    );
    expect(frame.tileOrder).toEqual(winAnimationTileOrder(path));
    expect(frame.tileOrder).toEqual([IMAGE_TILE_TOP_LEFT.id]);
  });

  it("treats the board hold as a first frame: four tiles, no stamps", async () => {
    const frame = await renderFrame(winState([], "done", true));

    expect(takeEncodes()).toHaveLength(4);
    expect(drawFaceUpCard).not.toHaveBeenCalled();
    expect(frame.topPng.length).toBe(0);
  });

  it("repaints the board with the gameplay tiles once the cascade is over", async () => {
    await renderFrame(winState([{ centerX: 40, centerY: 40 }]));
    takeEncodes();

    const state = winState([], "done");
    const frame = await renderFrame(state);

    // Gameplay path: the centered top tile exists again and the streak is repainted away.
    expect(takeEncodes()).toEqual([
      "crop:tile-3-bottom-left",
      "crop:tile-3-bottom-right",
      "crop:tile-3-top",
    ]);
    expect(frame.topPng.length).toBe(1);
    expect(frame.tileOrder).toBeUndefined();
  });
});
