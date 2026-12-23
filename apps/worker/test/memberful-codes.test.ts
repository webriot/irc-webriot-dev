import {
  CANT_EMAIL_CODES,
  CURRENT_PASSWORD_WRONG,
  EMAIL_ADDRESS_NEEDED,
  EMAILS_PER_ADDRESS,
  MEMBERFUL_CODE_NO_MEMBER,
  MEMBERFUL_CODE_UNCHECKED,
  MEMBERFUL_CODES_OFF,
  MEMBERFUL_CONNECTION_CODES_OFF,
  MEMBERFUL_CONNECTION_CODES_PATH,
  MEMBERFUL_CONNECTION_NO_MEMBER,
  MEMBERFUL_PASSWORD_NEEDED,
  MEMBERFUL_SIGN_IN_PROBLEMS,
  PASSWORD_RESET_CODE_MINUTES,
  PASSWORD_RESET_CODE_NEEDED,
  PASSWORD_RESET_CODE_TRIES,
  PASSWORD_RESET_CODE_WRONG,
  PASSWORD_RESETS_LIMITED,
  PASSWORD_RESETS_PER_NETWORK,
  SIGN_IN_LIMITED,
  TURNSTILE_FAILED,
  type AccountSettings,
  type Bootstrap,
  type Me,
  type MemberfulCodeSignedIn,
  type NewWorkspace,
  type ProfileAnswer,
} from "@ember/protocol";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Env } from "../src/env";
import type { Workspace } from "../src/workspace";
import { api, apiWith, cookieOf, countAddressesToEmail, freshDeploy, pbkdf2Digest, shown, signIn, withWorkspaceEnv, workspaceSql, workspaceStub, type Session } from "./support";

const ada = { name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" };

/** The Memberful site whose members sign in, and its custom app's keys, with the API key that finds a member by email address. */
const SITE = "https://example.memberful.com";
const API_KEY = "ember-api-key";
const SIGN_IN_KEYS = { MEMBERFUL_URL: `${SITE}/`, MEMBERFUL_CLIENT_ID: "ember-client-id", MEMBERFUL_CLIENT_SECRET: "ember-client-secret" };
const KEYS = { ...SIGN_IN_KEYS, MEMBERFUL_API_KEY: API_KEY };
/** Turnstile's test keys, which this suite's fake siteverify takes. */
const TURNSTILE_KEYS = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" };
const TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const FROM = "Ember <ember@example.com>";
/** Sign-in's limit: the passwords, and codes, an IP address may try in 3 minutes. */
const SIGN_IN_ATTEMPTS = 10;

/** A member of the Memberful site as its admin API describes them. */
interface MemberfulMember {
  id: string;
  email: string | null;
  fullName: string | null;
  unrestrictedAccess: boolean;
  subscriptions: Array<{ active: boolean }>;
}

/** Katherine, a member of the Memberful site with an active subscription, and no account here yet. */
const katherine: MemberfulMember = { id: "4242", email: "katherine@example.com", fullName: "Katherine Johnson", unrestrictedAccess: false, subscriptions: [{ active: true }] };
/** Dorothy, another member of the Memberful site with an active subscription. */
const dorothy: MemberfulMember = { ...katherine, id: "4243", email: "dorothy@example.com", fullName: "Dorothy Vaughan" };

/** A type as introspection describes one: named, or required. */
const named = (kind: string, name: string) => ({ kind, name, ofType: null });
const required = (type: ReturnType<typeof named>) => ({ kind: "NON_NULL", name: null, ofType: type });

/** The queries the admin API's schema has, as introspection describes them, which don't say which finds a member by email address. */
const SCHEMA = {
  __schema: {
    queryType: {
      fields: [
        { name: "member", type: named("OBJECT", "Member"), args: [{ name: "id", defaultValue: null, type: required(named("SCALAR", "ID")) }] },
        { name: "memberByEmail", type: named("OBJECT", "Member"), args: [{ name: "email", defaultValue: null, type: required(named("SCALAR", "String")) }] },
        { name: "members", type: required(named("OBJECT", "MemberConnection")), args: [{ name: "first", defaultValue: null, type: named("SCALAR", "Int") }] },
      ],
    },
  },
};

/** A request the fake Memberful site's admin API was sent. */
interface SentToMemberful {
  query: string;
  variables?: { email?: unknown };
  authorization: string | null;
}

/**
 * Stands in for the Memberful site's admin API, and Turnstile's siteverify: to the app's API key, it
 * describes its schema as `site.schema` says, and finds `site.members` by email address, whatever its
 * case, with the query that schema has, answering 502 while `site.down`. Siteverify passes every check.
 * What either is sent goes in `site.requests` and `site.checks`.
 */
function fakeMemberful(members: MemberfulMember[] = [katherine]) {
  const site = { members, schema: SCHEMA as unknown, down: false, requests: [] as SentToMemberful[], checks: [] as unknown[] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      site.checks.push(await request.json());
      return Response.json({ success: true });
    }
    if (request.method !== "POST" || request.url !== `${SITE}/api/graphql`) return new Response("Not found", { status: 404 });
    const body = (await request.json()) as Omit<SentToMemberful, "authorization">;
    site.requests.push({ ...body, authorization: request.headers.get("Authorization") });
    // As Memberful answers a wrong key: 200, with errors and no data.
    if (request.headers.get("Authorization") !== `Bearer ${API_KEY}`) return Response.json({ errors: [{ message: "Invalid authentication token." }] });
    if (site.down) return new Response("Bad gateway", { status: 502 });
    if (body.query.includes("__schema")) return Response.json({ data: site.schema });
    if (!body.query.includes("member: memberByEmail(email: $email)")) return Response.json({ errors: [{ message: "Unknown query" }] });
    const email = String(body.variables?.email).toLowerCase();
    return Response.json({ data: { member: site.members.find((member) => member.email?.toLowerCase() === email) ?? null } });
  });
  return site;
}

/** Whom each request to the fake site's admin API asked after: the schema, or an email address. */
const askedAfter = (requests: SentToMemberful[]) => requests.map(({ query, variables }) => (query.includes("__schema") ? "schema" : variables?.email));

const as = (session?: Session | null): Record<string, string> => (session ? { Cookie: session.cookie } : {});

/** Changes the workspace as `administrator`, as its settings save it, on a deployment with the Memberful keys. */
async function change(administrator: Session, body: unknown): Promise<void> {
  const response = await apiWith(KEYS, "/api/account", { method: "PATCH", headers: as(administrator), body: JSON.stringify(body) });
  expect(response.status, await response.clone().text()).toBe(200);
}

/** Sets Ember up with Ada as its administrator, signed in, sending email from `FROM`, with Memberful on, and members only unless `membersOnly` is false. */
async function setUp({ memberful = true, membersOnly = true } = {}): Promise<Session> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify(ada) });
  expect(response.status).toBe(201);
  const administrator = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  const settings: AccountSettings = { memberfulJoin: memberful, memberfulSignIn: memberful && membersOnly };
  await change(administrator, { emailFrom: FROM, settings });
  return administrator;
}

let addresses = 0;
/** An IP address of its own for each request, so that no limit is reached unless a test means it to be. */
const nextAddress = () => `198.51.100.${++addresses % 250}`;

/** Asks for a code to sign in with `emailAddress`, as the sign-in card's first form does, to a Worker with `keys`. */
const ask = (emailAddress: unknown, { ip = nextAddress(), keys = KEYS, turnstileToken }: { ip?: string; keys?: Partial<Env>; turnstileToken?: string } = {}) =>
  apiWith(keys, "/api/memberful_codes", {
    method: "POST",
    headers: { "CF-Connecting-IP": ip },
    body: JSON.stringify({ emailAddress, ...(turnstileToken !== undefined && { turnstileToken }) }),
  });

/** Signs in with `code` for `emailAddress`, as the sign-in card's second form does, to a Worker with `keys`. */
const signInWith = (emailAddress: unknown, code: unknown, { ip = nextAddress(), keys = KEYS }: { ip?: string; keys?: Partial<Env> } = {}) =>
  apiWith(keys, "/api/memberful_codes", { method: "PUT", headers: { "CF-Connecting-IP": ip, "User-Agent": "Katherine's phone" }, body: JSON.stringify({ emailAddress, code }) });

/** The answer to a code that doesn't work. */
async function expectWrong(response: Response): Promise<void> {
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: PASSWORD_RESET_CODE_WRONG, field: "code" });
}

/** Stands in for Cloudflare Email Service's binding, keeping what it's asked to send, and throwing what `refusal` gives, if anything. */
function fakeBinding(refusal: () => unknown = () => undefined) {
  const sent: EmailMessageBuilder[] = [];
  const binding = {
    send: async (message: EmailMessageBuilder) => {
      sent.push(message);
      const refused = refusal();
      if (refused !== undefined) throw refused;
      return { messageId: `<${crypto.randomUUID()}@example.com>` };
    },
  } as unknown as SendEmail;
  return { binding, sent };
}

