/**
 * The serialized PNG encode queue in png-utils: a failed encode must reach its own caller
 * but must not poison the queue for the next one, and the perf summary's label census must
 * list the busiest labels first and cap at four.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UPNG from "upng-js";
import { canvasToGreyscaleIndexedPngUint8Bytes } from "../../src/render/png-utils";
import {
  resetPerfLogState,
  setPerfLoggingEnabledForTests,
  setPerfNowProvider,
} from "../../src/perf/log";

function canvasOf(rgba: number[], width: number, height: number): HTMLCanvasElement {
  return {
    width,
    height,
    getContext: () => ({
      getImageData: () => ({ data: new Uint8ClampedArray(rgba), width, height }),
    }),
  } as unknown as HTMLCanvasElement;
}

function whiteCanvas(): HTMLCanvasElement {
  return canvasOf([255, 255, 255, 255], 1, 1);
}

function throwingCanvas(message: string): HTMLCanvasElement {
  return {
    width: 1,
    height: 1,
    getContext: () => ({
      getImageData: () => {
        throw new Error(message);
      },
    }),
  } as unknown as HTMLCanvasElement;
}

describe("png encode queue", () => {
  afterEach(() => {
    resetPerfLogState();
    vi.restoreAllMocks();
  });

  it("rejects the caller of a failing encode and still serves the encodes queued behind it", async () => {
    const failing = canvasToGreyscaleIndexedPngUint8Bytes(throwingCanvas("boom"), "bad");
    const after = canvasToGreyscaleIndexedPngUint8Bytes(whiteCanvas(), "good");
    // Attach the rejection handler before awaiting anything else.
    const failure = expect(failing).rejects.toThrow("boom");

    const bytes = await after;
    await failure;

    // PNG signature: the queued encode produced a real image.
    expect(Array.from(bytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it("keeps serving encodes after an earlier failure has fully settled", async () => {
    await expect(canvasToGreyscaleIndexedPngUint8Bytes(throwingCanvas("first"), "bad")).rejects.toThrow("first");
    await expect(canvasToGreyscaleIndexedPngUint8Bytes(throwingCanvas("second"), "bad")).rejects.toThrow("second");

    const bytes = await canvasToGreyscaleIndexedPngUint8Bytes(whiteCanvas(), "good");
    expect(bytes.length).toBeGreaterThan(8);
  });

  it("encodes pixels that decode back to the same size and grey levels", async () => {
    // 4x2 checkerboard of black and white.
    const px: number[] = [];
    for (let i = 0; i < 8; i++) px.push(...(i % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const bytes = await canvasToGreyscaleIndexedPngUint8Bytes(canvasOf(px, 4, 2), "rt");

    const img = UPNG.decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect([img.width, img.height]).toEqual([4, 2]);
    expect(Array.from(new Uint8Array(UPNG.toRGBA8(img)[0]!))).toEqual(px);
  });

  describe("perf summary label census", () => {
    let logSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      let now = 0;
      setPerfNowProvider(() => (now += 1));
      setPerfLoggingEnabledForTests(true);
      logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    });

    it("lists labels by descending count and shows at most four", async () => {
      const plan: Array<[string, number]> = [
        ["rare", 1],
        ["common", 9],
        ["mid", 5],
        ["low", 3],
        ["tiny", 2],
      ];
      for (const [label, n] of plan) {
        for (let i = 0; i < n; i++) await canvasToGreyscaleIndexedPngUint8Bytes(whiteCanvas(), label);
      }
      // 1+9+5+3+2 = 20 encodes: exactly one summary window.
      const line = logSpy.mock.calls
        .map((c: unknown[]) => String(c[0]))
        .find((l: string) => l.includes("[Perf][PngEncodeSummary]"));

      expect(line).toBeDefined();
      expect(line).toContain("labels=common:9,mid:5,low:3,tiny:2");
      expect(line).not.toContain("rare");
    });
  });
});
