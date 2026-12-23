import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountContext, useAccount } from "@/hooks/use-account";
import { inTheDesktopApp } from "@/test-desktop-app";
import { inAMacBrowser } from "@/test-mac-browser";
import { GetTheApp } from "./get-the-app";

const APPLE = "https://update.nyllon.com/ember/mac/Ember-mac-arm64.dmg";
const INTEL = "https://update.nyllon.com/ember/mac/Ember-mac-x64.dmg";

/** The address of each link followed. jsdom has no way to follow one, so none is. */
const followed: string[] = [];
const follow = (event: MouseEvent) => {
  const link = (event.target as Element).closest("a");
  if (!link) return;
  followed.push(link.href);
  event.preventDefault();
};

beforeEach(() => window.addEventListener("click", follow));

afterEach(() => {
  window.removeEventListener("click", follow);
  followed.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Opens Ember, as a new tab does, in a workspace whose custom domain is `customDomain`. */
function openEmber({ customDomain = null }: { customDomain?: string | null } = {}) {
  const Page = () => (
    <AccountContext value={{ ...useAccount(), customDomain }}>
      <GetTheApp workspaceName="Analytical Engines" />
    </AccountContext>
  );
  const { unmount } = render(<Page />);
  return { user: userEvent.setup(), close: unmount };
}

const card = () => screen.queryByRole("region", { name: "Ember for Mac" });
const getTheApp = () => screen.getByRole("link", { name: "Get the App" });
const intelLink = () => screen.queryByRole("link", { name: "Intel Mac? Get this one instead" });
/** Waits for the browser to have said which chip this Mac has, where it can. */
const chipKnown = () => act(async () => {});

describe("Get the App", () => {
  it("offers someone on a Mac the app, for Apple silicon where the browser doesn't say which chip it has", async () => {
    inAMacBrowser();
    openEmber();
    await chipKnown();
    expect(card()).toHaveTextContent("Analytical Engines in your Dock, with notifications of its own.");
    expect(getTheApp()).toHaveAttribute("href", APPLE);
    // The downloads don't hear which server's page the link was on.
    expect(getTheApp()).toHaveAttribute("rel", "noreferrer");
    expect(intelLink()).not.toBeInTheDocument();
  });

  it.each([
    ["arm", APPLE],
    ["x86", INTEL],
  ])("offers the app for this Mac's chip where the browser says it's %s", async (architecture, address) => {
    inAMacBrowser({ chip: async () => ({ architecture }) });
    const { user } = openEmber();
    await waitFor(() => expect(getTheApp()).toHaveAttribute("href", address));
    await user.click(getTheApp());
    expect(followed).toEqual([address]);
    expect(intelLink()).not.toBeInTheDocument();
  });

  it("isn't offered where the app couldn't open Ember, or Ember is out of the browser already", () => {
    inAMacBrowser({ platform: "Win32" });
    openEmber().close();
    expect(card()).not.toBeInTheDocument();

    inAMacBrowser();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)", addEventListener() {}, removeEventListener() {} }));
    openEmber();
    expect(card()).not.toBeInTheDocument();
  });

  it("isn't offered in the desktop app", () => {
    inAMacBrowser();
    inTheDesktopApp();
    openEmber();
    expect(card()).not.toBeInTheDocument();
  });

  it("goes for good once it's dismissed", async () => {
    inAMacBrowser();
    const { user, close } = openEmber();
    await user.click(within(card()!).getByRole("button", { name: "Dismiss" }));
    expect(card()).not.toBeInTheDocument();
    close();
    openEmber();
    expect(card()).not.toBeInTheDocument();
  });

  it("goes when another tab is done with it, and stays through what else that tab keeps", () => {
    inAMacBrowser();
    openEmber();
    const kept = (key: string) => act(() => void window.dispatchEvent(new StorageEvent("storage", { key, newValue: "1" })));
    kept("ember:appearance");
    expect(card()).toBeInTheDocument();
    kept("ember:get-the-app");
    expect(card()).not.toBeInTheDocument();
  });

  it("gives the address to enter in the app once they get it, to copy, until Ember opens again", async () => {
    inAMacBrowser();
    const { user, close } = openEmber();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const link = getTheApp();
    await user.click(link);
    expect(followed).toEqual([APPLE]);

    expect(card()).toHaveTextContent("When Ember opens, enter this address.");
    const address = within(card()!).getByRole("button", { name: `Copy ${location.host}` });
    expect(address).toHaveTextContent(location.host);
    // It takes the focus of the link that went, saying what it's for.
    expect(address).toHaveFocus();
    expect(address).toHaveAccessibleDescription("When Ember opens, enter this address.");
    await user.click(address);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(location.origin);
    await waitFor(() => expect(address).toHaveClass("text-positive"));

    // The other chip's app is a link of its own: the browser may follow the one clicked only now, after the page changed.
    expect(intelLink()).toHaveAttribute("href", INTEL);
    expect(intelLink()).toHaveAttribute("rel", "noreferrer");
    expect(link).not.toBeInTheDocument();
    expect(link).toHaveAttribute("href", APPLE);

    // Another tab being done with the offer doesn't take the address away.
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "ember:get-the-app", newValue: "1" })));
    expect(address).toBeInTheDocument();
    close();
    openEmber();
    expect(card()).not.toBeInTheDocument();
  });

  it("still has Intel's app to offer where the browser says it's an Intel Mac only once they've got the other", async () => {
    let answer!: (said: { architecture: string }) => void;
    inAMacBrowser({ chip: () => new Promise((resolve) => (answer = resolve)) });
    const { user } = openEmber();
    await user.click(getTheApp());
    expect(followed).toEqual([APPLE]);
    await act(async () => answer({ architecture: "x86" }));
    expect(intelLink()).toHaveAttribute("href", INTEL);
  });

  it("gives Ember's custom domain as the address in a tab still at another", async () => {
    inAMacBrowser();
    const { user } = openEmber({ customDomain: "chat.example.com" });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await user.click(getTheApp());
    const address = screen.getByRole("button", { name: "Copy chat.example.com" });
    expect(address).toHaveTextContent("chat.example.com");
    await user.click(address);
    expect(writeText).toHaveBeenCalledExactlyOnceWith(`${location.protocol}//chat.example.com`);
  });

  it("can be dismissed with the address on it", async () => {
    inAMacBrowser();
    const { user } = openEmber();
    await user.click(getTheApp());
    await user.click(within(card()!).getByRole("button", { name: "Dismiss" }));
    expect(card()).not.toBeInTheDocument();
  });

  it("can be dismissed where the browser keeps nothing, until Ember opens again", async () => {
    const refused = () => {
      throw new DOMException("No", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refused);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refused);
    inAMacBrowser();
    const { user, close } = openEmber();
    await user.click(within(card()!).getByRole("button", { name: "Dismiss" }));
    expect(card()).not.toBeInTheDocument();
    close();
    openEmber();
    expect(card()).toBeInTheDocument();
  });
});
