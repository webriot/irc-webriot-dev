import { desktopApp } from "./desktop-app";

// Ember for Mac (apps/desktop), which the conversations offer someone using Ember in a browser on a Mac
// (components/workspace/get-the-app.tsx).

/**
 * Where the published app's disk images are, by the chip each is for, at addresses that don't change
 * (apps/desktop/README.md#publishing-the-mac-app).
 */
export const MAC_APP = {
  apple: "https://update.nyllon.com/ember/mac/Ember-mac-arm64.dmg",
  intel: "https://update.nyllon.com/ember/mac/Ember-mac-x64.dmg",
} as const;

export type MacChip = keyof typeof MAC_APP;

/**
 * Whether the app could open this Ember in the browser's place: on a Mac, at a secure address, as it opens
 * no other (apps/desktop/src/site-address.ts). An iPad says it's a Mac too, but has a touch screen.
 */
export const canUseMacApp = () => navigator.platform.startsWith("Mac") && navigator.maxTouchPoints === 0 && window.isSecureContext && !desktopApp();

/** What Chrome and the browsers built on it say of themselves when asked, which TypeScript's DOM types leave out. */
interface UserAgentData {
  getHighEntropyValues(hints: string[]): Promise<{ architecture?: string }>;
}

/** This Mac's chip, where the browser says, or null where it doesn't, as in Safari and Firefox. */
export async function macChip(): Promise<MacChip | null> {
  const { userAgentData } = navigator as Navigator & { userAgentData?: UserAgentData };
  const said = await userAgentData?.getHighEntropyValues(["architecture"]).catch(() => null);
  if (said?.architecture === "arm") return "apple";
  return said?.architecture === "x86" ? "intel" : null;
}
