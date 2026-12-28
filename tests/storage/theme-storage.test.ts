import { describe, expect, it, vi } from "vitest";
import { createThemeStorage } from "../../src/storage/theme-storage";

const key = "solitaire-theme";

function setup(value: string | null = null) {
  const local = {
    getItem: () => value,
    setItem: vi.fn((_key: string, choice: string) => {
      value = choice;
    }),
  };
  const sdk = { get: vi.fn(async () => "dark"), set: vi.fn(async () => {}) };
  const storage = createThemeStorage(key, () => local);
  return { local, sdk, storage };
}

describe("theme storage", () => {
  it("reads a valid local choice before consulting the SDK", async () => {
    const { storage, sdk } = setup("light");
    await storage.connect(sdk);
    expect(await storage.load()).toBe("light");
    expect(sdk.get).not.toHaveBeenCalled();
  });

  it("copies a valid SDK choice over invalid local data", async () => {
    const { storage, sdk, local } = setup("invalid");
    await storage.connect(sdk);
    expect(await storage.load()).toBe("dark");
    expect(sdk.get).toHaveBeenCalledWith(key);
    expect(local.setItem).toHaveBeenCalledWith(key, "dark");
  });

  it("ignores invalid values in both stores", async () => {
    const { storage, sdk, local } = setup("invalid");
    sdk.get.mockResolvedValue("invalid");
    await storage.connect(sdk);
    expect(await storage.load()).toBeNull();
    expect(local.setItem).not.toHaveBeenCalled();
  });

  it("writes locally at once and sends the latest choice on connection", async () => {
    const { storage, sdk, local } = setup();
    void storage.save("dark");
    void storage.save("light");
    expect(local.getItem()).toBe("light");
    await storage.connect(sdk);
    expect(sdk.set).toHaveBeenCalledTimes(1);
    expect(sdk.set).toHaveBeenCalledWith(key, "light");
  });

  it("keeps a save made during the SDK read in both stores", async () => {
    const { storage, sdk, local } = setup();
    await storage.connect(sdk);
    const reading = storage.load();
    await storage.save("light");
    expect(await reading).toBe("light");
    expect(sdk.set).toHaveBeenCalledWith(key, "light");
    expect(local.getItem()).toBe("light");
    expect(local.setItem).toHaveBeenCalledTimes(1);
  });

  it("keeps a local choice written elsewhere during the SDK read", async () => {
    const { storage, sdk, local } = setup();
    await storage.connect(sdk);
    const reading = storage.load();
    local.setItem(key, "light");
    expect(await reading).toBe("light");
    expect(local.setItem).toHaveBeenCalledTimes(1);
  });

  it("tolerates inaccessible localStorage and rejecting SDK reads and writes", async () => {
    const storage = createThemeStorage(key, () => {
      throw new Error("No storage");
    });
    const sdk = {
      get: vi.fn().mockRejectedValue(new Error("Read failed")),
      set: vi.fn().mockRejectedValue(new Error("Write failed")),
    };
    await storage.connect(sdk);
    expect(await storage.load()).toBeNull();
    await storage.save("dark");
    expect(sdk.set).toHaveBeenCalledWith(key, "dark");
    expect(await storage.load()).toBe("dark");
    await storage.connect(sdk);
  });
});
