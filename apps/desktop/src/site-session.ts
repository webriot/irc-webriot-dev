import { app, dialog, session, shell, systemPreferences, type Cookie, type DownloadItem, type Event, type Session } from "electron";
import path from "node:path";
import { servePages } from "./app-pages.ts";
import { mayUse } from "./permissions.ts";

// Each site's window keeps its sign-in, storage and permissions in a session of its own, on disk, apart
// from every other site's, as a browser profile would.

const sessions = new Map<string, Session>();

const partitionOf = (id: string) => `persist:site-${id}`;

/** The session of the site with `id`, whose address `addressOf` gives as it is now. */
export function sessionOf(id: string, addressOf: () => string): Session {
  let siteSession = sessions.get(id);
  if (siteSession === undefined) {
    siteSession = session.fromPartition(partitionOf(id));
    grantOnly(siteSession, addressOf);
    siteSession.on("will-download", askWhereToSave);
    servePages(siteSession, ["unreachable", "page", "ember-icon"]);
    sessions.set(id, siteSession);
  }
  return siteSession;
}

/** The forgetting of sites' sessions under way, which the app finishes before it quits. */
const forgetting = new Set<Promise<unknown>>();

/** Keeps `work` in `forgetting` until it settles so the app finishes it before quitting (`stillForgetting`). */
async function trackForgetting<T>(work: Promise<T>): Promise<T> {
  forgetting.add(work);
  try {
    return await work;
  } finally {
    forgetting.delete(work);
  }
}

/** Forgets the site with `id`'s sign-in, storage and cache, which the app finishes before it quits (`stillForgetting`). */
export function forgetSession(id: string): Promise<void> {
  sessions.delete(id);
  return trackForgetting(session.fromPartition(partitionOf(id)).clearData());
}

/**
 * Forgets sign-in cookies and storage kept for any other site in the session of the site with `id`,
 * keeping the site at `siteOrigin`'s own sign-in and storage intact, so signing in at Memberful or a
 * single sign-on provider starts afresh rather than reusing an earlier sign-in there.
 */
export function forgetSignInSessions(id: string, siteOrigin: string): Promise<boolean> {
  const site = URL.parse(siteOrigin);
  if (site === null || (site.protocol !== "http:" && site.protocol !== "https:")) return Promise.resolve(false);
  const siteSession = sessions.get(id) ?? session.fromPartition(partitionOf(id));
  return trackForgetting(clearOtherSites(siteSession, site));
}

/** Settles once the sessions being forgotten are, or null while none is. */
export const stillForgetting = (): Promise<unknown> | null => (forgetting.size === 0 ? null : Promise.allSettled(forgetting));

/** A host name normalized for comparison: lowercase, without a leading dot or IPv6 brackets. */
const normalizedHost = (host: string) => host.replace(/^\./, "").replace(/^\[|\]$/g, "").toLowerCase();

/**
 * The URL to pass to Electron's `cookies.remove` for `cookie` if it belongs to another host than
 * `siteHost`, or null when it belongs to `siteHost` itself (or has no domain).
 */
export function otherSiteCookieUrl(cookie: Pick<Cookie, "domain" | "path" | "secure">, siteHost: string): string | null {
  if (!cookie.domain) return null;
  if (normalizedHost(cookie.domain) === normalizedHost(siteHost)) return null;
  const rawHost = cookie.domain.replace(/^\./, "");
  if (!rawHost) return null;
  const host = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  const cookiePath = cookie.path?.startsWith("/") ? cookie.path : "/";
  return `${cookie.secure ? "https" : "http"}://${host}${cookiePath}`;
}

/**
 * Clears cookies, localStorage and IndexedDB for every site other than `site` in `siteSession`.
 * Chromium's `clearData` matches cookies by registrable domain, so a sign-in provider on a sibling
 * subdomain (such as `members.example.com` beside `chat.example.com`) keeps its cookies unless
 * cookies for any host other than `site.hostname` are removed explicitly as well.
 */
async function clearOtherSites(siteSession: Session, site: URL): Promise<boolean> {
  // Keep trying independent steps. Electron errors may include cookie names or URLs, so log just the operation.
  let cleared = true;
  function failed(operation: string) {
    console.warn(`Could not clear the previous sign-in during ${operation}`);
    cleared = false;
  }
  try {
    await siteSession.clearData({
      excludeOrigins: [site.origin],
      dataTypes: ["cookies", "localStorage", "indexedDB"],
      originMatchingMode: "origin-in-all-contexts",
    });
  } catch {
    failed("clearData");
  }
  let cookies: Cookie[];
  try {
    cookies = await siteSession.cookies.get({});
  } catch {
    failed("cookies.get");
    return false;
  }
  const removals = cookies
    .map((cookie) => {
      const url = otherSiteCookieUrl(cookie, site.hostname);
      return url === null ? null : { url, name: cookie.name };
    })
    .filter((removal) => removal !== null);
  if (removals.length > 0) {
    const results = await Promise.allSettled(removals.map(({ url, name }) => siteSession.cookies.remove(url, name)));
    if (results.some(({ status }) => status === "rejected")) failed("cookies.remove");
    try {
      await siteSession.cookies.flushStore();
    } catch {
      failed("cookies.flushStore");
    }
  }
  return cleared;
}

/**
 * Lets the site's own pages use what `mayUse` allows, and nothing else, asking macOS first for the camera
 * and microphone, which it asks the person about once for the app.
 */
function grantOnly(siteSession: Session, addressOf: () => string): void {
  siteSession.setPermissionRequestHandler((_contents, permission, grant, details) => {
    if (!mayUse(permission, details.requestingUrl, addressOf())) return grant(false);
    if (permission === "media" && process.platform === "darwin" && "mediaTypes" in details) return void macOSAllows(details.mediaTypes ?? []).then(grant);
    grant(true);
  });
  siteSession.setPermissionCheckHandler((_contents, permission, origin) => mayUse(permission, origin, addressOf()));
  siteSession.setDevicePermissionHandler(() => false);
}

/** The devices macOS has said the app can't use, which it has told the person of once. */
const refusedDevices = new Set<string>();

/** Whether macOS lets the app use the camera or microphone that `kinds` name, asking the person the first time. */
async function macOSAllows(kinds: readonly ("video" | "audio")[]): Promise<boolean> {
  for (const device of kinds.map((kind) => (kind === "video" ? "camera" : "microphone"))) {
    if (await systemPreferences.askForMediaAccess(device)) continue;
    if (!refusedDevices.has(device)) void showWhereToAllow(device);
    refusedDevices.add(device);
    return false;
  }
  return true;
}

/** Tells the person the app can't use `device`, and where in System Settings to let it. */
async function showWhereToAllow(device: "camera" | "microphone"): Promise<void> {
  const pane = device === "camera" ? "Camera" : "Microphone";
  const { response } = await dialog.showMessageBox({
    type: "info",
    message: `Ember can't use your ${device}`,
    detail: `To use it in hangs, turn on Ember in System Settings, under Privacy & Security, then ${pane}.`,
    buttons: ["Open System Settings", "Not Now"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${pane}`);
}

/** Asks where to save each download, in the Downloads folder to start with, and shows it in a Mac's Dock once it's saved. */
function askWhereToSave(_event: Event, item: DownloadItem): void {
  item.setSaveDialogOptions({ defaultPath: path.join(app.getPath("downloads"), item.getFilename()) });
  item.once("done", (_done, state) => {
    if (state === "completed" && process.platform === "darwin") app.dock?.downloadFinished(item.getSavePath());
  });
}
