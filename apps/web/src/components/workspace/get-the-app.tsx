import { useEffect, useId, useState } from "react";
import appIconDark from "@/components/icons/brand/app-icon-dark.svg?no-inline";
import appIconLight from "@/components/icons/brand/app-icon-light.svg?no-inline";
import { Copy, Xmark } from "@/components/icons/iconoir";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/hooks/use-account";
import { useMediaQuery } from "@/hooks/use-media-query";
import { copyWithSuccess } from "@/lib/clipboard";
import { canUseMacApp, MAC_APP, macChip, type MacChip } from "@/lib/mac-app";

// Ember for Mac, offered under the conversations to someone using Ember in a browser on a Mac, in the
// project's owner's pick of five designs (2026-12-22), until they dismiss it or get the app.

/** Where this browser remembers that it's done with the offer, in every tab and whoever signs in. */
const DONE = "ember:get-the-app";

function isDone(): boolean {
  try {
    return localStorage.getItem(DONE) !== null;
  } catch {
    return false;
  }
}

function rememberDone() {
  try {
    localStorage.setItem(DONE, "1");
  } catch {
    // Storage can be refused, and then it's offered again the next time Ember opens.
  }
}

/** What the card shows: the offer, then, in the tab they get the app from, the address it asks for as it first opens. */
type Showing = "offer" | "address" | null;

/** Get the App, at the foot of the conversations beside the page, where the Mac app could take the browser's place. */
export function GetTheApp({ workspaceName }: { workspaceName: string }) {
  const [showing, setShowing] = useState<Showing>(() => (canUseMacApp() && !isDone() ? "offer" : null));
  // Installed from the browser, Ember is in the Dock already.
  const installed = useMediaQuery("(display-mode: standalone)");
  useEffect(() => {
    // Another tab is done with it.
    const heard = ({ key }: StorageEvent) => {
      if (key === DONE) setShowing((showing) => (showing === "offer" ? null : showing));
    };
    window.addEventListener("storage", heard);
    return () => window.removeEventListener("storage", heard);
  }, []);
  if (showing === null || installed) return null;

  const finish = (next: Showing) => {
    rememberDone();
    setShowing(next);
  };
  return <MacAppCard workspaceName={workspaceName} getting={showing === "address"} onGet={() => finish("address")} onDismiss={() => finish(null)} />;
}

interface CardProps {
  workspaceName: string;
  /** Whether the app is on its way. */
  getting: boolean;
  onGet: () => void;
  onDismiss: () => void;
}

/** The card, a piece of the page lying on the frame, with the app's icon in Ember's own appearance. */
function MacAppCard({ workspaceName, getting, onGet, onDismiss }: CardProps) {
  const id = useId();
  const [chip, setChip] = useState<MacChip | null>(null);
  // An answer that comes once they've got the app is too late: they got Apple silicon's, so Intel's still has to be offered.
  useEffect(() => {
    if (getting) return;
    let current = true;
    void macChip().then((chip) => current && setChip(chip));
    return () => {
      current = false;
    };
  }, [getting]);
  return (
    <section
      aria-labelledby={`${id}-name`}
      data-off-frame
      className="relative m-2 flex-none rounded-[12px] bg-background p-3 text-foreground shadow-[0_0_0_0.5px_var(--color-off-frame-edge),0_1px_2px_var(--color-dialog-shadow-faint),0_6px_14px_-8px_var(--color-off-frame-shadow)]"
    >
      <div className="flex gap-2.5">
        <span className="size-10 flex-none overflow-hidden rounded-[9px] shadow-[0_0_0_0.5px_var(--color-off-frame-edge),0_1px_2px_var(--color-off-frame-shadow)]">
          <img src={appIconLight} alt="" className="size-full dark:hidden" />
          <img src={appIconDark} alt="" className="hidden size-full dark:block" />
        </span>
        <div className="min-w-0">
          <h3 id={`${id}-name`} className="pe-5 text-[15px] leading-5 font-bold tracking-normal">
            Ember for Mac
          </h3>
          <p id={`${id}-about`} className="mt-px text-[13px] leading-[18px] text-balance wrap-anywhere text-muted-foreground">
            {getting ? "When Ember opens, enter this address." : `${workspaceName} in your Dock, with notifications of its own.`}
          </p>
        </div>
      </div>
      {getting ? (
        <ServerAddress describedBy={`${id}-about`} intelToo={chip === null} />
      ) : (
        // The server's address is nobody else's to hear, so the downloads aren't told where the link was.
        <Button asChild size="sm" className="mt-2.5 w-full font-bold">
          <a href={MAC_APP[chip ?? "apple"]} rel="noreferrer" onClick={onGet}>
            Get the App
          </a>
        </Button>
      )}
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="absolute end-1.5 top-1.5 grid size-7 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
      >
        <Xmark className="size-[18px]" />
      </button>
    </section>
  );
}

/**
 * This server's address, to copy into the app, which takes focus from the link it replaces, and with
 * `intelToo`, the app for the other chip, for a browser that hadn't said which chip this Mac has.
 */
function ServerAddress({ describedBy, intelToo }: { describedBy: string; intelToo: boolean }) {
  const { customDomain } = useAccount();
  const host = customDomain ?? location.host;
  // Copied whole, as a browser's address bar does, since the app takes a host alone on this computer for http.
  const address = `${location.protocol}//${host}`;
  return (
    <>
      <button
        type="button"
        autoFocus
        title="Copy"
        aria-label={`Copy ${host}`}
        aria-describedby={describedBy}
        onClick={(event) => void copyWithSuccess(event.currentTarget, address)}
        className="mt-2.5 flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-1 text-start leading-[22px] font-bold hover:bg-hover"
      >
        <span className="min-w-0 wrap-anywhere">{host}</span>
        <Copy className="size-4 flex-none" />
      </button>
      {intelToo && (
        <a href={MAC_APP.intel} rel="noreferrer" className="mt-2 inline-block text-[13px] leading-[18px] text-muted-foreground underline underline-offset-2 hover:text-foreground">
          Intel Mac? Get this one instead
        </a>
      )}
    </>
  );
}
