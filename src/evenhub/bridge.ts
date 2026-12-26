/**
 * Even Hub SDK wrapper: thin, sequential, no retries.
 * Delegates BLE reconnect and queueing to the SDK + native Even App layer.
 * Every awaited call has a time limit (SDK_CALL_TIMEOUT_MS): the scheduler runs
 * one frame at a time, so a call that never answers would end all drawing.
 *
 * Pattern modeled on weather-even-g2:
 *  - waitForEvenAppBridge() with a 6s timeout (mock-mode fallback)
 *  - Sequential awaited updateImage / updateText (caller serializes)
 *  - onEvent returns an unsubscribe handle
 *  - No watchdogs, no priority; re-sending a failed frame is bootstrap's job
 */
import {
  waitForEvenAppBridge,
  TextContainerUpgrade,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  validateEvenHubPageContainer,
  formatEvenHubPageContainerValidationError,
  type EvenAppBridge as EvenAppBridgeType,
  type CreateStartUpPageContainer,
  type RebuildPageContainer,
  type EvenHubEvent,
} from "@evenrealities/even_hub_sdk";
import { log, warn, error } from "../utils/logger";
import { isPerfLoggingEnabled, perfLog, perfLogLazy, perfNowMs } from "../perf/log";
import { recordImageSendSample } from "./congestion";

// ---------------------------------------------------------------------------
// Perf stats windows for SDK sends (dual trigger: time OR sample count;
// all counters reset on every flush so each window is independent).
//
// Purpose: distinguish SDK/BLE-bound latency from contention spikes. minSend
// is the transport floor — if minSend stays low while avgSend/maxSend rise
// after a notification, the link is being contended, not uniformly slowed.
// ---------------------------------------------------------------------------

const SEND_STATS_LOG_EVERY_MS = 4000;
const SEND_STATS_MIN_SAMPLES = 24;
const TEXT_SEND_SLOW_TRACE_MS = 60;

type SendWindow = {
  count: number;
  totalMs: number;
  maxMs: number;
  minMs: number;
  totalBytes: number;
  failed: number;
};

function newSendWindow(): SendWindow {
  return { count: 0, totalMs: 0, maxMs: 0, minMs: Number.POSITIVE_INFINITY, totalBytes: 0, failed: 0 };
}

let imgWindow = newSendWindow();
let textWindow = newSendWindow();
let sendStatsLastLogAtMs: number | null = null;

/** TEST HOOK: reset window counters so tests start from a clean slate. */
export function resetBridgePerfStatsForTests(): void {
  imgWindow = newSendWindow();
  textWindow = newSendWindow();
  sendStatsLastLogAtMs = null;
}

function recordSend(win: SendWindow, durMs: number, bytes: number, ok: boolean): void {
  win.count += 1;
  win.totalMs += durMs;
  if (durMs > win.maxMs) win.maxMs = durMs;
  if (durMs < win.minMs) win.minMs = durMs;
  win.totalBytes += bytes;
  if (!ok) win.failed += 1;
}

function windowLine(tag: string, win: SendWindow, nowMs: number): string {
  const avg = win.totalMs / win.count;
  const avgBytes = Math.round(win.totalBytes / win.count);
  return (
    `[Perf][${tag}] sends=${win.count} avgSend=${avg.toFixed(1)}ms maxSend=${win.maxMs.toFixed(1)}ms ` +
    `minSend=${win.minMs.toFixed(1)}ms avgBytes=${avgBytes} failed=${win.failed} t=${nowMs.toFixed(0)}`
  );
}

function maybeLogSendStats(force = false): void {
  if (!isPerfLoggingEnabled()) return;
  const now = perfNowMs();
  if (sendStatsLastLogAtMs === null) sendStatsLastLogAtMs = now;
  const byTime = now - sendStatsLastLogAtMs >= SEND_STATS_LOG_EVERY_MS;
  const byCount = imgWindow.count >= SEND_STATS_MIN_SAMPLES || textWindow.count >= SEND_STATS_MIN_SAMPLES;
  if (!force && !byTime && !byCount) return;
  // Skip silent windows — no empty log noise.
  if (imgWindow.count === 0 && textWindow.count === 0) {
    sendStatsLastLogAtMs = now;
    return;
  }
  if (imgWindow.count > 0) perfLog(windowLine("BridgeImg", imgWindow, now));
  if (textWindow.count > 0) perfLog(windowLine("BridgeText", textWindow, now));
  imgWindow = newSendWindow();
  textWindow = newSendWindow();
  sendStatsLastLogAtMs = now;
}