/** Waits for the emails the Workspace is sending, which it sends once it has answered. */
const emailed = () =>
  runInDurableObject(workspaceStub(), async (instance: Workspace) => {
    const { emailsOnTheirWay } = instance as unknown as { emailsOnTheirWay: Map<string, { last: Promise<unknown> }> };
    await Promise.all(Array.from(emailsOnTheirWay.values(), ({ last }) => last));
  });

/** Runs `run` with the Workspace sending email through a fake binding, answering what it was asked to send once it has sent it. */
async function emailing(run: () => Promise<void>, refusal?: () => unknown): Promise<EmailMessageBuilder[]> {
  const { binding, sent } = fakeBinding(refusal);
  await withWorkspaceEnv({ EMAIL: binding }, async () => {
    await run();
    await emailed();
  });
  return sent;
}

/** Asks for a code for `emailAddress`, which has to be answered as asked, answering the emails Ember sent. */
async function asked(emailAddress: string, options: Parameters<typeof ask>[1] = {}): Promise<EmailMessageBuilder[]> {
  return emailing(async () => {
    const response = await ask(emailAddress, options);
    expect(response.status, await response.clone().text()).toBe(202);
    expect(await response.json()).toEqual({});
  });
}

/** The code in an email, formatted in two groups of four digits. */
const codeIn = (email: EmailMessageBuilder) => /^\s*(\d{4}) (\d{4})\s*$/m.exec(email.text ?? "")!.slice(1).join("");

/** Asks for a code for `emailAddress`, which a member has, answering the code Ember emailed. */
async function codeFor(emailAddress: string): Promise<string> {
  const [email, ...more] = await asked(emailAddress);
  expect(more).toEqual([]);
  return codeIn(email!);
}

/** A code that isn't `code`. */
const otherThan = (code: string) => (code === "00000000" ? "11111111" : "00000000");

const count = async (table: string) => ((await workspaceSql(`SELECT count(*) AS n FROM ${table}`)) as Array<{ n: number }>)[0]!.n;

/** Who an answer's session signs in, as the app sees them. */
async function signedInAs(response: Response): Promise<Me> {
  const answer = await api("/api/me", { headers: { Cookie: cookieOf(response) } });
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { user: Me }).user;
}

const bootstrap = async (keys: Partial<Env> = KEYS) => (await (await apiWith(keys, "/api/bootstrap")).json()) as Bootstrap;

/** Katherine's password, once she has an account here. */
const PASSWORD = "hidden figures";

/** The session an answer to joining starts. */
const sessionOf = async (joined: Response): Promise<Session> => ({ user: shown(((await joined.json()) as { user: Me }).user), cookie: cookieOf(joined) });

/** Joins as Katherine with the join link, with a password, as people do before Memberful is members only, which proves nothing of her address. */
async function joinWithLink(): Promise<Session> {
  const [{ join_code }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const joined = await api(`/api/join/${join_code}`, { method: "POST", body: JSON.stringify({ name: katherine.fullName, emailAddress: katherine.email, password: PASSWORD }) });
  expect(joined.status, await joined.clone().text()).toBe(201);
  return sessionOf(joined);
}

/** Invites Katherine by email as `administrator`, and joins with the link Ember emails her, which proves her address is hers. */
async function joinWithInvitation(administrator: Session): Promise<Session> {
  const [invitation, ...more] = await emailing(async () => {
    const invited = await api("/api/invitations", { method: "POST", headers: as(administrator), body: JSON.stringify({ emailAddresses: [katherine.email] }) });
    expect(invited.status, await invited.clone().text()).toBe(200);
  });
  expect(more).toEqual([]);
  const token = /#token=(\S+)/.exec(invitation!.text ?? "")![1]!;
  const joined = await api("/api/join/invitation", { method: "POST", body: JSON.stringify({ name: katherine.fullName, password: PASSWORD, token }) });
  expect(joined.status, await joined.clone().text()).toBe(201);
  return sessionOf(joined);
}

/** Whether Katherine's password signs her in. */
const passwordSignsIn = async () =>
  (await api("/api/session", { method: "POST", headers: { "CF-Connecting-IP": nextAddress() }, body: JSON.stringify({ emailAddress: katherine.email, password: PASSWORD }) })).status === 201;

/** The cookie that keeps a Memberful account until a password connects it, and forgets it. */
const MATCH_KEPT = expect.stringMatching(/^__Host-memberful_match=v1\.[\w.-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/) as unknown;
const MATCH_FORGOTTEN = "__Host-memberful_match=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure";

/** The answer to a code that works for someone here with the address already, who connects their Memberful account with their password. */
async function expectTaken(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: MEMBERFUL_SIGN_IN_PROBLEMS.taken, field: "password" });
  // It signs nobody in, but keeps the Memberful account for their password to connect.
  expect(response.headers.getSetCookie()).toEqual([MATCH_KEPT]);
  expect(await count("identities")).toBe(0);
}

