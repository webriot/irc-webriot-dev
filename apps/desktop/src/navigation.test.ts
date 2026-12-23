import { describe, expect, it } from "vitest";
import { destinationOf, isSignInPage, isSignInStart, mayBeMoving, mayBeSigningIn, onwardPassageOf, passageOf } from "./navigation.ts";

const SITE = "https://chat.example.com";
const MEMBERFUL = "https://fernwood.memberful.com";
const PROVIDER = "https://sso.example.org";

describe("destinationOf", () => {
  it("keeps the site's own pages, and what they make, in its window", () => {
    for (const url of [`${SITE}/`, `${SITE}/rooms/1?tab=pins#top`, `blob:${SITE}/0d6f`]) {
      expect(destinationOf(url, SITE)).toBe("window");
    }
  });

  it("opens web pages elsewhere, and email addresses, outside the app", () => {
    for (const url of ["https://example.com/", "http://chat.example.com/", "https://chat.example.com:8443/", "mailto:ada@example.com"]) {
      expect(destinationOf(url, SITE)).toBe("outside");
    }
  });

  it("goes nowhere for anything else", () => {
    for (const url of ["file:///etc/hosts", "javascript:alert(1)", "data:text/html,<p>Hi", "about:blank", "slack://open", "not a url"]) {
      expect(destinationOf(url, SITE)).toBe("nowhere");
    }
  });

  it("keeps the site it's passing through as someone signs in there in the window, but no other", () => {
    expect(destinationOf(`${MEMBERFUL}/oauth?state=1`, SITE, MEMBERFUL)).toBe("window");
    expect(destinationOf("https://example.com/", SITE, MEMBERFUL)).toBe("outside");
  });
});

describe("isSignInPage", () => {
  it("recognizes the site's sign-in page, with any query or fragment", () => {
    for (const url of [`${SITE}/session/new`, `${SITE}/session/new?memberful=taken`, `${SITE}/session/new?email_address=ada%40example.com#form`]) {
      expect(isSignInPage(url, SITE)).toBe(true);
    }
  });

  it("rejects other pages, other origins and non-URLs", () => {
    for (const url of [`${SITE}/`, `${SITE}/rooms/1`, `${SITE}/session/new/`, `${SITE}/passwords/new`, `${MEMBERFUL}/session/new`, "not a url"]) {
      expect(isSignInPage(url, SITE)).toBe(false);
    }
    expect(isSignInPage(`${SITE}/session/new`, "")).toBe(false);
  });
});

describe("isSignInStart", () => {
  it("recognizes the site's Memberful and SSO sign-in start paths, with any query", () => {
    for (const url of [`${SITE}/auth/memberful`, `${SITE}/auth/memberful?return_to=%2Frooms%2F1`, `${SITE}/auth/sso`, `${SITE}/auth/sso?return_to=%2F`]) {
      expect(isSignInStart(url, SITE)).toBe(true);
    }
  });

  it("rejects callbacks, other pages, other origins and non-URLs", () => {
    for (const url of [
      `${SITE}/auth/memberful/callback?code=1&state=2`,
      `${SITE}/auth/sso/callback?code=1&state=2`,
      `${SITE}/session/new`,
      `${MEMBERFUL}/auth/memberful`,
      "not a url",
    ]) {
      expect(isSignInStart(url, SITE)).toBe(false);
    }
    expect(isSignInStart(`${SITE}/auth/memberful`, "")).toBe(false);
  });
});

