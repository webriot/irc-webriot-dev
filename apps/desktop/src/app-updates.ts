import { app, dialog, Notification, shell, type MenuItemConstructorOptions } from "electron";
import type { AppUpdater } from "electron-updater";
import fs from "node:fs";
import path from "node:path";
import { FEED, isLater, latestDiskImageOf, versionOf } from "./update-feed.ts";
import { isBeta, shownVersion } from "./version.ts";

/** How long after the app starts it first looks for a new version, so as not to slow its start. */
const FIRST_LOOK = 30_000;
/** How often it looks again while it runs. */
const LOOK_EVERY = 4 * 60 * 60_000;

/** The Mac feed carries the published desktop version. Only Macs can use the disk images there. */
const DOWNLOADS = "https://update.nyllon.com/ember/mac";
const TEST_BUILDS = "https://github.com/NYLLON-SOFTWARE/ember/actions/workflows/desktop.yml?query=branch%3Amain";

/** What the app uses of electron-updater's updater. */
export type Updater = Pick<AppUpdater, "autoDownload" | "autoInstallOnAppQuit" | "checkForUpdates" | "quitAndInstall" | "on">;

/** Where the app is in updating itself: looking for a new version, downloading one, or holding one to install. */
type UpdateState = "idle" | "looking" | "downloading" | "ready";

/** A packaged beta without its own installation feed can still tell people about new versions. */
export function updateMode(): "install" | "check" | null {
  if (!app.isPackaged) return null;
  if (fs.existsSync(path.join(process.resourcesPath, "app-update.yml"))) return "install";
  return isBeta(app.getVersion()) ? "check" : null;
}

/**
 * Checks on startup, every few hours and from the menu. A packaged updater can download and install
 * the new version at quit. With no updater, a test build can only notify and offer a link.
 */
export class AppUpdates {
  readonly #updater: Updater | null;
  readonly #listeners = new Set<() => void>();
  #state: UpdateState = "idle";
  /** Whether the person asked to look, so that what's found is told in a message box rather than a notification. */
  #asked = false;
  /** The last version a test build told the person about, so it doesn't notify every four hours. */
  #announced: string | null = null;
  /** Kept from the garbage collector, which would take its click with it. */
  #notification: Notification | null = null;

