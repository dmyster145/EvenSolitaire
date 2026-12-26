/**
 * Every awaited SDK call has a time limit: past it the call reads as failed, is
 * logged, and a late answer changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  type CreateStartUpPageContainer,
  type RebuildPageContainer,
} from "@evenrealities/even_hub_sdk";
import { EvenHubBridge, SDK_CALL_TIMEOUT_MS } from "../../src/evenhub/bridge";
import { currentSendEwmaMs, resetCongestionForTests } from "../../src/evenhub/congestion";
import { composeInputModePage, composeStartupPage } from "../../src/render/page";
import { attachBridgeInstance, createFakeSdkBridge } from "./fake-bridge";

const image = () => new ImageRawDataUpdate({ containerID: 1, containerName: "t", imageData: new Uint8Array(4) });

type Method =
  | "createStartUpPageContainer"
  | "rebuildPageContainer"
  | "updateImageRawData"
  | "textContainerUpgrade"
  | "shutDownPageContainer";

const CASES: Array<[string, Method, unknown, (hub: EvenHubBridge) => Promise<unknown>, unknown]> = [
  ["setupPage", "createStartUpPageContainer", 0, (h) => h.setupPage(composeStartupPage() as CreateStartUpPageContainer), false],
  ["rebuildPage", "rebuildPageContainer", true, (h) => h.rebuildPage(composeInputModePage() as RebuildPageContainer), false],
  ["updateImage", "updateImageRawData", ImageRawDataUpdateResult.success, (h) => h.updateImage(image()), null],
  ["updateText", "textContainerUpgrade", true, (h) => h.updateText(1, "t", "x"), false],
  ["showExitUI", "shutDownPageContainer", true, (h) => h.showExitUI(), undefined],
  ["shutdown", "shutDownPageContainer", true, (h) => h.shutdown(), undefined],
];

let errors: ReturnType<typeof vi.spyOn>;

function bridgeWith(method: Method, call: () => Promise<unknown>): EvenHubBridge {
  const hub = new EvenHubBridge();
  attachBridgeInstance(hub, { ...createFakeSdkBridge(), [method]: call } as never);
  return hub;
}

beforeEach(() => {
  vi.useFakeTimers();
  resetCongestionForTests();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  resetCongestionForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SDK call time limit", () => {
  it("sits well above the slowest congested send measured (2620 ms)", () => {
    expect(SDK_CALL_TIMEOUT_MS).toBe(8000);
  });

  it.each(CASES)("%s: no answer reads as a failed call", async (_name, method, _good, run, failed) => {
    const settled = vi.fn();
    void run(bridgeWith(method, () => new Promise(() => {}))).then(settled);
    await vi.advanceTimersByTimeAsync(SDK_CALL_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(failed);
    expect(String(errors.mock.calls[0]?.[1])).toContain("timeout after 8000ms");
  });

  it.each(CASES)("%s: a late answer or rejection is ignored", async (_name, method, good, run, failed) => {
    for (const late of [
      () => new Promise((resolve) => setTimeout(() => resolve(good), 9000)),
      () => new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 9000)),
    ]) {
      const settled = vi.fn();
      void run(bridgeWith(method, late)).then(settled);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toHaveBeenCalledExactlyOnceWith(failed);
    }
  });

  it.each(CASES)("%s: an answer in time clears the limit", async (_name, method, good, run) => {
    await run(bridgeWith(method, async () => good));
    expect(vi.getTimerCount()).toBe(0);
    expect(errors).not.toHaveBeenCalled();
  });

  it("a timed-out image is not a congestion sample, not even when it lands late", async () => {
    const late = () => new Promise((resolve) => setTimeout(() => resolve(ImageRawDataUpdateResult.success), 9000));
    void bridgeWith("updateImageRawData", late).updateImage(image());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(currentSendEwmaMs()).toBeNull();
  });
});
