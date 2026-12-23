import { useEffect, useRef, useState } from "react";
import {
  domainsInWords,
  EMAIL_SIGN_UP_PATH,
  MAX_PASSWORD_LENGTH,
  MEMBERFUL_CONNECTED,
  MEMBERFUL_SIGN_IN_PROBLEMS,
  memberfulSignInPath,
  PASSWORD_RESET_PATH,
  PASSWORD_SIGN_IN_WAY,
  SIGN_IN_LIMITED,
  SIGN_IN_REJECTED,
  SIGN_IN_WAY_PARAM,
  SIGN_UP_PATH,
  signsUpOpenly,
  signsUpWithEmailDomain,
  withEmailAddress,
  type Me,
} from "@ember/protocol";
import { DEFAULT_SSO_NAME, SSO_CONNECTED, SSO_SIGN_IN_PROBLEMS, ssoSignInPath, type ElsewhereConnection } from "@ember/protocol/sso";
import { AuthAlternative } from "@/components/auth-alternative";
import { AUTH_FORM, AuthCard, AuthHeading, AuthPage, Problem, type SignedOutWorkspace } from "@/components/auth-page";
import { FIELD_INPUT, Field, PRIMARY_BUTTON, SubmitButton } from "@/components/field";
import { GuestSignIn } from "@/components/guest-sign-in";
import { keepMemberfulCodeAsked, MemberfulCodeEntry, memberfulCodeAskedOnArrival, MemberfulCodeRequest } from "@/components/memberful-code-sign-in";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTitle } from "@/hooks/use-title";
import { ApiError, signIn } from "@/lib/api";
import { forgetJoiningProblem, joiningProblemOnArrival } from "@/lib/joining";
import { forgetMemberfulOutcome, keepMemberfulMatch, memberfulMatchOnArrival, memberfulOutcomeOnArrival } from "@/lib/memberful";
import { returnPath } from "@/lib/return-path";
import { forgetSsoOutcome, ssoOutcomeOnArrival } from "@/lib/sso";

// The sign-in page. A refused sign-in shakes the card and says why at the top of the form, in place of a
// flash, keeping the email address and emptying the password. One that fails on Ember's side says so
// over the card, as when Ember can't be reached, keeping both. While Memberful is members only, the card
// offers signing in with Memberful instead, and the email and password form to those who ask for it:
// administrators, and members with an account from before, whose password then asks them to connect
// their Memberful account. Someone who signed in with Memberful first, and whose email address there is
// someone's here, is asked for the password on the form, which connects the two. Otherwise, while
// Memberful's members sign in with it, the card links to that under the form. While Ember can email
// Memberful's members a code to sign in with, the card asks for that itself, in place of sending them to
// Memberful's page, which it links to under its form. Single sign-on works the same way, named as the
// provider is: while it's the only way in, the card offers Sign in with it instead of the form, and
// otherwise links to it under the form. While anyone may sign up, it links to the page for that, and it
// says why a way to join that's off sent someone here. While Ember can send email, the form links to
// resetting a forgotten password with a code Ember emails.

/** What a Memberful or single sign-on sign-in that came back here says went wrong, as this page's address names it, if it does. */
function problemOnArrival(): { text: string; taken: "memberful" | "sso" | null } | null {
  const memberful = memberfulOutcomeOnArrival();
  if (memberful !== null && memberful !== MEMBERFUL_CONNECTED) return { text: MEMBERFUL_SIGN_IN_PROBLEMS[memberful], taken: memberful === "taken" ? "memberful" : null };
  const sso = ssoOutcomeOnArrival();
  if (sso !== null && sso !== SSO_CONNECTED) return { text: SSO_SIGN_IN_PROBLEMS[sso], taken: sso === "taken" ? "sso" : null };
  return null;
}

/** Whether this page's address asked to open on the email and password form (`?way=password`). */
function passwordWayOnArrival(): boolean {
  return new URLSearchParams(location.search).get(SIGN_IN_WAY_PARAM) === PASSWORD_SIGN_IN_WAY;
}