describe("passageOf", () => {
  it("passes through the Memberful site or single sign-on provider the site's Sign in with Memberful or SSO redirects to", () => {
    expect(passageOf(`${SITE}/auth/memberful?return_to=%2Frooms%2F1`, `${MEMBERFUL}/oauth?client_id=1&state=2`, SITE)).toBe(MEMBERFUL);
    expect(passageOf(`${SITE}/auth/memberful`, "https://members.example.org/oauth", SITE)).toBe("https://members.example.org");
    expect(passageOf(`${SITE}/auth/sso?return_to=%2Frooms%2F1`, `${PROVIDER}/oauth2/authorize?client_id=1&state=2`, SITE)).toBe(PROVIDER);
  });

  it("passes through nothing on any other redirect, or to an insecure site", () => {
    expect(passageOf(`${SITE}/rooms/1`, `${MEMBERFUL}/oauth`, SITE)).toBeNull();
    expect(passageOf(`https://example.com/auth/memberful`, `${MEMBERFUL}/oauth`, SITE)).toBeNull();
    expect(passageOf(`${SITE}/auth/memberful`, "http://fernwood.memberful.com/oauth", SITE)).toBeNull();
    expect(passageOf(`${SITE}/auth/memberful`, `${SITE}/session/new`, SITE)).toBeNull();
    expect(passageOf(`${SITE}/auth/sso/callback?code=1&state=2`, `${PROVIDER}/oauth2/authorize`, SITE)).toBeNull();
  });
});

describe("onwardPassageOf", () => {
  const SIGN_IN = "/oauth?response_type=code&client_id=1&state=2";

  it("passes through the custom domain the Memberful site sends its sign-in on to, the same page there", () => {
    expect(onwardPassageOf(`${MEMBERFUL}${SIGN_IN}`, `https://members.example.org${SIGN_IN}`, MEMBERFUL)).toBe("https://members.example.org");
  });

  it("passes through nothing new for another page, another sign-in, an insecure address, or from elsewhere", () => {
    expect(onwardPassageOf(`${MEMBERFUL}${SIGN_IN}`, "https://members.example.org/account", MEMBERFUL)).toBeNull();
    expect(onwardPassageOf(`${MEMBERFUL}${SIGN_IN}`, "https://members.example.org/oauth?response_type=code&client_id=1&state=3", MEMBERFUL)).toBeNull();
    expect(onwardPassageOf(`${MEMBERFUL}${SIGN_IN}`, `http://members.example.org${SIGN_IN}`, MEMBERFUL)).toBeNull();
    expect(onwardPassageOf(`https://example.com${SIGN_IN}`, `https://members.example.org${SIGN_IN}`, MEMBERFUL)).toBeNull();
    expect(onwardPassageOf(`${MEMBERFUL}${SIGN_IN}`, `https://members.example.org${SIGN_IN}`, null)).toBeNull();
  });
});

describe("mayBeMoving", () => {
  it("takes the same page at another secure address for a move to a custom domain", () => {
    expect(mayBeMoving("https://ember.example.workers.dev/rooms/1", "https://chat.example.com/rooms/1?replacing_push=abc")).toBe(true);
  });

  it("takes another page, the same address or an insecure one for no move", () => {
    expect(mayBeMoving(`${SITE}/rooms/1`, "https://example.com/blog")).toBe(false);
    expect(mayBeMoving(`${SITE}/rooms/1`, `${SITE}/rooms/1`)).toBe(false);
    expect(mayBeMoving(`${SITE}/rooms/1`, "http://example.com/rooms/1")).toBe(false);
  });
});

describe("mayBeSigningIn", () => {
  it("takes a sign-in for Ember at Memberful or a single sign-on provider, naming the app, with its state, at a secure address", () => {
    expect(mayBeSigningIn(`${MEMBERFUL}/oauth?response_type=code&client_id=1&state=2`)).toBe(true);
    expect(mayBeSigningIn(`${PROVIDER}/oauth2/authorize?response_type=code&client_id=ember&redirect_uri=${encodeURIComponent(`${SITE}/auth/sso/callback`)}&state=2`)).toBe(true);
    expect(mayBeSigningIn("http://127.0.0.1:8790/oauth?client_id=1&state=2")).toBe(true);
  });

  it("takes another page, one without the app or a state, or an insecure one for something else", () => {
    expect(mayBeSigningIn(`${MEMBERFUL}/account`)).toBe(false);
    expect(mayBeSigningIn(`${MEMBERFUL}/oauth?client_id=1`)).toBe(false);
    expect(mayBeSigningIn(`${MEMBERFUL}/oauth?state=2`)).toBe(false);
    expect(mayBeSigningIn("http://fernwood.memberful.com/oauth?client_id=1&state=2")).toBe(false);
    expect(mayBeSigningIn("mailto:ada@example.com")).toBe(false);
  });
});
