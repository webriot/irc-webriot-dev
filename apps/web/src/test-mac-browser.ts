import { onTestFinished } from "vitest";

interface MacBrowser {
  /** What it says the device is, which an iPad's browser says as a Mac's does. */
  platform?: string;
  /** How many fingers the screen can tell apart, which is none on a Mac. */
  maxTouchPoints?: number;
  /** Whether the page is at a secure address, as over HTTPS. */
  secure?: boolean;
  /** Its answer to which chip the Mac has, as Chrome gives one. Safari and Firefox can't be asked. */
  chip?: () => Promise<{ architecture?: string }>;
}

/** Opens the page in a browser on a Mac for the test, at a secure address, in Safari unless it can say its `chip`. */
export function inAMacBrowser({ platform = "MacIntel", maxTouchPoints = 0, secure = true, chip }: MacBrowser = {}) {
  const says = { platform, maxTouchPoints, userAgentData: chip && { getHighEntropyValues: chip } };
  for (const [name, value] of Object.entries(says)) Object.defineProperty(navigator, name, { value, configurable: true });
  Object.defineProperty(window, "isSecureContext", { value: secure, configurable: true });
  onTestFinished(() => {
    for (const name of Object.keys(says)) Reflect.deleteProperty(navigator, name);
    Reflect.deleteProperty(window, "isSecureContext");
  });
}