/** Signs in with a password on the browser `taken` answered, whose cookies it sends back, as the sign-in page does once a right code asks for one. */
const passwordAfter = (taken: Response, { emailAddress, password }: { emailAddress: string; password: string }, { connectMemberful = true } = {}) =>
  apiWith(KEYS, "/api/session", {
    method: "POST",
    headers: { "CF-Connecting-IP": nextAddress(), Cookie: taken.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ") },
    body: JSON.stringify({ emailAddress, password, ...(connectMemberful && { connectMemberful }) }),
  });

beforeEach(freshDeploy);
afterEach(() => vi.restoreAllMocks());

describe("Sign in with a code Ember emails a Memberful member", () => {
  it("is offered while the sign-in page offers Sign in with Memberful, Ember can send email, and it has the custom app's API key", async () => {
    expect((await bootstrap()).memberfulCodes).toBe(false);
    const administrator = await setUp({ memberful: false });
    expect((await bootstrap()).memberfulCodes).toBe(false);
    await change(administrator, { settings: { memberfulJoin: true } });
    expect(await bootstrap()).toMatchObject({ signInWithMemberful: true, memberfulCodes: true });
    // The deployment's keys may lack the API key, which finds a member by email address.
    expect(await bootstrap(SIGN_IN_KEYS)).toMatchObject({ signInWithMemberful: true, memberfulCodes: false });
    await withWorkspaceEnv({ EMAIL: undefined }, async () => expect(await bootstrap()).toMatchObject({ signInWithMemberful: true, memberfulCodes: false }));
    await change(administrator, { emailFrom: null });
    expect((await bootstrap()).memberfulCodes).toBe(false);
  });

  describe("asking for a code", () => {
    it(`emails a member of the Memberful site a code that works for ${PASSWORD_RESET_CODE_MINUTES} minutes, once its admin API finds them, keeping only its digest`, async () => {
      await setUp();
      const site = fakeMemberful();
      const [email, ...more] = await asked("Katherine@Example.com ");
      expect(more).toEqual([]);
      const code = codeIn(email!);
      expect(code).toMatch(/^[0-9]{8}$/);
      const spaced = `${code.slice(0, 4)} ${code.slice(4)}`;
      expect(email).toEqual({
        from: { name: "Ember", email: "ember@example.com" },
        to: "Katherine@Example.com",
        subject: "Your Ember sign-in code",
        text: [
          "Ember — Memberful sign-in",
          "",
          "Here's your sign-in code",
          "",
          "Welcome back to Ember. Enter this one-time code where you asked to sign in with your Memberful account:",
          "",
          `    ${spaced}`,
          "",
          `Expires in ${PASSWORD_RESET_CODE_MINUTES} minutes. Please keep this code private and don't share it with anyone.`,
          "",
          "Didn't ask to sign in? You can safely ignore this email — nobody can sign in to Ember without this code, so please don't share it with anyone.",
          "",
          "—",
          "Sent to Katherine@Example.com for Ember",
          "ember.test",
          "",
        ].join("\n"),
        html: expect.stringContaining(`>${spaced}</div>`) as unknown,
        headers: { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": expect.any(String) as unknown },
      });

      // The query that finds a member by email address is the one the schema has, asked with the API key.
      expect(site.requests.map(({ authorization }) => authorization)).toEqual([`Bearer ${API_KEY}`, `Bearer ${API_KEY}`]);
      expect(askedAfter(site.requests)).toEqual(["schema", "Katherine@Example.com"]);
      expect(site.requests[1]!.query).toBe(
        "query ($email: String!) { member: memberByEmail(email: $email) { id email fullName unrestrictedAccess subscriptions { active } } }",
      );

      const [row] = (await workspaceSql("SELECT email_address, code_digest, site, created_at, expires_at, attempts FROM memberful_codes")) as Array<Record<string, string | number>>;
      expect(row).toMatchObject({ email_address: "katherine@example.com", site: SITE, attempts: 0 });
      expect(row!.code_digest).not.toContain(code);
      expect(Date.parse(row!.expires_at as string) - Date.parse(row!.created_at as string)).toBe(PASSWORD_RESET_CODE_MINUTES * 60 * 1000);
      expect(await workspaceSql("SELECT kind, email_address, count FROM email_request_buckets")).toEqual([
        { kind: "memberful_code", email_address: "katherine@example.com", count: 1 },
      ]);
    });

    it("brands code emails with the workspace's theme and custom domain", async () => {
      const administrator = await setUp();
      await change(administrator, { theme: "moss" });
      await workspaceSql("UPDATE accounts SET settings = json_set(settings, '$.custom_domain', ?)", "community.example.com");
      await evictDurableObject(workspaceStub());
      fakeMemberful();
      const [email] = await asked("katherine@example.com");
      expect(email!.html).toContain("background-color:#3B7A52;");
      expect(email!.html).toContain(">community.example.com</div>");
      expect(email!.html).not.toContain(">ember.test</div>");
      expect(email!.text).toMatch(/community\.example\.com\n$/);
    });

    it("answers the same for an address nobody at Memberful has, emailing it nothing", async () => {
      await setUp();
      const site = fakeMemberful();
      expect(await asked("nobody@example.com")).toEqual([]);
      expect(askedAfter(site.requests)).toEqual(["schema", "nobody@example.com"]);
      expect(await count("memberful_codes")).toBe(0);
      expect(await count("email_request_buckets")).toBe(0);
    });

    it("reads the schema once, while the site and API key stay the same", async () => {
      await setUp();
      const site = fakeMemberful();
      await codeFor("katherine@example.com");
      await codeFor("katherine@example.com");
      expect(askedAfter(site.requests)).toEqual(["schema", "katherine@example.com", "katherine@example.com"]);
    });

    it("emails nothing while Memberful can't be asked, or has no one query that finds a member by email address, and reads the schema again", async () => {
      await setUp();
      const site = fakeMemberful();
      site.down = true;
      expect(await asked("katherine@example.com")).toEqual([]);
      site.down = false;
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const fields = SCHEMA.__schema.queryType.fields;
      for (const schema of [
        { __schema: { queryType: { fields: fields.filter(({ name }) => name !== "memberByEmail") } } },
        // Two that would, which only a person could choose between.
        { __schema: { queryType: { fields: [...fields, { ...fields[1]!, name: "memberWithEmail" }] } } },
        // One that answers a list, or needs more than the address.
        { __schema: { queryType: { fields: [{ ...fields[1]!, type: required({ kind: "LIST", name: null, ofType: named("OBJECT", "Member") } as never) }] } } },
        { __schema: { queryType: { fields: [{ ...fields[1]!, args: [...fields[1]!.args, { name: "site", defaultValue: null, type: required(named("SCALAR", "ID")) }] }] } } },
      ]) {
        site.schema = schema;
        expect(await asked("katherine@example.com")).toEqual([]);
      }
      expect(error).toHaveBeenCalledWith("Memberful's admin API has no one query that finds a member by email address, so Ember emails no member a code to sign in with");
      expect(askedAfter(site.requests)).toEqual(["schema", "schema", "schema", "schema", "schema"]);
      expect(await count("memberful_codes")).toBe(0);

      // A query that takes more, but needs none of it, does.
      site.schema = { __schema: { queryType: { fields: [{ ...fields[1]!, args: [...fields[1]!.args, { name: "site", defaultValue: null, type: named("SCALAR", "ID") }] }] } } };
      await codeFor("katherine@example.com");
    });

    it(`emails an address at most ${EMAILS_PER_ADDRESS} unspent codes an hour, and forgives a slot once one is spent`, async () => {
      await setUp();
      const site = fakeMemberful();
      const sent = await emailing(async () => {
        for (let n = 0; n <= EMAILS_PER_ADDRESS; n++) expect((await ask("katherine@example.com")).status).toBe(202);
      });
      expect(sent).toHaveLength(EMAILS_PER_ADDRESS);
      expect(await workspaceSql("SELECT kind, count FROM email_request_buckets")).toEqual([{ kind: "memberful_code", count: EMAILS_PER_ADDRESS }]);
      // Memberful isn't asked about an address Ember wouldn't email.
      expect(askedAfter(site.requests)).toEqual(["schema", ...Array<string>(EMAILS_PER_ADDRESS).fill("katherine@example.com")]);
      // Only the code emailed last works, and spending it frees a slot in the memberful_code bucket.
      await expectWrong(await signInWith("katherine@example.com", codeIn(sent[0]!)));
      expect((await signInWith("katherine@example.com", codeIn(sent.at(-1)!))).status).toBe(201);
      expect(await workspaceSql("SELECT kind, count FROM email_request_buckets")).toEqual([{ kind: "memberful_code", count: EMAILS_PER_ADDRESS - 1 }]);
      // A new sign-in code goes out right away, and a further unspent ask is capped again.
      expect(await asked("katherine@example.com")).toHaveLength(1);
      expect(await asked("katherine@example.com")).toEqual([]);
      expect(await workspaceSql("SELECT kind, count FROM email_request_buckets")).toEqual([{ kind: "memberful_code", count: EMAILS_PER_ADDRESS }]);
    });

    it("keeps Memberful sign-in codes in their own bucket, so exhausting them does not block password resets, join links, or connection codes", async () => {
      const administrator = await setUp({ memberful: false });
      const member = await joinWithLink();
      await change(administrator, { emailDomains: ["example.com"], settings: { emailDomainSignUp: true, memberfulJoin: true, memberfulSignIn: false } });
      fakeMemberful();

      // Exhaust all unspent Memberful sign-in codes for Katherine.
      const signInCodes = await emailing(async () => {
        for (let n = 0; n <= EMAILS_PER_ADDRESS; n++) expect((await ask("katherine@example.com")).status).toBe(202);
      });
      expect(signInCodes).toHaveLength(EMAILS_PER_ADDRESS);

      // Password reset emails still go out for Katherine.
      const resetEmails = await emailing(async () => {
        const response = await apiWith(KEYS, "/api/password_resets", {
          method: "POST",
          headers: { "CF-Connecting-IP": nextAddress() },
          body: JSON.stringify({ emailAddress: "katherine@example.com" }),
        });
        expect(response.status).toBe(202);
      });
      expect(resetEmails).toMatchObject([{ subject: "Reset your password at Ember" }]);

      // Email-domain join links still go out for Katherine.
      const workspace = await countAddressesToEmail();
      onTestFinished(workspace.stop);
      const joinEmails = await emailing(async () => {
        const response = await api("/api/email_links", {
          method: "POST",
          headers: { "CF-Connecting-IP": nextAddress() },
          body: JSON.stringify({ emailAddress: "katherine@example.com" }),
        });
        expect(response.status).toBe(202);
        await workspace.told(1);
      });
      expect(joinEmails).toMatchObject([{ subject: "You already have an account at Ember" }]);

      // Once Memberful is members only, connection codes still go out for Katherine too.
      await change(administrator, { settings: { memberfulSignIn: true } });
      const connectionEmails = await emailing(async () => {
        const response = await apiWith(KEYS, MEMBERFUL_CONNECTION_CODES_PATH, {
          method: "POST",
          headers: { ...as(member), "CF-Connecting-IP": nextAddress() },
          body: JSON.stringify({ currentPassword: PASSWORD, emailAddress: "katherine@example.com" }),
        });
        expect(response.status).toBe(202);
      });
      expect(connectionEmails).toMatchObject([{ subject: "Connect Memberful to Ember" }]);

      expect(await workspaceSql("SELECT kind, email_address, count FROM email_request_buckets ORDER BY kind")).toEqual([
        { kind: "join", email_address: "katherine@example.com", count: 1 },
        { kind: "memberful_code", email_address: "katherine@example.com", count: EMAILS_PER_ADDRESS },
        { kind: "memberful_connection_code", email_address: "katherine@example.com", count: 1 },
        { kind: "password_reset", email_address: "katherine@example.com", count: 1 },
      ]);
    });

    it("queues a password reset behind a full line of pending Memberful codes at the same address", async () => {
      const administrator = await setUp({ memberful: false });
      await joinWithLink();
      await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
      fakeMemberful();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const sent: string[] = [];
      const binding = {
        send: async (message: EmailMessageBuilder) => {
          sent.push(message.subject);
          await held;
          return { messageId: "<sent@example.org>" };
        },
      } as unknown as SendEmail;
      await withWorkspaceEnv({ EMAIL: binding }, async () => {
        try {
          for (let n = 0; n < EMAILS_PER_ADDRESS; n++) expect((await ask("Katherine@Example.com")).status).toBe(202);
          await vi.waitFor(() => expect(sent).toHaveLength(1));
          const reset = await apiWith(KEYS, "/api/password_resets", {
            method: "POST",
            headers: { "CF-Connecting-IP": nextAddress() },
            body: JSON.stringify({ emailAddress: katherine.email }),
          });
          expect(reset.status).toBe(202);
          expect(sent).toHaveLength(1);
        } finally {
          release();
          await emailed();
        }
      });
      expect(sent).toEqual([...Array<string>(EMAILS_PER_ADDRESS).fill("Your Ember sign-in code"), "Reset your password at Ember"]);
    });

    it("counts no email the provider refuses, which changes no code", async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor("katherine@example.com");
      const sent = await emailing(
        async () => void expect((await ask("katherine@example.com")).status).toBe(202),
        () => new Error("The provider refused it"),
      );
      expect(sent).toHaveLength(1);
      expect(await workspaceSql("SELECT kind, count FROM email_request_buckets")).toEqual([{ kind: "memberful_code", count: 1 }]);
      expect((await signInWith("katherine@example.com", code)).status).toBe(201);
    });

    it(`lets a network ask ${PASSWORD_RESETS_PER_NETWORK} times an hour until the deployment has Turnstile's keys, then asks Turnstile instead`, async () => {
      await setUp();
      const site = fakeMemberful();
      await emailing(async () => {
        for (let n = 1; n <= PASSWORD_RESETS_PER_NETWORK; n++) expect((await ask(`person${n}@example.com`, { ip: "203.0.113.50" })).status).toBe(202);
        const limited = await ask("katherine@example.com", { ip: "203.0.113.50" });
        expect(limited.status).toBe(429);
        expect(await limited.json()).toEqual({ error: PASSWORD_RESETS_LIMITED });
        expect((await ask("katherine@example.com", { ip: "203.0.113.51" })).status).toBe(202);

        const unchecked = await ask("katherine@example.com", { ip: "203.0.113.50", keys: { ...KEYS, ...TURNSTILE_KEYS } });
        expect(unchecked.status).toBe(422);
        expect(await unchecked.json()).toEqual({ error: TURNSTILE_FAILED, field: "turnstile" });
        expect((await ask("katherine@example.com", { ip: "203.0.113.50", keys: { ...KEYS, ...TURNSTILE_KEYS }, turnstileToken: TOKEN })).status).toBe(202);
      });
      expect(site.checks).toEqual([{ secret: TURNSTILE_KEYS.TURNSTILE_SECRET_KEY, response: TOKEN, remoteip: "203.0.113.50" }]);
    });

    it("says so while Ember can't send email, or doesn't offer Sign in with Memberful, or lacks the API key", async () => {
      const administrator = await setUp();
      const site = fakeMemberful();
      await withWorkspaceEnv({ EMAIL: undefined }, async () => {
        const unsendable = await ask("katherine@example.com");
        expect(unsendable.status).toBe(503);
        expect(await unsendable.json()).toEqual({ error: CANT_EMAIL_CODES });
      });
      for (const keys of [SIGN_IN_KEYS, {}]) {
        const off = await ask("katherine@example.com", { keys });
        expect(off.status).toBe(403);
        expect(await off.json()).toEqual({ error: MEMBERFUL_CODES_OFF });
      }
      await change(administrator, { settings: { memberfulJoin: false } });
      expect((await ask("katherine@example.com")).status).toBe(403);
      expect(site.requests).toEqual([]);
    });

    it.each([
      ["no address", "", EMAIL_ADDRESS_NEEDED],
      ["what isn't text", 42, EMAIL_ADDRESS_NEEDED],
    ])("refuses %s on its field", async (_, emailAddress, error) => {
      await setUp();
      const response = await ask(emailAddress);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error, field: "emailAddress" });
    });
  });

  describe("signing in with the code", () => {
    it("joins someone new as the member, linked by the site and member id, spending the code", async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor("katherine@example.com");
      const response = await signInWith("KATHERINE@example.com", ` ${code.slice(0, 4)} ${code.slice(4)} `);
      expect(response.status, await response.clone().text()).toBe(201);
      expect(await response.json()).toEqual({ joined: true } satisfies MemberfulCodeSignedIn);
      const katherineHere = await signedInAs(response);
      expect(katherineHere.name).toBe("Katherine Johnson");
      expect(await workspaceSql("SELECT issuer, subject, user_id FROM identities")).toEqual([{ issuer: SITE, subject: "4242", user_id: katherineHere.id }]);
      expect(await workspaceSql("SELECT email_address, email_verified_at FROM users WHERE id = ?", katherineHere.id)).toEqual([
        { email_address: "katherine@example.com", email_verified_at: expect.any(String) },
      ]);
      expect(await count("memberful_codes")).toBe(0);
      await expectWrong(await signInWith("katherine@example.com", code));
    });

    it("signs in someone linked to the member, by their member id, even once their address there has changed", async () => {
      await setUp();
      const site = fakeMemberful();
      const joined = await signInWith("katherine@example.com", await codeFor("katherine@example.com"));
      const { id } = await signedInAs(joined);

      site.members = [{ ...katherine, email: "kj@example.com" }];
      const response = await signInWith("kj@example.com", await codeFor("kj@example.com"));
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ user: { id, name: "Katherine Johnson", administrator: false } } satisfies MemberfulCodeSignedIn);
      expect((await signedInAs(response)).id).toBe(id);
      expect(await count("identities")).toBe(1);
    });

    it("says the same of a code that doesn't work whoever has the address, asking Memberful nothing", async () => {
      await setUp();
      const site = fakeMemberful([katherine, dorothy]);
      const code = await codeFor("katherine@example.com");
      const before = site.requests.length;
      for (const [emailAddress, tried] of [
        ["nobody@example.com", code],
        ["dorothy@example.com", code],
        ["katherine@example.com", otherThan(code)],
      ]) {
        await expectWrong(await signInWith(emailAddress, tried));
      }
      expect(site.requests).toHaveLength(before);
      expect((await signInWith("katherine@example.com", code)).status).toBe(201);
    });

    it(`takes ${PASSWORD_RESET_CODE_TRIES} tries, the last of which can be right, then stops working`, async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor("katherine@example.com");
      for (let n = 1; n < PASSWORD_RESET_CODE_TRIES; n++) await expectWrong(await signInWith("katherine@example.com", otherThan(code)));
      expect((await signInWith("katherine@example.com", code)).status).toBe(201);

      const next = await codeFor("katherine@example.com");
      for (let n = 1; n <= PASSWORD_RESET_CODE_TRIES; n++) await expectWrong(await signInWith("katherine@example.com", otherThan(next)));
      await expectWrong(await signInWith("katherine@example.com", next));
    });

    it(`stops working ${PASSWORD_RESET_CODE_MINUTES} minutes after it was emailed, and goes once another is emailed`, async () => {
      await setUp();
      fakeMemberful([katherine, dorothy]);
      const code = await codeFor("katherine@example.com");
      await workspaceSql("UPDATE memberful_codes SET expires_at = ?", new Date(Date.now() - 1).toISOString());
      await expectWrong(await signInWith("katherine@example.com", code));
      await codeFor("dorothy@example.com");
      expect(await workspaceSql("SELECT email_address FROM memberful_codes")).toEqual([{ email_address: "dorothy@example.com" }]);
    });

    it("refuses a member without an active membership, as Memberful's page does, spending the code", async () => {
      await setUp();
      const site = fakeMemberful([{ ...katherine, subscriptions: [{ active: false }] }]);
      const code = await codeFor("katherine@example.com");
      const response = await signInWith("katherine@example.com", code);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: MEMBERFUL_SIGN_IN_PROBLEMS.membership });
      expect(await count("users")).toBe(1);
      site.members = [katherine];
      await expectWrong(await signInWith("katherine@example.com", code));
    });

    it.each([
      ["while Memberful is members only", true],
      ["beside the password", false],
    ])("connects the account of someone here who proved the address theirs, by joining with a link emailed to it, %s", async (_, membersOnly) => {
      const administrator = await setUp({ membersOnly });
      fakeMemberful();
      const member = await joinWithInvitation(administrator);
      const response = await signInWith("katherine@example.com", await codeFor("katherine@example.com"));
      expect(response.status, await response.clone().text()).toBe(201);
      expect(await response.json()).toEqual({ user: { ...member.user, administrator: false } } satisfies MemberfulCodeSignedIn);
      expect((await signedInAs(response)).id).toBe(member.user.id);
      expect(await workspaceSql("SELECT issuer, subject, user_id, via FROM identities")).toEqual([{ issuer: SITE, subject: "4242", user_id: member.user.id, via: "memberful" }]);
      expect(await count("users")).toBe(2);
      // Their password still signs them in, as it does someone an administrator invited.
      expect(await passwordSignsIn()).toBe(true);
    });

    it("asks someone here who joined with the join link, which proves nothing of their address, for their password, which connects their account", async () => {
      const administrator = await setUp({ memberful: false });
      // Anyone with the join link can type a colleague's address before the colleague joins.
      await joinWithLink();
      await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
      fakeMemberful();
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expectTaken(await signInWith("katherine@example.com", await codeFor("katherine@example.com")));
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining("as its account never proved it theirs"));
    });

    it("forgets that someone proved their address once they change it, even back", async () => {
      const administrator = await setUp();
      fakeMemberful();
      const member = await joinWithInvitation(administrator);
      for (const emailAddress of ["kj@example.com", katherine.email]) {
        const body = { name: katherine.fullName, emailAddress, bio: "", currentPassword: PASSWORD };
        const changed = await api("/api/users/me/profile", { method: "PATCH", headers: as(member), body: JSON.stringify(body) });
        expect(changed.status, await changed.clone().text()).toBe(200);
      }
      await expectTaken(await signInWith("katherine@example.com", await codeFor("katherine@example.com")));
    });

    it("auto-links a non-admin after resetting their password with an emailed code, but not after CLI recovery and never for an administrator", async () => {
      const administrator = await setUp({ memberful: false });
      const member = await joinWithLink();
      await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
      fakeMemberful([katherine, { ...dorothy, email: ada.emailAddress }]);

      // Before verification, Katherine's join-link account is unverified and gets "taken".
      await expectTaken(await signInWith("katherine@example.com", await codeFor("katherine@example.com")));

      // CLI recovery does not verify email_verified_at, so Memberful code sign-in still asks for her password.
      await runInDurableObject(workspaceStub(), (workspace: Workspace) => workspace.resetPassword(katherine.email!, "recovery digest"));
      expect(await workspaceSql("SELECT email_verified_at FROM users WHERE id = ?", member.user.id)).toEqual([{ email_verified_at: null }]);
      await expectTaken(await signInWith("katherine@example.com", await codeFor("katherine@example.com")));

      // Completing a password reset via emailed code proves ownership of the address, enabling auto-linking.
      const [resetEmail] = await emailing(async () => {
        const askedReset = await apiWith(KEYS, "/api/password_resets", {
          method: "POST",
          headers: { "CF-Connecting-IP": nextAddress() },
          body: JSON.stringify({ emailAddress: katherine.email }),
        });
        expect(askedReset.status).toBe(202);
      });
      const resetDone = await apiWith(KEYS, "/api/password_resets", {
        method: "PUT",
        headers: { "CF-Connecting-IP": nextAddress() },
        body: JSON.stringify({ emailAddress: katherine.email, code: codeIn(resetEmail!), password: "new verified password" }),
      });
      expect(resetDone.status).toBe(200);
      expect(await workspaceSql("SELECT email_verified_at FROM users WHERE id = ?", member.user.id)).toEqual([{ email_verified_at: expect.any(String) }]);

      const linked = await signInWith("katherine@example.com", await codeFor("katherine@example.com"));
      expect(linked.status, await linked.clone().text()).toBe(201);
      expect((await signedInAs(linked)).id).toBe(member.user.id);
      expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: "4242", user_id: member.user.id }]);

      // An administrator who completes a password reset via emailed code still never auto-links.
      const [adminResetEmail] = await emailing(async () => {
        const askedReset = await apiWith(KEYS, "/api/password_resets", {
          method: "POST",
          headers: { "CF-Connecting-IP": nextAddress() },
          body: JSON.stringify({ emailAddress: ada.emailAddress }),
        });
        expect(askedReset.status).toBe(202);
      });
      const adminResetDone = await apiWith(KEYS, "/api/password_resets", {
        method: "PUT",
        headers: { "CF-Connecting-IP": nextAddress() },
        body: JSON.stringify({ emailAddress: ada.emailAddress, code: codeIn(adminResetEmail!), password: "new admin password" }),
      });
      expect(adminResetDone.status).toBe(201);
      expect(await workspaceSql("SELECT email_verified_at FROM users WHERE id = ?", administrator.user.id)).toEqual([{ email_verified_at: expect.any(String) }]);
      const adminAttempt = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      expect(adminAttempt.status).toBe(403);
      expect(await adminAttempt.json()).toEqual({ error: MEMBERFUL_SIGN_IN_PROBLEMS.taken, field: "password" });
      expect(adminAttempt.headers.getSetCookie()).toEqual([MATCH_KEPT]);
      expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: "4242", user_id: member.user.id }]);
    });

    it("never connects an administrator's account by their address, asking for their password, as they connect Memberful from their profile", async () => {
      const administrator = await setUp();
      fakeMemberful([katherine, { ...dorothy, email: ada.emailAddress }]);
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expectTaken(await signInWith(ada.emailAddress, await codeFor(ada.emailAddress)));
      // The log says why, which the answer doesn't.
      expect(warnings).toHaveBeenCalledWith("Signing in with Memberful refused: someone here has the address, and it wasn't linked to them, as an administrator has it");
      const member = await joinWithInvitation(administrator);
      const promoted = await api(`/api/account/users/${member.user.id}`, { method: "PATCH", headers: as(administrator), body: JSON.stringify({ role: "administrator" }) });
      expect(promoted.status, await promoted.clone().text()).toBe(200);
      await expectTaken(await signInWith("katherine@example.com", await codeFor("katherine@example.com")));
    });

    it.each([
      ["while Memberful is members only", true],
      ["beside the password", false],
    ])("connects an administrator's account once their password follows a right code, so that the next code signs them in by itself, %s", async (_, membersOnly) => {
      const administrator = await setUp({ membersOnly });
      fakeMemberful([{ ...dorothy, email: ada.emailAddress }]);
      const taken = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      expect(taken.status).toBe(403);
      const signedIn = await passwordAfter(taken, ada);
      expect(signedIn.status, await signedIn.clone().text()).toBe(201);
      expect(signedIn.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-session_token=[\w-]{43};/), MATCH_FORGOTTEN]);
      expect((await signedInAs(signedIn)).id).toBe(administrator.user.id);
      expect(await workspaceSql("SELECT issuer, subject, user_id, via, name, email_address FROM identities")).toEqual([
        { issuer: SITE, subject: dorothy.id, user_id: administrator.user.id, via: "memberful", name: dorothy.fullName, email_address: ada.emailAddress },
      ]);

      const next = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      expect(next.status, await next.clone().text()).toBe(201);
      expect((await signedInAs(next)).id).toBe(administrator.user.id);
    });

    it("connects the account of someone whose address nothing proved as their password follows a right code, without asking them to connect it again", async () => {
      const administrator = await setUp({ memberful: false });
      const member = await joinWithLink();
      await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
      fakeMemberful();
      const taken = await signInWith(katherine.email, await codeFor(katherine.email!));
      await expectTaken(taken.clone() as Response);
      const signedIn = await passwordAfter(taken, { emailAddress: katherine.email!, password: PASSWORD });
      expect(signedIn.status, await signedIn.clone().text()).toBe(201);
      expect((await signedInAs(signedIn)).id).toBe(member.user.id);
      const next = await signInWith(katherine.email, await codeFor(katherine.email!));
      expect((await signedInAs(next)).id).toBe(member.user.id);
    });

    it("connects an account whose address was typed in another case than it and Memberful have it in", async () => {
      const administrator = await setUp();
      fakeMemberful([{ ...dorothy, email: ada.emailAddress }]);
      const typed = ada.emailAddress.toUpperCase();
      const taken = await signInWith(typed, await codeFor(typed));
      await expectTaken(taken.clone() as Response);
      const signedIn = await passwordAfter(taken, { ...ada, emailAddress: typed });
      expect((await signedInAs(signedIn)).id).toBe(administrator.user.id);
      expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: dorothy.id, user_id: administrator.user.id }]);
      // Signing in with a password alone goes by the address exactly, as ever.
      expect((await passwordAfter(taken, { ...ada, emailAddress: typed }, { connectMemberful: false })).status).toBe(401);
    });

    it("keeps a new digest of a password from before scrypt as it connects an account, as any sign-in with it does", async () => {
      const administrator = await setUp();
      await workspaceSql("UPDATE users SET password_digest = ? WHERE id = ?", await pbkdf2Digest(ada.password), administrator.user.id);
      fakeMemberful([{ ...dorothy, email: ada.emailAddress }]);
      const taken = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      expect((await passwordAfter(taken, ada)).status).toBe(201);
      expect(await count("identities")).toBe(1);
      expect(await workspaceSql("SELECT password_digest FROM users WHERE id = ?", administrator.user.id)).toEqual([
        { password_digest: expect.stringMatching(/^\$scrypt\$ln=15,r=8,p=3\$/) },
      ]);
      expect((await passwordAfter(taken, ada)).status).toBe(201);
    });

    it("connects nothing without the right password, the page asking, or the address the code proved, nor after ten minutes", async () => {
      const administrator = await setUp({ membersOnly: false });
      const member = await joinWithLink();
      fakeMemberful([{ ...dorothy, email: ada.emailAddress }]);
      const taken = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      expect((await passwordAfter(taken, { ...ada, password: "difference engine" })).status).toBe(401);
      expect(await count("identities")).toBe(0);
      const someoneElse = await passwordAfter(taken, { emailAddress: katherine.email!, password: PASSWORD });
      expect((await signedInAs(someoneElse)).id).toBe(member.user.id);
      const unasked = await passwordAfter(taken, ada, { connectMemberful: false });
      expect((await signedInAs(unasked)).id).toBe(administrator.user.id);
      expect(await count("identities")).toBe(0);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60 * 1000 + 1000 });
      onTestFinished(() => void vi.useRealTimers());
      const late = await passwordAfter(taken, ada);
      expect(late.status).toBe(201);
      expect(await count("identities")).toBe(0);
    });

    it("signs someone in with their password as ever when their Memberful account can't be connected", async () => {
      const administrator = await setUp({ membersOnly: false });
      const site = fakeMemberful([{ ...dorothy, email: ada.emailAddress }]);
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
      const taken = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      await change(administrator, { settings: { memberfulJoin: false } });
      expect((await signedInAs(await passwordAfter(taken, ada))).id).toBe(administrator.user.id);
      expect(warnings).toHaveBeenCalledWith("Connecting a Memberful account as someone signed in with their password refused: off");
      expect(await count("identities")).toBe(0);

      // Another member of the site can have the address by the time it's connected.
      await change(administrator, { settings: { memberfulJoin: true } });
      site.members = [{ ...katherine, email: ada.emailAddress }];
      const other = await signInWith(ada.emailAddress, await codeFor(ada.emailAddress));
      expect((await passwordAfter(taken, ada)).status).toBe(201);
      expect((await signedInAs(await passwordAfter(other, ada))).id).toBe(administrator.user.id);
      expect(warnings).toHaveBeenCalledWith("Connecting a Memberful account as someone signed in with their password refused: another");
      expect(await workspaceSql("SELECT subject FROM identities")).toEqual([{ subject: dorothy.id }]);
    });

    it("connects nobody's account by their address without an active membership, leaving them be", async () => {
      const administrator = await setUp();
      fakeMemberful([{ ...katherine, subscriptions: [{ active: false }] }]);
      await joinWithInvitation(administrator);
      const response = await signInWith("katherine@example.com", await codeFor("katherine@example.com"));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: MEMBERFUL_SIGN_IN_PROBLEMS.membership });
      expect(await count("identities")).toBe(0);
      expect(await passwordSignsIn()).toBe(true);
    });

    it("leaves the code usable when its quota update fails, and spends it only once on retry", async () => {
      await setUp();
      fakeMemberful();
      await codeFor(katherine.email!);
      const code = await codeFor(katherine.email!);
      await workspaceSql("CREATE TRIGGER refuse_refund BEFORE UPDATE OF count ON email_request_buckets WHEN NEW.count < OLD.count BEGIN SELECT RAISE(ABORT, 'refused'); END");
      expect((await signInWith(katherine.email, code)).status).toBe(500);
      expect(await count("memberful_codes")).toBe(1);
      expect(await workspaceSql("SELECT count FROM email_request_buckets")).toEqual([{ count: 2 }]);
      await workspaceSql("DROP TRIGGER refuse_refund");
      const attempts = await Promise.all([signInWith(katherine.email, code), signInWith(katherine.email, code)]);
      expect(attempts.map(({ status }) => status).sort()).toEqual([201, 422]);
      expect(await workspaceSql("SELECT count FROM email_request_buckets")).toEqual([{ count: 1 }]);
    });

    it("accepts a code sent before its hour was recorded without freeing a place", async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor(katherine.email!);
      await workspaceSql("UPDATE memberful_codes SET counted_since = NULL");
      expect((await signInWith(katherine.email, code)).status).toBe(201);
      expect(await workspaceSql("SELECT count FROM email_request_buckets")).toEqual([{ count: 1 }]);
    });

    it("keeps the code working while Memberful can't say who has the address", async () => {
      await setUp();
      const site = fakeMemberful();
      const code = await codeFor("katherine@example.com");
      site.down = true;
      const unchecked = await signInWith("katherine@example.com", code);
      expect(unchecked.status).toBe(503);
      expect(await unchecked.json()).toEqual({ error: MEMBERFUL_CODE_UNCHECKED });
      site.down = false;
      expect((await signInWith("katherine@example.com", code)).status).toBe(201);
    });

    it("signs nobody in once Memberful has no member with the address, spending the code", async () => {
      await setUp();
      const site = fakeMemberful();
      const code = await codeFor("katherine@example.com");
      site.members = [];
      const nobody = await signInWith("katherine@example.com", code);
      expect(nobody.status).toBe(422);
      expect(await nobody.json()).toEqual({ error: MEMBERFUL_CODE_NO_MEMBER, field: "emailAddress" });
      site.members = [katherine];
      await expectWrong(await signInWith("katherine@example.com", code));
    });

    it("refuses a code emailed for another Memberful site than Ember has the keys of now", async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor("katherine@example.com");
      const elsewhere = await signInWith("katherine@example.com", code, { keys: { ...KEYS, MEMBERFUL_URL: "https://another.memberful.com/" } });
      expect(elsewhere.status).toBe(403);
      expect(await elsewhere.json()).toEqual({ error: MEMBERFUL_SIGN_IN_PROBLEMS.failed });
    });

    it("counts each try against sign-in's limit, whether or not the code works", async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor("katherine@example.com");
      for (let n = 0; n < SIGN_IN_ATTEMPTS; n++) await expectWrong(await signInWith("nobody@example.com", code, { ip: "203.0.113.60" }));
      const limited = await signInWith("katherine@example.com", code, { ip: "203.0.113.60" });
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: SIGN_IN_LIMITED });
      expect((await signInWith("katherine@example.com", code, { ip: "203.0.113.61" })).status).toBe(201);
    });

    it("is refused while Ember lacks the API key, and without a code of the right shape", async () => {
      await setUp();
      fakeMemberful();
      const code = await codeFor("katherine@example.com");
      const off = await signInWith("katherine@example.com", code, { keys: SIGN_IN_KEYS });
      expect(off.status).toBe(403);
      expect(await off.json()).toEqual({ error: MEMBERFUL_CODES_OFF });
      const shapeless = await signInWith("katherine@example.com", "1234");
      expect(shapeless.status).toBe(422);
      expect(await shapeless.json()).toEqual({ error: PASSWORD_RESET_CODE_NEEDED, field: "code" });
      expect((await signInWith("katherine@example.com", code)).status).toBe(201);
    });
  });
});