function imagePayloadBytes(data: ImageRawDataUpdate): number {
  const d = data.imageData;
  if (!d) return 0;
  if (typeof d === "string") return d.length;
  if (d instanceof ArrayBuffer) return d.byteLength;
  return d.length;
}

/**
 * Whether to apply the legacy compressMode workaround below. Escape hatch, off
 * by default.
 *
 * `false` (default) — leave `compressMode:2` on the payload; the Even App handles
 * it host-side. VALIDATED 2026-08-21 on Even App >=2.2.9: every image renders
 * `result=success` with the patch off. Our `min_app_version` is 2.2.9, so every
 * real install has a host that accepts `compressMode:2`. This is the SDK-intended
 * path.
 *
 * `true` — restore the old workaround: strip `compressMode` so the host treats
 * the bytes as uncompressed. Only needed on Even App <2.2.6, where
 * `compressMode:2` + uncompressed data returns `sendFailed` for every image.
 *
 * Background: the SDK JS never compresses (0.0.12/0.0.13/0.0.14 hardcode
 * `compressMode:2` and emit raw bytes — verified); any real LZ4 is host-side in
 * the Even App (>=2.2.6, which SDK 0.0.13 began requiring). So the old strip
 * actively disabled the host path on modern apps. (No measurable send-latency
 * change either way, but the two A/B runs had different payloads so that was
 * inconclusive — and payload size is irrelevant to the notification-congestion
 * issue regardless.)
 */
const COMPRESS_MODE_PATCH_ENABLED = false;

/**
 * Legacy @evenrealities/even_hub_sdk compressMode workaround for Even App <2.2.6
 * (see COMPRESS_MODE_PATCH_ENABLED — off by default).
 *
 * ImageRawDataUpdate.toJson unconditionally tags payloads with compressMode:2
 * (LZ4) but the SDK JS ships no compression code. On Even App <2.2.6 the host
 * returned sendFailed for every image; stripping compressMode restored rendering.
 * On >=2.2.6 the host handles compressMode:2 itself, so the strip is unnecessary.
 */
function patchImageCompressModeBug(): void {
  const cls = ImageRawDataUpdate as unknown as {
    toJson?: (model?: unknown) => Record<string, unknown>;
    __compressModePatched?: boolean;
  };
  if (typeof cls.toJson !== "function" || cls.__compressModePatched) return;
  const orig = cls.toJson.bind(ImageRawDataUpdate);
  cls.toJson = (model?: unknown) => {
    const json = orig(model);
    if (json && typeof json === "object" && "compressMode" in json) {
      delete (json as Record<string, unknown>).compressMode;
    }
    return json;
  };
  cls.__compressModePatched = true;
}

// ---------------------------------------------------------------------------
// compressMode A/B control (dev harness only — src/app/compress-ab.ts).
// Installs a conditional wrapper on ImageRawDataUpdate.toJson whose strip
// behavior follows a runtime override, so the harness can interleave strip vs
// no-strip within ONE session on IDENTICAL payloads (cancels device drift).
// A null override falls back to the shipped COMPRESS_MODE_PATCH_ENABLED default,
// so leaving it null after the test restores normal behavior.
// ---------------------------------------------------------------------------
let compressModeStripAbOverride: boolean | null = null;
let compressModeAbWrapperInstalled = false;

export function setCompressModeStripForAb(strip: boolean | null): void {
  compressModeStripAbOverride = strip;
  if (strip === null || compressModeAbWrapperInstalled) return;
  const cls = ImageRawDataUpdate as unknown as {
    toJson?: (model?: unknown) => Record<string, unknown>;
  };
  if (typeof cls.toJson !== "function") return;
  const orig = cls.toJson.bind(ImageRawDataUpdate);
  cls.toJson = (model?: unknown) => {
    const json = orig(model);
    const shouldStrip = compressModeStripAbOverride ?? COMPRESS_MODE_PATCH_ENABLED;
    if (shouldStrip && json && typeof json === "object" && "compressMode" in json) {
      delete (json as Record<string, unknown>).compressMode;
    }
    return json;
  };
  compressModeAbWrapperInstalled = true;
}

