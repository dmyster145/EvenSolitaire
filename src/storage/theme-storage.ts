import { isThemeChoice, type ThemeChoice } from "../app/theme";

export interface ThemeSdk {
  get(key: string): Promise<unknown>;
  set(key: string, value: ThemeChoice): Promise<unknown>;
}

export function createThemeStorage(key: string, local: () => Pick<Storage, "getItem" | "setItem">) {
  let sdk: ThemeSdk | undefined;
  let saved: ThemeChoice | null = null;

  function readLocal(): ThemeChoice | null {
    try {
      const choice = local().getItem(key);
      return isThemeChoice(choice) ? choice : null;
    } catch {
      return null;
    }
  }

  function writeLocal(choice: ThemeChoice): void {
    try {
      local().setItem(key, choice);
    } catch {
      // The SDK can still persist the choice.
    }
  }

  async function writeSdk(choice: ThemeChoice): Promise<void> {
    try {
      await sdk?.set(key, choice);
    } catch {
      // Keep the local choice when the bridge is unavailable.
    }
  }

  async function save(choice: ThemeChoice): Promise<void> {
    saved = choice;
    writeLocal(choice);
    await writeSdk(choice);
  }

  async function connect(bridge: ThemeSdk): Promise<void> {
    sdk = bridge;
    if (saved) await writeSdk(saved);
  }

  async function load(): Promise<ThemeChoice | null> {
    const current = saved ?? readLocal();
    if (current || !sdk) return current;

    let choice: unknown;
    try {
      choice = await sdk.get(key);
    } catch {
      // A choice may still have arrived while the read was pending.
    }

    const latest = saved ?? readLocal();
    if (latest) return latest;
    if (!isThemeChoice(choice)) return null;
    writeLocal(choice);
    return choice;
  }

  return { load, save, connect };
}
