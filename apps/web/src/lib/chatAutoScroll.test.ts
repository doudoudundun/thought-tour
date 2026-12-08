import { describe, expect, it } from "vitest";
import {
  createInitialScrollFollowState,
  evaluateScrollFollow,
  isNearBottom
} from "./chatAutoScroll.js";

describe("chatAutoScroll", () => {
  it("stays pinned during programmatic streaming growth while at bottom", () => {
    let state = createInitialScrollFollowState();
    state = evaluateScrollFollow(state, {
      scrollTop: 500,
      scrollHeight: 1000,
      clientHeight: 500,
      programmatic: true
    });
    expect(state.pinned).toBe(true);
    expect(state.hasNewContentBelow).toBe(false);

    state = evaluateScrollFollow(state, {
      scrollTop: 700,
      scrollHeight: 1200,
      clientHeight: 500,
      programmatic: true
    });
    expect(state.pinned).toBe(true);
    expect(state.hasNewContentBelow).toBe(false);
  });

  it("unpins immediately on upward scroll or scrollbar drag and does not snap back during streaming", () => {
    let state = createInitialScrollFollowState();
    state = evaluateScrollFollow(state, {
      scrollTop: 500,
      scrollHeight: 1000,
      clientHeight: 500,
      programmatic: true
    });

    // User wheels up or drags scrollbar slightly upward while reading earlier output
    state = evaluateScrollFollow(state, {
      scrollTop: 420,
      scrollHeight: 1000,
      clientHeight: 500,
      userIntentScrollUp: true
    });
    expect(state.pinned).toBe(false);
    expect(state.hasNewContentBelow).toBe(true);

    // Model streams more output so scrollHeight grows, scrollTop stays where user put it
    state = evaluateScrollFollow(state, {
      scrollTop: 420,
      scrollHeight: 1450,
      clientHeight: 500
    });
    expect(state.pinned).toBe(false);
    expect(state.hasNewContentBelow).toBe(true);
  });

  it("unpins when scrollbar thumb drag leaves bottom and re-pins when scrolling back near bottom", () => {
    let state = createInitialScrollFollowState();
    state = evaluateScrollFollow(state, {
      scrollTop: 600,
      scrollHeight: 1100,
      clientHeight: 500,
      programmatic: true
    });

    state = evaluateScrollFollow(state, {
      scrollTop: 300,
      scrollHeight: 1100,
      clientHeight: 500,
      scrollbarDragging: true
    });
    expect(state.pinned).toBe(false);

    // User drags back within 20px of bottom
    expect(isNearBottom(585, 1100, 500)).toBe(true);
    state = evaluateScrollFollow(state, {
      scrollTop: 585,
      scrollHeight: 1100,
      clientHeight: 500
    });
    expect(state.pinned).toBe(true);
    expect(state.hasNewContentBelow).toBe(false);
  });
});
