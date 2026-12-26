import { beforeEach, describe, expect, it } from "vitest";
import { clearUndo } from "../../src/features/undo";
import { rootReducer, initialState } from "../../src/state/reducer";
import { focusIndexToTarget, focusTargetToIndex } from "../../src/state/ui-mode";
import { FOCUS_INDEX_FIRST_TABLEAU } from "../../src/state/constants";
import type { AppState } from "../../src/state/types";
import type { Card, GameState } from "../../src/game/types";

/**
 * FOCUS_MOVE in select_destination when the selection source cannot name any legal
 * destination (a foundation or an empty/short tableau pile as source). With move assist
 * on, focus skips illegal spots, so nothing qualifies and focus stays; with assist off
 * every non-stock, non-waste slot is visitable as usual.
 */
function card(id: string, rank: Card["rank"], suit: Card["suit"]): Card {
  return { id, rank, suit, faceUp: true };
}

function game(): GameState {
  const tableau = Array.from({ length: 7 }, () => ({ hidden: [] as Card[], visible: [] as Card[] }));
  tableau[3] = { hidden: [], visible: [card("9h", 9, "H")] };
  return {
    stock: [card("s9s", 9, "S")],
    waste: [],
    foundations: [{ cards: [card("a", 1, "C")] }, { cards: [] }, { cards: [] }, { cards: [] }],
    tableau: tableau as GameState["tableau"],
    moves: 0,
    won: false,
  };
}

function selecting(source: AppState["ui"]["focus"], focusIndex: number, moveAssist: boolean): AppState {
  return {
    game: game(),
    ui: {
      ...initialState.ui,
      mode: "select_destination",
      focus: focusIndexToTarget(focusIndex),
      selection: { source, selectedCardCount: 1 },
      moveAssist,
    },
  };
}

describe("FOCUS_MOVE with a selection source that has no resolvable destinations", () => {
  beforeEach(() => clearUndo());

  const foundationSource = { area: "foundation" as const, index: 0 };
  const emptyPileSource = { area: "tableau" as const, index: 5 };

  for (const [name, source] of [
    ["foundation", foundationSource],
    ["empty tableau pile", emptyPileSource],
  ] as const) {
    it(`keeps focus put with move assist on (source: ${name})`, () => {
      const start = FOCUS_INDEX_FIRST_TABLEAU + 1;
      const state = selecting(source, start, true);

      const next = rootReducer(state, { type: "FOCUS_MOVE", direction: "next" });
      const prev = rootReducer(state, { type: "FOCUS_MOVE", direction: "prev" });

      expect(focusTargetToIndex(next.ui.focus)).toBe(start);
      expect(focusTargetToIndex(prev.ui.focus)).toBe(start);
    });

    it(`still steps to the neighbouring slot with move assist off (source: ${name})`, () => {
      const start = FOCUS_INDEX_FIRST_TABLEAU + 1;
      const state = selecting(source, start, false);

      const next = rootReducer(state, { type: "FOCUS_MOVE", direction: "next" });
      const prev = rootReducer(state, { type: "FOCUS_MOVE", direction: "prev" });

      expect(focusTargetToIndex(next.ui.focus)).toBe(start + 1);
      expect(focusTargetToIndex(prev.ui.focus)).toBe(start - 1);
    });
  }

  it("with assist on and a real source, focus still lands only on legal destinations", () => {
    // 8 of hearts on tableau 3 can go onto no black 9 here, so only foundations/empties qualify.
    const g = game();
    g.tableau[3] = { hidden: [], visible: [card("8h", 8, "H")] };
    g.tableau[1] = { hidden: [], visible: [card("9c", 9, "C")] };
    const state: AppState = {
      game: g,
      ui: {
        ...initialState.ui,
        mode: "select_destination",
        focus: focusIndexToTarget(FOCUS_INDEX_FIRST_TABLEAU + 3),
        selection: { source: { area: "tableau", index: 3 }, selectedCardCount: 1 },
        moveAssist: true,
      },
    };

    const next = rootReducer(state, { type: "FOCUS_MOVE", direction: "next" });

    // Empty piles 4..6 are legal for an 8 only if it is a king: not so. The black 9 in column 1 is.
    expect(focusTargetToIndex(next.ui.focus)).toBe(FOCUS_INDEX_FIRST_TABLEAU + 1);
  });
});
