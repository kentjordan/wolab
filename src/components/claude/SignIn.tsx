// The sign-in screen of Claude Code. It fills the Claude panel while nobody is
// signed in, takes the message box's place below an open conversation, and
// opens as a dialog from anywhere else.
import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { APP_NAME } from "../../lib/app";
import { useStore } from "../../lib/store";
import { authStore, cancelSignIn, checkSignIn, planLabel, submitSignInCode, type SignInAttempt, type SignInMethod } from "../../state/auth";
import { closeSignIn, startSignIn } from "../../state/claude";
import { notify } from "../../state/ui";
import { ChevronRight, LoaderCircle, X } from "../icons";
import { ClaudeMark } from "./ClaudeMark";

const METHODS: { id: SignInMethod; title: string; hint: string }[] = [
  { id: "claudeai", title: "Claude account", hint: "Pro, Max, Team or Enterprise plan" },
  { id: "console", title: "Anthropic Console account", hint: "Billed by what you use" },
];

export function SignIn({ place }: { place: "panel" | "below" | "dialog" }) {
  const attempt = useStore(authStore, (s) => s.attempt);
  return (
    <div className={`sign-in-area in-${place}`}>
      <section className="sign-in" aria-label="Sign in to Claude Code">
        {attempt ? <WaitForBrowser attempt={attempt} /> : <ChooseAccount />}
      </section>
    </div>
  );
}

function ChooseAccount() {
  const error = useStore(authStore, (s) => s.error);
  const account = useStore(authStore, (s) => s.account);
  const [checking, setChecking] = useState(false);
  const checkAgain = () => {
    setChecking(true);
    void checkSignIn().finally(() => setChecking(false));
  };
  return (
    <>
      <div className="sign-in-head">
        <ClaudeMark size={30} />
        <h2>{account ? "Switch account" : "Sign in to Claude Code"}</h2>
        <p>
          {account
            ? `Claude Code uses ${account.email ?? planLabel(account)} now. Another account takes its place, also in the terminal.`
            : "Claude Code works with your Anthropic account. You sign in on Anthropic's website."}
        </p>
      </div>
      {error && (
        <div className="sign-in-problem" role="alert">
          {error}
        </div>
      )}
      <div className="sign-in-methods">
        {METHODS.map((m) => (
          <button key={m.id} className="sign-in-method" onClick={() => void startSignIn(m.id)}>
            <span>
              <b>{m.title}</b>
              <span>{m.hint}</span>
            </span>
            <ChevronRight size={15} />
          </button>
        ))}
      </div>
      {!account && (
        <div className="sign-in-foot">
          Already signed in from the terminal?{" "}
          <button className="link-btn" onClick={checkAgain} disabled={checking}>
            {checking ? "Checking…" : "Check again"}
          </button>
        </div>
      )}
    </>
  );
}

function WaitForBrowser({ attempt }: { attempt: SignInAttempt }) {
  const { url, problem, checking } = attempt;
  const [code, setCode] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  // Another code is wanted: mark the refused one so that pasting replaces it.
  useEffect(() => {
    if (problem) inputRef.current?.select();
  }, [problem]);

  const copy = () => {
    if (url) void navigator.clipboard.writeText(url).then(() => notify("success", "Link copied"));
  };
  return (
    <>
      <div className="sign-in-head">
        <LoaderCircle size={26} className="spin" />
        <h2>Continue in your browser</h2>
        <p>Sign in on the page that opened. {APP_NAME} goes on by itself when you are done.</p>
      </div>
      <div className="sign-in-links">
        <span>No page?</span>
        <button className="btn small" disabled={!url} onClick={() => url && void openUrl(url)}>
          Open it
        </button>
        <button className="btn small" disabled={!url} onClick={copy}>
          Copy link
        </button>
      </div>
      <form
        className="sign-in-code"
        onSubmit={(e) => {
          e.preventDefault();
          void submitSignInCode(code);
        }}
      >
        <label htmlFor="sign-in-code">If the page shows a code, paste it here</label>
        <div>
          <input id="sign-in-code" ref={inputRef} className="text-input" value={code} spellCheck={false} autoComplete="off" onChange={(e) => setCode(e.target.value)} />
          <button className="btn primary" type="submit" disabled={!code.trim() || checking}>
            {checking && <LoaderCircle size={13} className="spin" />} Continue
          </button>
        </div>
        {problem && (
          <div className="sign-in-problem" role="alert">
            {problem}
          </div>
        )}
      </form>
      <button className="btn ghost sign-in-cancel" onClick={cancelSignIn}>
        Cancel
      </button>
    </>
  );
}

export function SignInDialog() {
  const open = useStore(authStore, (s) => s.dialog);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) ref.current?.focus();
  }, [open]);
  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      // A click that only brings the window back from the browser must not cancel.
      onMouseDown={(e) => e.target === e.currentTarget && !authStore.get().attempt && closeSignIn()}
    >
      <div
        ref={ref}
        className="modal sign-in-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Sign in to Claude Code"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          closeSignIn();
        }}
      >
        <button className="icon-btn sign-in-close" title="Close (Esc)" aria-label="Close" onClick={closeSignIn}>
          <X size={15} />
        </button>
        <SignIn place="dialog" />
      </div>
    </div>
  );
}