  constructor(updater: Updater | null) {
    this.#updater = updater;
    if (!updater) return;
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.on("checking-for-update", () => this.#set("looking"));
    updater.on("update-not-available", () => {
      this.#set("idle");
      if (this.#answered()) void tell("Ember is up to date", `You have Ember ${shownVersion(app.getVersion())}, the latest version.`);
    });
    updater.on("update-available", ({ version }) => {
      this.#set("downloading");
      if (this.#asked) void tell(`Ember ${shownVersion(version)} is downloading`, "Ember asks to restart once it's downloaded.");
    });
    updater.on("update-downloaded", ({ version }) => {
      this.#set("ready");
      if (this.#answered()) void this.#askToRestart(version);
      else this.#notifyReady(version);
    });
    updater.on("error", (error) => {
      const downloading = this.#state === "downloading";
      // Once a version's ready, it's only on a Mac that an error can come, from Squirrel, which takes the
      // version from electron-updater to install it: then there's none to install, so the app looks again.
      this.#set("idle");
      if (this.#answered()) void tell(downloading ? "Ember couldn't download the new version" : "Ember couldn't check for updates", `Try again later. ${firstLineOf(error)}`, "warning");
    });
  }

  /** Looks for a new version a little after now, then every few hours. */
  start(): void {
    setTimeout(() => {
      this.#look();
      setInterval(() => this.#look(), LOOK_EVERY);
    }, FIRST_LOOK);
  }

  /** The item in the app's menu: it looks for a new version by hand, or restarts the app to install the one downloaded. */
  menuItem(): MenuItemConstructorOptions {
    switch (this.#state) {
      case "idle":
        return { label: "Check for Updates…", click: () => this.lookByHand() };
      case "looking":
        return { label: "Checking for Updates…", enabled: false };
      case "downloading":
        return { label: "Downloading Update…", enabled: false };
      case "ready":
        return { label: "Restart to Update", click: () => this.restart() };
    }
  }

  /** Looks for a new version, as the person asked, to tell them what's found. */
  lookByHand(): void {
    if (this.#state !== "idle") return;
    this.#asked = true;
    this.#look();
  }

  /** Quits the app, installs the version downloaded, and opens the app again. */
  restart(): void {
    this.#updater?.quitAndInstall();
  }

  /** Calls `listener` whenever what the app's menu shows of updates changes. */
  onChange(listener: () => void): void {
    this.#listeners.add(listener);
  }

  #look(): void {
    if (this.#state !== "idle") return;
    if (!this.#updater) return void this.#checkPublishedVersion();
    // What goes wrong, looking or downloading, comes as an error event too.
    this.#updater.checkForUpdates().then(
      (result) => result?.downloadPromise?.catch(() => {}),
      () => {},
    );
  }

  /** Test builds check the version only. Never take a download address from the response. */
  async #checkPublishedVersion(): Promise<void> {
    this.#set("looking");
    const asked = this.#answered();
    try {
      const response = await fetch(`${DOWNLOADS}/${FEED}`, { signal: AbortSignal.timeout(15_000), redirect: "error", cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const version = versionOf(await response.text());
      if (!isLater(version, app.getVersion())) {
        if (asked) void tell("Ember is up to date", `You have Ember ${shownVersion(app.getVersion())}. No newer version has been published.`);
        return;
      }
      if (!asked && version === this.#announced) return;
      this.#notification?.close();
      this.#notification = null;
      this.#announced = version;
      if (asked) return void offerDownload(version);
      if (!Notification.isSupported()) return;
      this.#notification = new Notification({ title: `Ember ${shownVersion(version)} is available`, body: "Click to see how to update this test build." });
      this.#notification.on("click", () => void offerDownload(version));
      this.#notification.show();
    } catch {
      if (asked) void tell("Ember couldn't check for updates", "Please try again later.", "warning");
    } finally {
      this.#set("idle");
    }
  }

  /** Whether the person asked to look, as they did until they're told what was found. */
  #answered(): boolean {
    const asked = this.#asked;
    this.#asked = false;
    return asked;
  }

  async #askToRestart(version: string): Promise<void> {
    const { response } = await dialog.showMessageBox({
      type: "info",
      message: `Ember ${shownVersion(version)} is ready to install`,
      detail: "Restart Ember to install it now, or it installs as Ember next quits.",
      buttons: ["Restart Now", "Later"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) this.restart();
  }

  #notifyReady(version: string): void {
    if (!Notification.isSupported()) return;
    this.#notification = new Notification({ title: `Ember ${shownVersion(version)} is ready to install`, body: "Click to restart Ember and install it, or it installs as Ember next quits." });
    this.#notification.on("click", () => this.restart());
    this.#notification.show();
  }

  #set(state: UpdateState): void {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}

async function offerDownload(version: string): Promise<void> {
  const mac = process.platform === "darwin";
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: `Ember ${shownVersion(version)} is available`,
    detail: mac ? "Install the signed Mac app to get automatic updates." : "Windows and Linux test builds are available for seven days on GitHub Actions.",
    buttons: [mac ? "Download for Mac" : "View Test Builds", "Later"],
    cancelId: 1,
  });
  if (response !== 0) return;
  const arch = mac && app.runningUnderARM64Translation ? "arm64" : process.arch;
  const url = mac ? `${DOWNLOADS}/${latestDiskImageOf(arch)}` : TEST_BUILDS;
  await shell.openExternal(url).catch(() => tell("Ember couldn't open your browser", "Please try again later.", "warning"));
}

async function tell(message: string, detail: string, type: "info" | "warning" = "info"): Promise<void> {
  await dialog.showMessageBox({ type, message, detail, buttons: ["OK"] });
}

/** The first line of an error's message, as electron-updater's can go on to list a response's headers. */
function firstLineOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n", 1)[0]!.slice(0, 200);
}
