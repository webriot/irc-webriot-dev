import type { Page } from "@playwright/test";
import { allowClipboard } from "../../fixtures";
import { expect, test, type Members } from "./fixtures";

/** Where the Mac app's disk images are, which no test reaches. */
const DOWNLOADS = "https://update.nyllon.com/ember/mac/";

const conversations = (page: Page) => page.getByRole("complementary", { name: "Conversations" });
const offer = (page: Page) => conversations(page).getByRole("region", { name: "Ember for Mac" });

/**
 * Signs Ada in on a Mac, or on `platform`, whatever the tests run on, in a browser that doesn't say which
 * chip it has, as Safari doesn't. Answers them and what's asked of the downloads, with the page each was
 * told it's from.
 */
async function signInOnAMac(members: Members, platform = "MacIntel") {
  const asked: Array<{ file: string; from: string | undefined }> = [];
  const ada = await members.signIn("Ada", {
    context: { viewport: { width: 1280, height: 800 } },
    beforeOpen: async (page) => {
      await page.context().addInitScript((platform) => {
        for (const [name, value] of Object.entries({ platform, maxTouchPoints: 0, userAgentData: undefined })) Object.defineProperty(Navigator.prototype, name, { value, configurable: true });
      }, platform);
      await page.context().route(`${DOWNLOADS}**`, (route) => {
        asked.push({ file: route.request().url().slice(DOWNLOADS.length), from: route.request().headers().referer });
        // The browser stays on the page, as when a link turns out to be a download.
        return route.abort("aborted");
      });
    },
  });
  return { ada, asked };
}

test.describe("Get the App", () => {
  test("offers someone on a Mac the app at the foot of their conversations, then the address to enter in it", async ({ members, baseURL }) => {
    const { ada, asked } = await signInOnAMac(members);
    await expect(offer(ada.page)).toBeVisible();
    const [sidebar, list, card] = await conversations(ada.page).evaluate((aside) =>
      [aside, aside.firstElementChild!, aside.lastElementChild!].map((element) => element.getBoundingClientRect().toJSON() as DOMRect),
    );
    // Under the list, 8px from it and from the sidebar's edges, the last of which has a line along it.
    expect(list!.top).toBe(sidebar!.top);
    expect(card).toMatchObject({ top: list!.bottom + 8, left: sidebar!.left + 8, right: sidebar!.right - 9, bottom: sidebar!.bottom - 8 });

    const room = ada.page.url();
    await offer(ada.page).getByRole("link", { name: "Get the App" }).click();
    await expect.poll(() => asked).toEqual([{ file: "Ember-mac-arm64.dmg", from: undefined }]);
    await expect(ada.page).toHaveURL(room);

    const { host, origin } = new URL(baseURL!);
    await expect(offer(ada.page)).toContainText("When Ember opens, enter this address.");
    await expect(offer(ada.page).getByRole("button", { name: `Copy ${host}` })).toBeFocused();
    await allowClipboard(ada.page.context());
    await ada.page.keyboard.press("Enter");
    await expect.poll(() => ada.page.evaluate(() => navigator.clipboard.readText())).toBe(origin);
    await offer(ada.page).getByRole("link", { name: "Intel Mac? Get this one instead" }).click();
    await expect.poll(() => asked.slice(1)).toEqual([{ file: "Ember-mac-x64.dmg", from: undefined }]);

    await ada.page.reload();
    await ada.connected();
    await expect(offer(ada.page)).toHaveCount(0);
  });

  test("goes for good once dismissed, in every tab", async ({ members }) => {
    const { ada } = await signInOnAMac(members);
    const other = await ada.page.context().newPage();
    await other.goto(ada.page.url());
    await expect(offer(other)).toBeVisible();

    await offer(ada.page).getByRole("button", { name: "Dismiss" }).click();
    await expect(offer(ada.page)).toHaveCount(0);
    await expect(offer(other)).toHaveCount(0);
    await other.reload();
    await expect(conversations(other).getByRole("region", { name: "Rooms" })).toBeVisible();
    await expect(offer(other)).toHaveCount(0);
  });

  test("is only for a window that has the conversations beside the page, on a Mac", async ({ members }) => {
    const { ada } = await signInOnAMac(members);
    await ada.page.setViewportSize({ width: 901, height: 700 });
    await expect(offer(ada.page)).toBeInViewport({ ratio: 1 });
    await ada.page.setViewportSize({ width: 900, height: 700 });
    await ada.page.getByRole("button", { name: "Open conversations" }).click();
    await expect(conversations(ada.page).getByRole("region", { name: "Rooms" })).toBeVisible();
    await expect(offer(ada.page)).toHaveCount(0);

    const { ada: onWindows } = await signInOnAMac(members, "Win32");
    await expect(conversations(onWindows.page).getByRole("region", { name: "Rooms" })).toBeVisible();
    await expect(offer(onWindows.page)).toHaveCount(0);
  });
});
