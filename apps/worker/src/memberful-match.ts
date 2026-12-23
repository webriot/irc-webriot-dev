import { MEMBERFUL_MATCH_MINUTES } from "@ember/protocol";
import { cookieValues, hostCookie, hostCookieName } from "./auth";
import type { Env } from "./env";
import { seal, unseal } from "./sealed";
import type { MemberfulMatch } from "./workspace";

// The Memberful account someone signed in to, with a code Ember emailed or on Memberful's page, whose
// email address someone here has already. The address alone doesn't connect the two, so the sign-in page
// asks for that person's password, and this browser keeps the account meanwhile, in a cookie sealed under
// SESSION_SECRET, for the password to connect it (`Workspace.connectMemberfulMatch`). Otherwise the
// password would sign them in and leave the accounts apart, and the next code would ask for it again.

const MATCH_COOKIE = "memberful_match";

/** The `Set-Cookie` that keeps `match` for `MEMBERFUL_MATCH_MINUTES`. */
export const memberfulMatchCookie = async (request: Request, env: Env, match: MemberfulMatch) =>
  hostCookie(request, MATCH_COOKIE, await seal(env.SESSION_SECRET, "memberful-match", JSON.stringify(match)), MEMBERFUL_MATCH_MINUTES * 60);

/** The `Set-Cookie` that forgets it. */
export const expiredMemberfulMatchCookie = (request: Request) => hostCookie(request, MATCH_COOKIE, "", 0);

/**
 * The match the request's cookie keeps, if it's still good and its email address is `emailAddress`,
 * whatever its case, or else null. Memberful finds a member by their address whatever its case, so the
 * one the code was emailed to may not be written as someone here has it, which the match's is.
 */
export async function memberfulMatchFor(request: Request, env: Env, emailAddress: string): Promise<MemberfulMatch | null> {
  const [sealed] = cookieValues(request, hostCookieName(request, MATCH_COOKIE));
  const opened = sealed ? await unseal(env.SESSION_SECRET, "memberful-match", sealed) : null;
  if (opened === null) return null;
  const match = JSON.parse(opened) as MemberfulMatch;
  const matches = match.emailAddress.toLowerCase() === emailAddress.toLowerCase();
  return matches && match.readAt >= Date.now() - MEMBERFUL_MATCH_MINUTES * 60 * 1000 ? match : null;
}
