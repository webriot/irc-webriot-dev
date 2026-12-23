import { describe, expect, it, vi } from "vitest";
import { inTheDesktopApp } from "@/test-desktop-app";
import { inAMacBrowser } from "@/test-mac-browser";
import { canUseMacApp, macChip } from "./mac-app";

describe("Whether the Mac app could take the browser's place", () => {
  it("could on a Mac", () => {
    inAMacBrowser();
    expect(canUseMacApp()).toBe(true);
  });

  it.each([
    ["Windows", { platform: "Win32" }],
    ["Linux", { platform: "Linux x86_64" }],
    ["an iPhone", { platform: "iPhone", maxTouchPoints: 5 }],
    ["an iPad, which says it's a Mac", { maxTouchPoints: 5 }],
    ["a Mac, at an address that isn't secure, which the app doesn't open", { secure: false }],
  ])("couldn't on %s", (_, browser) => {
    inAMacBrowser(browser);
    expect(canUseMacApp()).toBe(false);
  });

  it("couldn't in the app itself", () => {
    inAMacBrowser();
    inTheDesktopApp();
    expect(canUseMacApp()).toBe(false);
  });
});

describe("Which chip this Mac has", () => {
  it.each([
    ["apple", "arm"],
    ["intel", "x86"],
    // What Chrome answers where it doesn't know, or would rather not say.
    [null, ""],
    [null, undefined],
  ])("is %s where the browser says %j", async (chip, architecture) => {
    const answer = vi.fn(async () => ({ architecture }));
    inAMacBrowser({ chip: answer });
    expect(await macChip()).toBe(chip);
    expect(answer).toHaveBeenCalledExactlyOnceWith(["architecture"]);
  });

  it("isn't known in a browser that can't be asked, or refuses to say", async () => {
    inAMacBrowser();
    expect(await macChip()).toBeNull();
    inAMacBrowser({ chip: () => Promise.reject(new DOMException("No", "NotAllowedError")) });
    expect(await macChip()).toBeNull();
  });
});