export type EvenHubEventHandler = (event: EvenHubEvent) => void;

const BRIDGE_INIT_TIMEOUT_MS = 6000;

/**
 * Limit for one SDK call. Well above the slowest healthy-but-congested send
 * measured (2620ms, see congestion.ts), so only a call that is not coming back
 * trips it. A call over the limit counts as failed and its late answer is ignored.
 *
 * The SDK has no way to cancel a call: one we gave up on may still be in the host
 * when the next one starts. That overlap is the accepted price for a slow or lost
 * answer not blocking all drawing for good.
 */
export const SDK_CALL_TIMEOUT_MS = 8000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: timeout after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** One SDK call under SDK_CALL_TIMEOUT_MS; rejects on timeout, so callers' catch paths cover it. */
function limited<T>(promise: Promise<T>, label: string): Promise<T> {
  return withTimeout(promise, SDK_CALL_TIMEOUT_MS, label);
}

export class EvenHubBridge {
  private bridge: EvenAppBridgeType | null = null;

  async init(): Promise<void> {
    if (COMPRESS_MODE_PATCH_ENABLED) patchImageCompressModeBug();
    // Self-label the capture so an A/B pair is unambiguous in the perf console.
    perfLog(`[Perf][CompressPatch] enabled=${COMPRESS_MODE_PATCH_ENABLED ? 1 : 0}`);
    try {
      this.bridge = await withTimeout(
        waitForEvenAppBridge(),
        BRIDGE_INIT_TIMEOUT_MS,
        "waitForEvenAppBridge"
      );
      log("[EvenHubBridge] Bridge ready.");
    } catch (err) {
      warn("[EvenHubBridge] Bridge init failed (running outside Even Hub?):", err);
      this.bridge = null;
    }
  }

  isReady(): boolean {
    return this.bridge != null;
  }

  /**
   * Validate a page against the SDK's own rules (z-order, menu limits, text
   * brightness) before it reaches the bridge. An invalid page would be rejected
   * by the host anyway (createStartUpPageContainer returns invalid /
   * rebuildPageContainer returns false), but that result is opaque and the SDK's
   * internal warning isn't visible in our on-device perf console. Validating here
   * surfaces the SPECIFIC reason through our logger and skips a doomed BLE send.
   * A fault in the validator itself must never block rendering, so on throw we
   * log and let the bridge proceed.
   */
  private validatePageContainer(
    container: CreateStartUpPageContainer | RebuildPageContainer,
    op: string
  ): boolean {
    try {
      const result = validateEvenHubPageContainer(container);
      if (result.valid) return true;
      error(`[EvenHubBridge] ${op}: invalid page — ${formatEvenHubPageContainerValidationError(result)}`);
      return false;
    } catch (err) {
      warn(`[EvenHubBridge] ${op}: page validation threw, proceeding anyway:`, err);
      return true;
    }
  }

  async setupPage(container: CreateStartUpPageContainer): Promise<boolean> {
    if (!this.bridge) {
      log("[EvenHubBridge] No bridge — skipping setupPage.");
      return false;
    }
    if (!this.validatePageContainer(container, "setupPage")) return false;
    const perfEnabled = isPerfLoggingEnabled();
    const startMs = perfEnabled ? perfNowMs() : 0;
    let success = false;
    try {
      const result = await limited(
        this.bridge.createStartUpPageContainer(container),
        "createStartUpPageContainer"
      );
      success = result === 0;
      if (!success) error("[EvenHubBridge] createStartUpPageContainer failed:", result);
      return success;
    } catch (err) {
      error("[EvenHubBridge] createStartUpPageContainer error:", err);
      return false;
    } finally {
      if (perfEnabled) {
        const durMs = perfNowMs() - startMs;
        perfLogLazy(
          () => `[Perf][Bridge] setupPage=${durMs.toFixed(1)}ms ok=${success ? 1 : 0} t=${startMs.toFixed(0)}`
        );
      }
    }
  }

