import type { ClearDataOptions, Cookie } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const clearData = vi.fn(async (_options?: ClearDataOptions) => {});
  const get = vi.fn(async (): Promise<Cookie[]> => []);
  const remove = vi.fn(async (_url: string, _name: string) => {});
  const flushStore = vi.fn(async () => {});
  const fromPartition = vi.fn(() => ({
    clearData,
    cookies: { get, remove, flushStore },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    on: vi.fn(),
    protocol: { handle: vi.fn() },
  }));
  return { clearData, get, remove, flushStore, fromPartition };
});

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp", dock: undefined },
  dialog: { showMessageBox: vi.fn() },
  session: { fromPartition: fake.fromPartition },
  shell: { openExternal: vi.fn() },
  systemPreferences: { askForMediaAccess: vi.fn() },
}));

const { forgetSignInSessions, otherSiteCookieUrl, stillForgetting } = await import("./site-session.ts");

const cookie = (overrides: Partial<Cookie>): Cookie => ({
  name: "session",
  value: "1",
  domain: "chat.example.com",
  path: "/",
  secure: true,
  sameSite: "lax",
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.clearData.mockResolvedValue(undefined);
  fake.get.mockResolvedValue([]);
});

describe("otherSiteCookieUrl", () => {
  it("keeps host-only and domain cookies for the site's own host", () => {
    expect(otherSiteCookieUrl(cookie({ domain: "chat.example.com" }), "chat.example.com")).toBeNull();
    expect(otherSiteCookieUrl(cookie({ domain: ".chat.example.com" }), "chat.example.com")).toBeNull();
    expect(otherSiteCookieUrl(cookie({ domain: "CHAT.Example.Com" }), "chat.example.com")).toBeNull();
    expect(otherSiteCookieUrl(cookie({ domain: "127.0.0.1", secure: false }), "127.0.0.1")).toBeNull();
    expect(otherSiteCookieUrl(cookie({ domain: "::1", secure: false }), "[::1]")).toBeNull();
  });

  it("builds removal URLs for third-party, sibling subdomain and parent domain cookies", () => {
    expect(otherSiteCookieUrl(cookie({ domain: "fernwood.memberful.com", path: "/oauth" }), "chat.example.com")).toBe("https://fernwood.memberful.com/oauth");
    expect(otherSiteCookieUrl(cookie({ domain: ".memberful.com" }), "chat.example.com")).toBe("https://memberful.com/");
    expect(otherSiteCookieUrl(cookie({ domain: "members.example.com" }), "chat.example.com")).toBe("https://members.example.com/");
    expect(otherSiteCookieUrl(cookie({ domain: ".members.example.com" }), "chat.example.com")).toBe("https://members.example.com/");
    expect(otherSiteCookieUrl(cookie({ domain: ".example.com" }), "chat.example.com")).toBe("https://example.com/");
    expect(otherSiteCookieUrl(cookie({ domain: "localhost", secure: false }), "127.0.0.1")).toBe("http://localhost/");
    expect(otherSiteCookieUrl(cookie({ domain: "::1", secure: false }), "127.0.0.1")).toBe("http://[::1]/");
  });

  it("skips cookies without a usable domain", () => {
    expect(otherSiteCookieUrl(cookie({ domain: undefined }), "chat.example.com")).toBeNull();
    expect(otherSiteCookieUrl(cookie({ domain: "." }), "chat.example.com")).toBeNull();
  });
});

describe("forgetSignInSessions", () => {
  it("clears non-site data via clearData and removes any remaining foreign cookies while keeping the site's own", async () => {
    fake.get.mockResolvedValue([
      cookie({ name: "__Host-session_token", domain: "chat.example.com" }),
      cookie({ name: "sibling_cookie", domain: "members.example.com", path: "/" }),
      cookie({ name: "sibling_dot", domain: ".members.example.com", path: "/oauth" }),
      cookie({ name: "parent_dot", domain: ".example.com", path: "/" }),
    ]);

    expect(await forgetSignInSessions("site-1", "https://chat.example.com")).toBe(true);

    expect(fake.fromPartition).toHaveBeenCalledWith("persist:site-site-1");
    expect(fake.clearData).toHaveBeenCalledWith({
      excludeOrigins: ["https://chat.example.com"],
      dataTypes: ["cookies", "localStorage", "indexedDB"],
      originMatchingMode: "origin-in-all-contexts",
    });
    expect(fake.remove).toHaveBeenCalledTimes(3);
    expect(fake.remove).toHaveBeenCalledWith("https://members.example.com/", "sibling_cookie");
    expect(fake.remove).toHaveBeenCalledWith("https://members.example.com/oauth", "sibling_dot");
    expect(fake.remove).toHaveBeenCalledWith("https://example.com/", "parent_dot");
    expect(fake.flushStore).toHaveBeenCalledTimes(1);
    expect(stillForgetting()).toBeNull();
  });

  it.each(["clearData", "get", "remove", "flushStore"] as const)("reports a failed %s without leaking cookie details or skipping independent cleanup", async (operation) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fake.get.mockResolvedValue([cookie({}), cookie({ domain: "members.example.com" }), cookie({ domain: ".example.com" })]);
      fake[operation].mockRejectedValueOnce(new Error("private cookie details"));
      expect(await forgetSignInSessions("site-1", "https://chat.example.com")).toBe(false);
      expect(warning).toHaveBeenCalledExactlyOnceWith(`Could not clear the previous sign-in during ${operation === "clearData" ? operation : "cookies." + operation}`);
      expect(fake.get).toHaveBeenCalledTimes(1);
      expect(fake.remove).toHaveBeenCalledTimes(operation === "get" ? 0 : 2);
      expect(fake.flushStore).toHaveBeenCalledTimes(operation === "get" ? 0 : 1);
      expect(stillForgetting()).toBeNull();
    } finally {
      warning.mockRestore();
    }
  });

  it("skips flushStore when no foreign cookies remain after clearData", async () => {
    fake.get.mockResolvedValue([cookie({ name: "__Host-session_token", domain: "chat.example.com" })]);

    await forgetSignInSessions("site-1", "https://chat.example.com");

    expect(fake.remove).not.toHaveBeenCalled();
    expect(fake.flushStore).not.toHaveBeenCalled();
  });

  it("does nothing for empty or non-HTTP origins", async () => {
    await forgetSignInSessions("site-1", "");
    await forgetSignInSessions("site-1", "about:blank");
    await forgetSignInSessions("site-1", "not a url");

    expect(fake.clearData).not.toHaveBeenCalled();
    expect(fake.get).not.toHaveBeenCalled();
  });

  it("tracks in-flight clears in stillForgetting until they finish", async () => {
    let finish = () => {};
    fake.clearData.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));

    const pending = forgetSignInSessions("site-1", "https://chat.example.com");
    const tracked = stillForgetting();
    expect(tracked).not.toBeNull();

    finish();
    await pending;
    await tracked;
    expect(stillForgetting()).toBeNull();
  });
});