describe("Connect Memberful from your profile with a code Ember emails", () => {
  /** Asks, as `session`, for a code to connect the Memberful account with the address `body` has, as the profile's first form does, to a Worker with `keys`. */
  const askToConnect = (session: Session | null, body: unknown, { ip = nextAddress(), keys = KEYS }: { ip?: string; keys?: Partial<Env> } = {}) =>
    apiWith(keys, MEMBERFUL_CONNECTION_CODES_PATH, { method: "POST", headers: { ...as(session), "CF-Connecting-IP": ip }, body: JSON.stringify(body) });

  /** Connects, as `session`, the Memberful account with `emailAddress` with `code`, as the profile's second form does, to a Worker with `keys`. */
  const connectWith = (session: Session | null, emailAddress: unknown, code: unknown, { ip = nextAddress(), keys = KEYS }: { ip?: string; keys?: Partial<Env> } = {}) =>
    apiWith(keys, MEMBERFUL_CONNECTION_CODES_PATH, { method: "PUT", headers: { ...as(session), "CF-Connecting-IP": ip }, body: JSON.stringify({ emailAddress, code }) });

  /** Asks as `session`, with `currentPassword`, Katherine's unless given, for a code to connect the Memberful account with `emailAddress`, answering the emails Ember sent. */
  async function askedToConnect(session: Session, emailAddress: string = katherine.email!, currentPassword = PASSWORD): Promise<EmailMessageBuilder[]> {
    return emailing(async () => {
      const response = await askToConnect(session, { currentPassword, emailAddress });
      expect(response.status, await response.clone().text()).toBe(202);
      expect(await response.json()).toEqual({});
    });
  }

  /** The code Ember emailed `emailAddress` for `session` to connect the Memberful account that has it. */
  async function connectionCodeFor(session: Session, emailAddress: string = katherine.email!, currentPassword = PASSWORD): Promise<string> {
    const [email, ...more] = await askedToConnect(session, emailAddress, currentPassword);
    expect(more).toEqual([]);
    return codeIn(email!);
  }

  /** Where `session`'s profile says they stand with Memberful, as a Worker with `keys` answers it. */
  const memberfulOf = async (session: Session, keys: Partial<Env> = KEYS) =>
    ((await (await apiWith(keys, "/api/users/me/profile", { headers: as(session) })).json()) as ProfileAnswer).profile.memberful;

  /** Ada, the administrator, and Katherine, signed in with the account she joined with the join link before Memberful was made members only. */
  async function fromBefore(): Promise<{ administrator: Session; member: Session }> {
    const administrator = await setUp({ memberful: false });
    const member = await joinWithLink();
    await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
    return { administrator, member };
  }

  /** The answer that refuses, with `error`. */
  async function expectRefused(response: Response, error: string, status = 403): Promise<void> {
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  }

  /** The answer to a code that doesn't work. */
  const expectWrongCode = (response: Response) => expectRefused(response, PASSWORD_RESET_CODE_WRONG, 422);

  it("is offered while Memberful is members only, Ember can send email, and it has the custom app's API key, until you've connected one", async () => {
    const administrator = await setUp({ memberful: false });
    const member = await joinWithLink();
    const guest = await signIn("Visitor");
    await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
    expect(await memberfulOf(member)).toEqual({ membersOnly: true, connected: null, codes: true });
    expect(await memberfulOf(administrator)).toEqual({ membersOnly: true, connected: null, codes: true });
    // Signed in with just a name, they have nothing to connect.
    expect(await memberfulOf(guest)).toBeNull();
    // The deployment's keys may lack the API key, which finds a member by email address.
    expect(await memberfulOf(member, SIGN_IN_KEYS)).toEqual({ membersOnly: true, connected: null });
    await withWorkspaceEnv({ EMAIL: undefined }, async () => expect(await memberfulOf(member)).toEqual({ membersOnly: true, connected: null }));

    fakeMemberful();
    expect((await connectWith(member, "katherine@example.com", await connectionCodeFor(member))).status).toBe(200);
    expect(await memberfulOf(member)).toEqual({ membersOnly: true, connected: { name: "Katherine Johnson", emailAddress: "katherine@example.com" } });
    await change(administrator, { emailFrom: null });
    expect(await memberfulOf(administrator)).toEqual({ membersOnly: true, connected: null });
  });

  it("emails the address a code once your password checks out and Memberful finds a member with it, which connects that account to yours, keeping you signed in", async () => {
    const { member } = await fromBefore();
    const site = fakeMemberful();
    const [email, ...more] = await askedToConnect(member, "Katherine@Example.com ");
    expect(more).toEqual([]);
    const code = codeIn(email!);
    expect(code).toMatch(/^[0-9]{8}$/);
    const spaced = `${code.slice(0, 4)} ${code.slice(4)}`;
    expect(email).toEqual({
      from: { name: "Ember", email: "ember@example.com" },
      to: "Katherine@Example.com",
      subject: "Connect Memberful to Ember",
      text: [
        "Ember — Memberful connection",
        "",
        "Connect your Memberful account",
        "",
        "Enter this one-time code on your profile at Ember to connect the Memberful account with this email address:",
        "",
        `    ${spaced}`,
        "",
        `Expires in ${PASSWORD_RESET_CODE_MINUTES} minutes. Please keep this code private and don't share it with anyone.`,
        "",
        "Didn't ask to connect Memberful? You can safely ignore this email — nothing is connected at Ember without this code, so please don't share it with anyone.",
        "",
        "—",
        "Sent to Katherine@Example.com for Ember",
        "ember.test",
        "",
      ].join("\n"),
      html: expect.stringContaining(`>${spaced}</div>`) as unknown,
      headers: { "Auto-Submitted": "auto-generated", "X-Entity-Ref-ID": expect.any(String) as unknown },
    });
    expect(askedAfter(site.requests)).toEqual(["schema", "Katherine@Example.com"]);
    const [row] = (await workspaceSql("SELECT user_id, email_address, site, code_digest, created_at, expires_at, attempts FROM memberful_connection_codes")) as Array<
      Record<string, string | number>
    >;
    expect(row).toMatchObject({ user_id: member.user.id, email_address: "katherine@example.com", site: SITE, attempts: 0 });
    expect(row!.code_digest).not.toContain(code);
    expect(Date.parse(row!.expires_at as string) - Date.parse(row!.created_at as string)).toBe(PASSWORD_RESET_CODE_MINUTES * 60 * 1000);
    expect(await workspaceSql("SELECT kind, email_address, count FROM email_request_buckets")).toEqual([
      { kind: "memberful_connection_code", email_address: "katherine@example.com", count: 1 },
    ]);
    // It's no code to sign in with.
    await expectWrong(await signInWith("katherine@example.com", code));

    const connected = await connectWith(member, "KATHERINE@example.com", ` ${code.slice(0, 4)}-${code.slice(4)} `);
    expect(connected.status, await connected.clone().text()).toBe(200);
    expect(connected.headers.get("Set-Cookie")).toBeNull();
    const { profile } = (await connected.json()) as ProfileAnswer;
    expect(profile.memberful).toEqual({ membersOnly: true, connected: { name: "Katherine Johnson", emailAddress: "katherine@example.com" } });
    expect(await workspaceSql("SELECT issuer, subject, user_id, via FROM identities")).toEqual([{ issuer: SITE, subject: "4242", user_id: member.user.id, via: "memberful" }]);
    expect(await count("memberful_connection_codes")).toBe(0);
    expect(await workspaceSql("SELECT kind, email_address, count FROM email_request_buckets")).toEqual([
      { kind: "memberful_connection_code", email_address: "katherine@example.com", count: 0 },
    ]);
    expect((await api("/api/me", { headers: as(member) })).status).toBe(200);

    // From then on a code to sign in with signs her in as herself, and there's nothing more to connect.
    expect((await signedInAs(await signInWith("katherine@example.com", await codeFor("katherine@example.com")))).id).toBe(member.user.id);
    await expectRefused(await askToConnect(member, { currentPassword: PASSWORD, emailAddress: "katherine@example.com" }), "You've connected Memberful already", 409);
    await expectWrongCode(await connectWith(member, "katherine@example.com", code));
  });

  it("connects an administrator's Memberful account without an active membership, since they need none, whatever its address", async () => {
    const administrator = await setUp();
    fakeMemberful([{ ...katherine, email: "ada@elsewhere.example", subscriptions: [] }]);
    const code = await connectionCodeFor(administrator, "ada@elsewhere.example", ada.password);
    const connected = await connectWith(administrator, "ada@elsewhere.example", code);
    expect(connected.status, await connected.clone().text()).toBe(200);
    expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: "4242", user_id: administrator.user.id }]);
  });

  it("asks for your password, counting it against sign-in's limit, as connecting on Memberful's page does, and emails nothing until it checks out", async () => {
    const { member } = await fromBefore();
    const site = fakeMemberful();
    await expectRefused(await askToConnect(member, { emailAddress: "katherine@example.com" }), MEMBERFUL_PASSWORD_NEEDED, 422);
    await expectRefused(await askToConnect(member, { currentPassword: "wrong", emailAddress: "katherine@example.com" }, { ip: "203.0.113.70" }), CURRENT_PASSWORD_WRONG, 422);
    for (let attempt = 1; attempt < SIGN_IN_ATTEMPTS; attempt++) {
      expect((await askToConnect(member, { currentPassword: "wrong", emailAddress: "katherine@example.com" }, { ip: "203.0.113.70" })).status).toBe(422);
    }
    await expectRefused(await askToConnect(member, { currentPassword: PASSWORD, emailAddress: "katherine@example.com" }, { ip: "203.0.113.70" }), SIGN_IN_LIMITED, 429);
    await expectRefused(await askToConnect(member, { currentPassword: PASSWORD }), EMAIL_ADDRESS_NEEDED, 422);
    expect(site.requests).toEqual([]);
    await connectionCodeFor(member);
  });

  it("connects someone without a password without asking for one, counting each ask against the network's limit", async () => {
    const { member } = await fromBefore();
    fakeMemberful();
    // As people without a password keep it.
    await workspaceSql("UPDATE users SET password_digest = '' WHERE id = ?", member.user.id);
    await emailing(async () => {
      for (let n = 1; n <= PASSWORD_RESETS_PER_NETWORK; n++) expect((await askToConnect(member, { emailAddress: `person${n}@example.com` }, { ip: "203.0.113.71" })).status).toBe(202);
      await expectRefused(await askToConnect(member, { emailAddress: "katherine@example.com" }, { ip: "203.0.113.71" }), PASSWORD_RESETS_LIMITED, 429);
    });
    const [email] = await emailing(async () => void expect((await askToConnect(member, { emailAddress: "katherine@example.com" })).status).toBe(202));
    expect((await connectWith(member, "katherine@example.com", codeIn(email!))).status).toBe(200);
    expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: "4242", user_id: member.user.id }]);
  });

  it("works only with the address it was emailed to, as the code emailed last, for the person who asked for it, saying the same of each code that doesn't work", async () => {
    const { administrator, member } = await fromBefore();
    const site = fakeMemberful([katherine, dorothy]);
    const first = await connectionCodeFor(member);
    const code = await connectionCodeFor(member, "dorothy@example.com");
    const before = site.requests.length;
    for (const [emailAddress, tried] of [
      ["katherine@example.com", first],
      ["katherine@example.com", code],
      ["dorothy@example.com", first],
      ["dorothy@example.com", otherThan(code)],
    ]) {
      await expectWrongCode(await connectWith(member, emailAddress, tried));
    }
    await expectWrongCode(await connectWith(administrator, "dorothy@example.com", code));
    expect(site.requests).toHaveLength(before);
    expect((await connectWith(member, "dorothy@example.com", code)).status).toBe(200);
    expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: "4243", user_id: member.user.id }]);
  });

  it(`takes ${PASSWORD_RESET_CODE_TRIES} tries, then stops working`, async () => {
    const { member } = await fromBefore();
    fakeMemberful();
    const code = await connectionCodeFor(member);
    for (let n = 0; n < PASSWORD_RESET_CODE_TRIES; n++) await expectWrongCode(await connectWith(member, "katherine@example.com", otherThan(code)));
    await expectWrongCode(await connectWith(member, "katherine@example.com", code));
    expect(await count("identities")).toBe(0);
  });

  it("counts each try against sign-in's limit", async () => {
    const { member } = await fromBefore();
    fakeMemberful();
    const code = await connectionCodeFor(member);
    for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS; attempt++) expect((await connectWith(member, "nobody@example.com", code, { ip: "203.0.113.72" })).status).toBe(422);
    await expectRefused(await connectWith(member, "katherine@example.com", code, { ip: "203.0.113.72" }), SIGN_IN_LIMITED, 429);
    expect((await connectWith(member, "katherine@example.com", code)).status).toBe(200);
  });

  it("connects nothing once your password changes, as a new one forgets the code", async () => {
    const { member } = await fromBefore();
    fakeMemberful();
    const forgotten = await connectionCodeFor(member);
    const body = { name: katherine.fullName, emailAddress: katherine.email, bio: "", currentPassword: PASSWORD, password: "a whole new password" };
    const changed = await api("/api/users/me/profile", { method: "PATCH", headers: as(member), body: JSON.stringify(body) });
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(await count("memberful_connection_codes")).toBe(0);
    await expectWrongCode(await connectWith(member, "katherine@example.com", forgotten));

    // However it changes, a code asked for with the password from before connects nothing.
    const code = await connectionCodeFor(member, "katherine@example.com", "a whole new password");
    await workspaceSql("UPDATE users SET password_digest = 'another digest' WHERE id = ?", member.user.id);
    await expectRefused(await connectWith(member, "katherine@example.com", code), MEMBERFUL_SIGN_IN_PROBLEMS.refused);
    expect(await count("identities")).toBe(0);
  });

  it("connects nothing when the Memberful account is someone else's here, has no active membership, or Memberful stopped being members only, spending the code", async () => {
    const { administrator, member } = await fromBefore();
    const site = fakeMemberful([dorothy]);
    const dorothysId = (await signedInAs(await signInWith("dorothy@example.com", await codeFor("dorothy@example.com")))).id;
    const claimed = await connectionCodeFor(member, "dorothy@example.com");
    await expectRefused(await connectWith(member, "dorothy@example.com", claimed), MEMBERFUL_SIGN_IN_PROBLEMS.claimed);
    await expectWrongCode(await connectWith(member, "dorothy@example.com", claimed));

    site.members = [dorothy, { ...katherine, subscriptions: [{ active: false }] }];
    await expectRefused(await connectWith(member, "katherine@example.com", await connectionCodeFor(member)), MEMBERFUL_SIGN_IN_PROBLEMS.membership);

    site.members = [dorothy, katherine];
    const unneeded = await connectionCodeFor(member);
    await change(administrator, { settings: { memberfulSignIn: false } });
    await expectRefused(await connectWith(member, "katherine@example.com", unneeded), MEMBERFUL_SIGN_IN_PROBLEMS.unneeded);
    expect(await workspaceSql("SELECT subject, user_id FROM identities")).toEqual([{ subject: "4243", user_id: dorothysId }]);
    expect(await count("memberful_connection_codes")).toBe(0);
  });

  it("keeps the code working while Memberful can't say who has the address, and spends it once Memberful has no member with it", async () => {
    const { member } = await fromBefore();
    const site = fakeMemberful();
    const code = await connectionCodeFor(member);
    site.down = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expectRefused(await connectWith(member, "katherine@example.com", code), MEMBERFUL_CODE_UNCHECKED, 503);
    error.mockRestore();
    site.down = false;
    site.members = [];
    await expectRefused(await connectWith(member, "katherine@example.com", code), MEMBERFUL_CONNECTION_NO_MEMBER, 422);
    site.members = [katherine];
    await expectWrongCode(await connectWith(member, "katherine@example.com", code));
  });

  it("emails nothing to an address nobody at Memberful has, answering the same", async () => {
    const { member } = await fromBefore();
    const site = fakeMemberful();
    expect(await askedToConnect(member, "nobody@example.com")).toEqual([]);
    expect(askedAfter(site.requests)).toEqual(["schema", "nobody@example.com"]);
    expect(await count("memberful_connection_codes")).toBe(0);
    expect(await count("email_request_buckets")).toBe(0);
  });

  it(`caps unspent connection codes at ${EMAILS_PER_ADDRESS} an hour and forgives a slot once one is spent`, async () => {
    const { member } = await fromBefore();
    const site = fakeMemberful([{ ...katherine, subscriptions: [{ active: false }] }]);
    const sent = await emailing(async () => {
      for (let n = 0; n <= EMAILS_PER_ADDRESS; n++) {
        expect((await askToConnect(member, { currentPassword: PASSWORD, emailAddress: "katherine@example.com" })).status).toBe(202);
      }
    });
    expect(sent).toHaveLength(EMAILS_PER_ADDRESS);
    expect(await workspaceSql("SELECT kind, count FROM email_request_buckets")).toEqual([
      { kind: "memberful_connection_code", count: EMAILS_PER_ADDRESS },
    ]);

    // Spending the last code frees a slot even when Memberful refuses the connection for an inactive subscription.
    await expectRefused(await connectWith(member, "katherine@example.com", codeIn(sent.at(-1)!)), MEMBERFUL_SIGN_IN_PROBLEMS.membership);
    expect(await workspaceSql("SELECT kind, count FROM email_request_buckets")).toEqual([
      { kind: "memberful_connection_code", count: EMAILS_PER_ADDRESS - 1 },
    ]);

    // Once active, Katherine can request another connection code right away and connect.
    site.members = [katherine];
    const freshCode = await connectionCodeFor(member);
    expect((await connectWith(member, "katherine@example.com", freshCode)).status).toBe(200);
  });

  it("keeps a new hour's sends counted when someone spends a still-valid code from the previous hour", async () => {
    const { administrator, member } = await fromBefore();
    fakeMemberful();
    const code = await connectionCodeFor(member);
    const oldHour = new Date(Date.now() - 61 * 60_000).toISOString();
    await workspaceSql("UPDATE email_request_buckets SET counted_since = ?", oldHour);
    await workspaceSql("UPDATE memberful_connection_codes SET counted_since = ?", oldHour);
    // Connection codes are per person, so a second person's send starts a new hour without replacing the first code.
    expect(await askedToConnect(administrator, katherine.email!, ada.password)).toHaveLength(1);
    expect((await connectWith(member, katherine.email, code)).status).toBe(200);
    expect(await workspaceSql("SELECT count FROM email_request_buckets")).toEqual([{ count: 1 }]);
  });

  it("rolls back the connection code refund if deleting the code fails", async () => {
    const { member } = await fromBefore();
    fakeMemberful();
    const code = await connectionCodeFor(member);
    await workspaceSql("CREATE TRIGGER refuse_spend BEFORE DELETE ON memberful_connection_codes BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect((await connectWith(member, katherine.email, code)).status).toBe(500);
    expect(await workspaceSql("SELECT count FROM email_request_buckets")).toEqual([{ count: 1 }]);
    await workspaceSql("DROP TRIGGER refuse_spend");
    expect((await connectWith(member, katherine.email, code)).status).toBe(200);
    expect(await workspaceSql("SELECT count FROM email_request_buckets")).toEqual([{ count: 0 }]);
  });

  it("connects nothing with a code emailed for another Memberful site than the one Ember has the keys to now", async () => {
    const { member } = await fromBefore();
    fakeMemberful();
    const code = await connectionCodeFor(member);
    const elsewhere = await connectWith(member, "katherine@example.com", code, { keys: { ...KEYS, MEMBERFUL_URL: "https://another.memberful.com/" } });
    await expectRefused(elsewhere, MEMBERFUL_SIGN_IN_PROBLEMS.failed);
    expect(await count("identities")).toBe(0);
  });

  it("answers 401 without a session, 403 to a guest, while Memberful isn't members only, or without the API key, and 503 while Ember can't send email", async () => {
    const administrator = await setUp({ memberful: false });
    const member = await joinWithLink();
    const guest = await signIn("Visitor");
    await change(administrator, { settings: { memberfulJoin: true, memberfulSignIn: true } });
    const site = fakeMemberful();
    const asking = { currentPassword: PASSWORD, emailAddress: "katherine@example.com" };
    expect((await askToConnect(null, asking)).status).toBe(401);
    expect((await connectWith(null, "katherine@example.com", "12345678")).status).toBe(401);
    await expectRefused(await askToConnect(guest, asking), "Guests can't connect Memberful");
    await expectWrongCode(await connectWith(guest, "katherine@example.com", "12345678"));
    for (const [keys, off] of [
      [SIGN_IN_KEYS, MEMBERFUL_CONNECTION_CODES_OFF],
      [{}, MEMBERFUL_SIGN_IN_PROBLEMS.unavailable],
    ] as const) {
      await expectRefused(await askToConnect(member, asking, { keys }), off);
      await expectRefused(await connectWith(member, "katherine@example.com", "12345678", { keys }), off);
    }
    await withWorkspaceEnv({ EMAIL: undefined }, async () => expectRefused(await askToConnect(member, asking), CANT_EMAIL_CODES, 503));
    await change(administrator, { settings: { memberfulSignIn: false } });
    await expectRefused(await askToConnect(member, asking), MEMBERFUL_SIGN_IN_PROBLEMS.unneeded);
    expect(site.requests).toEqual([]);
    expect(await count("memberful_connection_codes")).toBe(0);
  });
});