/** Takes `names` out of this page's address, keeping its history state, fragment and any other parameters. */
function forgetQueryParams(...names: string[]): void {
  const params = new URLSearchParams(location.search);
  let changed = false;
  for (const name of names) {
    if (!params.has(name)) continue;
    params.delete(name);
    changed = true;
  }
  if (!changed) return;
  const search = params.toString();
  history.replaceState(history.state, "", `${location.pathname}${search ? `?${search}` : ""}${location.hash}`);
}

/**
 * The answers that refuse a sign-in, each for a reason the person can act on: a wrong email address or
 * password, a way to sign in other than a password, or too many tries.
 */
const REFUSALS = new Set([401, 403, 429]);

/** What a sign-in that failed on Ember's side says, the password typed being as likely right as not. */
const SIGN_IN_FAILED = "Ember couldn't sign you in just now. Please try again.";

/** What the link to sign in with single sign-on asks, apart from Memberful's "Member?", which can be beside it. */
const SSO_QUESTION = "Use single sign-on?";

/** Where to connect your account elsewhere, once your password has checked out but you have yet to connect one, and what that elsewhere is called. */
interface Connection {
  memberful: boolean;
  url: string;
  name: string;
}

/** Where `answer` says to connect an account elsewhere: Memberful's, the provider's, called `ssoName`, or both. */
const connectionsOf = (answer: ElsewhereConnection, ssoName: string): Connection[] => [
  ...("memberfulConnection" in answer ? [{ memberful: true, url: answer.memberfulConnection, name: "Memberful" }] : []),
  ...("ssoConnection" in answer ? [{ memberful: false, url: answer.ssoConnection, name: ssoName }] : []),
];

/**
 * What the card asks for: an email address and password, the address a Memberful account has for a code
 * Ember emails it, or nothing, offering Sign in with single sign-on or Memberful instead.
 */
type Way = "password" | "code" | "elsewhere";

/**
 * Signs in with an email address and password, or with Memberful while its members sign in with it, or
 * with single sign-on while it's offered, or with just a name when the workspace allows it, or, while
 * Memberful is members only, or single sign-on the only way in, with that, or with either while both
 * are, or a password for administrators, which asks anyone else to connect their account there until
 * they have. Memberful's members sign in on the card with a code Ember emails them while it can.
 */