  async rebuildPage(container: RebuildPageContainer): Promise<boolean> {
    if (!this.bridge) return false;
    if (!this.validatePageContainer(container, "rebuildPage")) return false;
    const perfEnabled = isPerfLoggingEnabled();
    const startMs = perfEnabled ? perfNowMs() : 0;
    let ok = false;
    try {
      ok = await limited(this.bridge.rebuildPageContainer(container), "rebuildPageContainer");
      return ok;
    } catch (err) {
      error("[EvenHubBridge] rebuildPageContainer error:", err);
      return false;
    } finally {
      if (perfEnabled) {
        const durMs = perfNowMs() - startMs;
        perfLogLazy(
          () => `[Perf][Bridge] rebuildPage=${durMs.toFixed(1)}ms ok=${ok ? 1 : 0} t=${startMs.toFixed(0)}`
        );
      }
    }
  }

  async updateImage(data: ImageRawDataUpdate): Promise<ImageRawDataUpdateResult | null> {
    if (!this.bridge) return null;
    // Congestion detection needs send timing even when perf logging is off,
    // so the clock reads here are unconditional. They are two perfNowMs()
    // calls around a multi-hundred-ms await — negligible.
    const perfEnabled = isPerfLoggingEnabled();
    const startMs = perfNowMs();
    let result: ImageRawDataUpdateResult | null = null;
    try {
      result = await limited(this.bridge.updateImageRawData(data), "updateImageRawData");
      return result;
    } catch (err) {
      error("[EvenHubBridge] updateImageRawData error:", err);
      return null;
    } finally {
      const durMs = perfNowMs() - startMs;
      const ok = result === ImageRawDataUpdateResult.success;
      if (ok) recordImageSendSample(durMs);
      if (perfEnabled) {
        const bytes = imagePayloadBytes(data);
        recordSend(imgWindow, durMs, bytes, ok);
        // Every image send gets a trace line: sends are the diagnosis target
        // and are individually slow (BLE), so the volume stays low.
        perfLogLazy(
          () =>
            `[Perf][ImgSend] tile=${data.containerID ?? -1} bytes=${bytes} ms=${durMs.toFixed(1)} ` +
            `result=${result ?? "error"} t=${startMs.toFixed(0)}`
        );
        maybeLogSendStats();
      }
    }
  }

  async updateText(containerID: number, containerName: string, content: string): Promise<boolean> {
    if (!this.bridge) return false;
    const perfEnabled = isPerfLoggingEnabled();
    const startMs = perfEnabled ? perfNowMs() : 0;
    let ok = false;
    try {
      ok = await limited(
        this.bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID, containerName, content })),
        "textContainerUpgrade"
      );
      return ok;
    } catch (err) {
      error("[EvenHubBridge] textContainerUpgrade error:", err);
      return false;
    } finally {
      if (perfEnabled) {
        const durMs = perfNowMs() - startMs;
        recordSend(textWindow, durMs, content.length, ok);
        // Text sends are frequent and normally fast: trace only the slow ones,
        // the window stats carry the distribution.
        if (durMs >= TEXT_SEND_SLOW_TRACE_MS || !ok) {
          perfLogLazy(
            () =>
              `[Perf][TextSend] container=${containerID} chars=${content.length} ms=${durMs.toFixed(1)} ` +
              `ok=${ok ? 1 : 0} t=${startMs.toFixed(0)}`
          );
        }
        maybeLogSendStats();
      }
    }
  }

  onEvent(handler: EvenHubEventHandler): () => void {
    if (!this.bridge) {
      log("[EvenHubBridge] No bridge — onEvent is a no-op.");
      return () => undefined;
    }
    try {
      return this.bridge.onEvenHubEvent((event) => handler(event));
    } catch (err) {
      error("[EvenHubBridge] Event subscription error:", err);
      return () => undefined;
    }
  }

  async showExitUI(): Promise<void> {
    if (!this.bridge) return;
    try {
      await limited(this.bridge.shutDownPageContainer(1), "shutDownPageContainer(1)");
    } catch (err) {
      error("[EvenHubBridge] shutDownPageContainer(1) error:", err);
    }
  }

  async shutdown(): Promise<void> {
    // Flush the final partial stats window before tearing down.
    maybeLogSendStats(true);
    if (!this.bridge) return;
    try {
      await limited(this.bridge.shutDownPageContainer(0), "shutDownPageContainer(0)");
    } catch (err) {
      error("[EvenHubBridge] shutDownPageContainer error:", err);
    }
  }
}
