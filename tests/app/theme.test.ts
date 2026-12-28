import { describe, expect, it, vi } from "vitest";
import page from "../../index.html?raw";
import { bindThemeButton, createThemeController } from "../../src/app/theme";

function setup(initial?: string) {
  const root = { dataset: { theme: initial } };
  const system = Object.assign(new EventTarget(), { matches: false });
  const save = vi.fn();
  const load = vi.fn(async (): Promise<string | null> => null);
  const theme = createThemeController({ root, system, save, load });
  const button = Object.assign(new EventTarget(), { setAttribute: vi.fn() });
  bindThemeButton(button, theme);
  return { root, system, save, load, theme, button };
}

describe("phone theme", () => {
  it("follows live system changes without setting or saving a choice", async () => {
    const { root, system, theme, button, save } = setup();
    await theme.restore();
    expect(theme.isDark()).toBe(false);
    system.matches = true;
    system.dispatchEvent(new Event("change"));
    expect(theme.isDark()).toBe(true);
    expect(button.setAttribute).toHaveBeenLastCalledWith("aria-checked", "true");
    expect(root.dataset.theme).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("flips and saves on each click and keeps the choice across system changes", () => {
    const { root, system, theme, button, save } = setup();
    button.dispatchEvent(new Event("click"));
    expect(root.dataset.theme).toBe("dark");
    expect(save).toHaveBeenLastCalledWith("dark");
    button.dispatchEvent(new Event("click"));
    expect(root.dataset.theme).toBe("light");
    expect(save).toHaveBeenLastCalledWith("light");
    system.matches = true;
    system.dispatchEvent(new Event("change"));
    expect(theme.isDark()).toBe(false);
    expect(button.setAttribute).toHaveBeenLastCalledWith("aria-checked", "false");
  });

  it("reflects the prepaint choice immediately", () => {
    const { button } = setup("dark");
    expect(button.setAttribute).toHaveBeenCalledWith("aria-checked", "true");
  });

  it("applies a restored choice and updates the button", async () => {
    const { root, theme, button, load } = setup();
    load.mockResolvedValue("dark");
    await theme.restore();
    expect(root.dataset.theme).toBe("dark");
    expect(button.setAttribute).toHaveBeenLastCalledWith("aria-checked", "true");
  });

  it("ignores a restore that finishes after a toggle", async () => {
    const { root, theme, load } = setup();
    load.mockResolvedValue("light");
    const restoring = theme.restore();
    theme.toggle();
    await restoring;
    expect(root.dataset.theme).toBe("dark");
  });

  it("treats invalid choices as unset", async () => {
    const { theme, load, system } = setup("invalid");
    system.matches = true;
    load.mockResolvedValue("invalid");
    await theme.restore();
    expect(theme.isDark()).toBe(true);
  });

  it("uses identical declarations for system dark and explicit dark", () => {
    const system = page.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/);
    const explicit = page.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/);
    expect(system?.[1]).toContain("color-scheme: dark");
    expect(explicit?.[1].trim().replace(/\s+/g, " ")).toBe(system?.[1].trim().replace(/\s+/g, " "));
  });
});