export function SignInPage({ workspace, onSignedIn }: { workspace: SignedOutWorkspace; onSignedIn: (me: Me) => void }) {
  const { memberfulSignIn: membersOnly, ssoSignIn: ssoOnly } = workspace.account;
  const ssoName = workspace.signInWithSso ?? DEFAULT_SSO_NAME;
  // While both are the only ways in, Memberful's link goes beside single sign-on's, unless it signs nobody in, as without its site's keys.
  const eitherOnly = membersOnly && ssoOnly && workspace.signInWithMemberful;
  const codes = workspace.memberfulCodes;
  // What the card asks for in place of a password while Memberful or single sign-on is the only way in: a code, while Memberful alone is and Ember emails them.
  const away: Way = membersOnly && !ssoOnly && codes ? "code" : "elsewhere";
  const [arrival] = useState(problemOnArrival);
  const [addressOnArrival] = useState(() => new URLSearchParams(location.search).get("email_address") ?? "");
  /** What the card said as it asked for the password that connects Memberful, if the browser loaded it again since. */
  const [match] = useState(() => (arrival ? null : memberfulMatchOnArrival()));
  const [asGuest, setAsGuest] = useState(false);
  /** The address Ember was asked to email a code to, which the card then asks for, or null to ask for an address. */
  const [codeAsked, setCodeAsked] = useState(() => (codes && !arrival?.taken && !match ? memberfulCodeAskedOnArrival() : null));
  // The card asks for a code Ember was asked to email still, and someone whose email address elsewhere is someone's here, or whose link asked for it, for a password.
  const [way, setWay] = useState<Way>(() =>
    codeAsked !== null ? "code" : !(membersOnly || ssoOnly) || arrival?.taken || match || passwordWayOnArrival() ? "password" : away,
  );
  const [emailAddress, setEmailAddress] = useState(() => codeAsked ?? match?.emailAddress ?? addressOnArrival);
  const [busy, setBusy] = useState(false);
  const [shaking, setShaking] = useState(false);
  const [problem, setProblem] = useState<string | null>(() => (arrival && !arrival.taken ? arrival.text : joiningProblemOnArrival()));
  const [refusal, setRefusal] = useState<string | null>(() => (arrival?.taken === "sso" ? arrival.text : null));
  // A valid code or Memberful return can require a password, which connects the two, without anything having gone wrong.
  const [confirmation, setConfirmation] = useState<string | null>(() => (arrival?.taken === "memberful" ? arrival.text : (match?.text ?? null)));
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const connectingMemberful = connections?.length === 1 && connections[0]?.memberful;
  const passwordInput = useRef<HTMLInputElement>(null);

  useTitle("Sign in");
  useEffect(() => {
    forgetMemberfulOutcome();
    forgetSsoOutcome();
    forgetJoiningProblem();
    if (arrival?.taken && memberfulCodeAskedOnArrival() !== null) keepMemberfulCodeAsked(null);
    if (arrival?.taken === "memberful") keepMemberfulMatch({ emailAddress: addressOnArrival, text: arrival.text });
    forgetQueryParams(...(arrival?.taken ? [SIGN_IN_WAY_PARAM, "email_address"] : [SIGN_IN_WAY_PARAM]));
  }, [arrival, addressOnArrival]);

  function connect(asked: Connection[]) {
    setBusy(false);
    setConnections(asked);
  }

  /** Asks for the code Ember was asked to email to `address`, or for an address again with null. */
  function changeCodeAsked(address: string | null) {
    keepMemberfulCodeAsked(address);
    setCodeAsked(address);
    // The field may have changed while the ask was on its way; asking again and the password form go on from the address asked for.
    if (address !== null) setEmailAddress(address);
  }

  /** Says the password for `address` connects Memberful, as `text` puts it, on a reload too, once a right code asks for one. */
  function askToConnect(address: string, text: string) {
    keepMemberfulMatch({ emailAddress: address, text });
    setConfirmation(text);
  }

  /** Forgets that the password would connect Memberful, as when it's for another address. */
  function forgetConnecting() {
    if (confirmation === null) return;
    keepMemberfulMatch(null);
    setConfirmation(null);
  }

  /** Asks for `next` in place of what the card asks for now, forgetting what went wrong on the last try. */
  function switchTo(next: Way) {
    setProblem(null);
    setRefusal(null);
    forgetConnecting();
    setWay(next);
  }

  async function submit() {
    setBusy(true);
    setProblem(null);
    setRefusal(null);
    try {
      // Connecting Memberful, or single sign-on, comes back to the page this tab was sent here from, signed in.
      const answer = await signIn({
        emailAddress,
        password: passwordInput.current?.value ?? "",
        returnTo: returnPath() ?? undefined,
        // While the card says the password connects the Memberful account this browser just signed in to.
        ...(confirmation !== null && { connectMemberful: true }),
      });
      if ("memberfulConnection" in answer || "ssoConnection" in answer) return connect(connectionsOf(answer, ssoName));
      if (confirmation !== null) keepMemberfulMatch(null);
      onSignedIn(answer);
    } catch (error) {
      setBusy(false);
      if (!(error instanceof ApiError)) return setProblem("Couldn't reach Ember. Check your connection and try again.");
      if (!REFUSALS.has(error.status)) return setProblem(SIGN_IN_FAILED);
      if (passwordInput.current) passwordInput.current.value = "";
      // A member whose password is right, and who has connected Memberful or single sign-on, hears that they sign in with it.
      setRefusal(error.status === 403 ? error.message : error.status === 429 ? SIGN_IN_LIMITED : SIGN_IN_REJECTED);
      setShaking(true);
      passwordInput.current?.focus();
    }
  }

  // The links to the other ways in. Memberful's goes to the card's own form while Ember emails codes, and
  // else to Memberful's page, which, as single sign-on's does, opens the page this tab was sent here from
  // once it's signed in.
  const memberfulLink = confirmation && codes ? (
    <AuthAlternative
      question="Wrong account?"
      action="Use a different email"
      onClick={() => {
        setEmailAddress("");
        switchTo("code");
      }}
      disabled={busy}
    />
  ) : codes ? (
    <AuthAlternative question="Member?" action="Sign in with Memberful" onClick={() => switchTo("code")} disabled={busy} />
  ) : (
    <AuthAlternative question="Member?" action="Sign in with Memberful" href={memberfulSignInPath(returnPath())} />
  );
  const restrictedLink = away === "code" ? memberfulLink : (
    <AuthAlternative
      question={eitherOnly ? "No password?" : ssoOnly ? SSO_QUESTION : "Member?"}
      action={eitherOnly ? `Sign in with ${ssoName} or Memberful` : `Sign in with ${ssoOnly ? ssoName : "Memberful"}`}
      onClick={() => switchTo(away)}
      disabled={busy}
    />
  );
  const ssoLink = <AuthAlternative question={SSO_QUESTION} action={`Sign in with ${ssoName}`} href={ssoSignInPath(returnPath())} />;
  const passwordLink = <AuthAlternative question="Have a password?" action="Sign in with a password" onClick={() => switchTo("password")} disabled={busy} />;
  const refused = () => setShaking(true);

  return (
    <AuthPage workspace={workspace}>
      {problem && <Problem>{problem}</Problem>}
      <AuthCard onAnimationEnd={(event) => event.target === event.currentTarget && setShaking(false)} className={shaking ? "motion-safe:animate-shake" : undefined}>
        {connections !== null && connections[0] !== undefined ? (
          <>
            <AuthHeading title={connectingMemberful ? "Connect Memberful" : `Sign in to ${workspace.account.name}`} logo={workspace.account.logo}>
              {connections.length > 1
                ? `This workspace now uses ${connections.map(({ name }) => name).join(" and ")}. Connect your account at either to keep signing in.`
                : connectingMemberful
                  ? `Your Ember password worked. Connect your Memberful account to finish signing in to ${workspace.account.name}.`
                  : `This workspace now uses ${connections[0].name}. Connect your ${connections[0].name} account to keep signing in.`}
            </AuthHeading>
            <Button asChild className={PRIMARY_BUTTON}>
              <a href={connections[0].url}>Connect {connections[0].name}</a>
            </Button>
            {connections.slice(1).map(({ url, name }) => (
              <AuthAlternative key={name} question="Or" action={`Connect ${name}`} href={url} />
            ))}
            <AuthAlternative
              question=""
              action="Cancel sign-in"
              onClick={() => {
                setConnections(null);
                switchTo(membersOnly || ssoOnly ? away : "password");
              }}
            />
          </>
        ) : asGuest ? (
          <GuestSignIn logo={workspace.account.logo} onSignedIn={onSignedIn} onUsePassword={() => setAsGuest(false)} />
        ) : way === "code" && codeAsked !== null ? (
          <MemberfulCodeEntry
            logo={workspace.account.logo}
            emailAddress={codeAsked}
            onSignedIn={onSignedIn}
            onAskAgain={() => changeCodeAsked(null)}
            onTaken={() => {
              changeCodeAsked(null);
              switchTo("password");
              askToConnect(codeAsked, "Your code worked. An account here already uses this email. Enter your Ember password once to connect Memberful to it.");
            }}
            onBusy={setBusy}
            onProblem={setProblem}
            onRefused={refused}
          />
        ) : (
          <>
            <AuthHeading title={`Sign in to ${workspace.account.name}`} logo={workspace.account.logo}>
              {confirmation ? (
                <span id="confirm-account" role="status">{confirmation}</span>
              ) : way === "code" ? "Use the email address on your Memberful account." : "Welcome back. Pick up the conversation."}
            </AuthHeading>
            {way === "password" ? (
              <form
                className={AUTH_FORM}
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit();
                }}
              >
                {refusal && (
                  <p id="sign-in-error" role="alert" className="rounded-[8px] border border-auth-error-border bg-auth-error-background px-3.5 py-3 text-[14px] leading-normal text-auth-error">
                    {refusal}
                  </p>
                )}
                <Field id="email_address" label="Email address" translation="email_address">
                  <Input
                    id="email_address"
                    type="email"
                    required
                    autoFocus={emailAddress === ""}
                    autoComplete="username"
                    placeholder="Enter your email address"
                    value={emailAddress}
                    onChange={(event) => {
                      forgetConnecting();
                      setEmailAddress(event.target.value);
                    }}
                    className={FIELD_INPUT}
                  />
                </Field>
                <Field id="password" label={confirmation ? "Ember password" : "Password"} translation="password">
                  {/* Uncontrolled, so what's typed never reaches its `value` attribute, where custom CSS could read it. */}
                  <Input
                    ref={passwordInput}
                    id="password"
                    type="password"
                    aria-describedby={confirmation ? "confirm-account" : undefined}
                    required
                    autoFocus={emailAddress !== ""}
                    autoComplete="current-password"
                    placeholder="Enter your password"
                    maxLength={MAX_PASSWORD_LENGTH}
                    className={FIELD_INPUT}
                  />
                </Field>
                <SubmitButton disabled={busy}>Sign in</SubmitButton>
              </form>
            ) : way === "code" ? (
              <MemberfulCodeRequest
                siteKey={workspace.turnstileSiteKey}
                emailAddress={emailAddress}
                onChange={setEmailAddress}
                onAsked={changeCodeAsked}
                onBusy={setBusy}
                onProblem={setProblem}
                onRefused={refused}
              />
            ) : (
              <Button asChild className={PRIMARY_BUTTON}>
                {/* The Worker opens the page this tab was sent here from once it's signed in. The tab keeps it too, for a try that fails. */}
                {ssoOnly ? (
                  <a href={ssoSignInPath(returnPath())}>Sign in with {ssoName}</a>
                ) : (
                  <a href={memberfulSignInPath(returnPath())}>Sign in with Memberful</a>
                )}
              </Button>
            )}
            {way === "password" && workspace.passwordResetCodes && (
              <AuthAlternative question="Forgot your password?" action="Reset it" href={withEmailAddress(PASSWORD_RESET_PATH, emailAddress)} />
            )}
            {way === "code" && <AuthAlternative question="Prefer Memberful's page?" action="Continue with Memberful" href={memberfulSignInPath(returnPath())} />}
            {membersOnly || ssoOnly ? (
              way === "password" ? restrictedLink : (
                <>
                  {/* While either signs people in, single sign-on's button comes first and Memberful's link here, and Memberful's form first and single sign-on's link here. */}
                  {way === "elsewhere" && eitherOnly && memberfulLink}
                  {way === "code" && ssoOnly && ssoLink}
                  {passwordLink}
                </>
              )
            ) : (
              <>
                {way === "password" && workspace.signInWithMemberful && memberfulLink}
                {workspace.signInWithSso !== null && ssoLink}
                {way === "code" && passwordLink}
              </>
            )}
            {signsUpOpenly(workspace.account) ? (
              <AuthAlternative question="New here?" action="Create an account" href={SIGN_UP_PATH} />
            ) : (
              // Open lets anyone in, addresses at the email domains too, so this is for when it's off.
              signsUpWithEmailDomain(workspace.account) && (
                <AuthAlternative question={`Have an address at ${domainsInWords(workspace.account.emailDomains)}?`} action="Join with it" href={EMAIL_SIGN_UP_PATH} />
              )
            )}
            {workspace.guestSignIn && <AuthAlternative question="No account?" action="Join with just a name" onClick={() => setAsGuest(true)} disabled={busy} />}
          </>
        )}
      </AuthCard>
    </AuthPage>
  );
}
