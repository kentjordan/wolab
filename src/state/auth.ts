// Signing in to Claude Code.
//
// wolab runs Claude Code's own `claude auth` commands: the user signs in on
// Anthropic's page in their browser and Claude Code keeps the credentials, the
// same ones it uses in the terminal. wolab never sees them.
import { Channel, errorMessage, ipc, type ClaudeAuthAction, type ClaudeEvent } from "../lib/ipc";
import { createStore } from "../lib/store";

/** With a Claude subscription, or with the Anthropic Console (billed by use). */
export type SignInMethod = "claudeai" | "console";

export interface Account {
  /** As Claude Code reports it: "claude.ai", "api_key", "api_key_helper", "oauth_token" or "third_party". */
  method: string;
  provider: string | null;
  /** Where an API key comes from. */
  keySource: string | null;
  email: string | null;
  organization: string | null;
  plan: string | null;
}

export interface SignInAttempt {
  method: SignInMethod;
  /** The page to sign in on; Claude Code opens it in the browser itself. */
  url: string | null;
  /** What is wrong with the code that was pasted. */
  problem: string | null;
  /** A pasted code is being checked. */
  checking: boolean;
}

interface AuthState {
  /** Null until it is known. Nothing waits for that. */
  signedIn: boolean | null;
  account: Account | null;
  /** The sign-in that is waiting for the browser. */
  attempt: SignInAttempt | null;
  /** Why the last sign-in failed. */
  error: string | null;
  /** Progress of the first start, which installs the SDK. */
  setup: string | null;
  /** The sign-in screen is open as a dialog. */
  dialog: boolean;
  /** Counts sign-ins and sign-outs made here. Sessions only read the credentials when they start. */
  changes: number;
}

export const authStore = createStore<AuthState>({
  signedIn: null,
  account: null,
  attempt: null,
  error: null,
  setup: null,
  dialog: false,
  changes: 0,
});

interface AuthMessage {
  type: string;
  [key: string]: unknown;
}

/** Run a `claude auth` command. `done` settles when it has ended. */
function run(action: ClaudeAuthAction, onMessage: (msg: AuthMessage) => void): { id: Promise<string>; done: Promise<void> } {
  const channel = new Channel<ClaudeEvent>();
  const errors: string[] = [];
  let failure: string | null = null;
  const ended = new Promise<void>((resolve, reject) => {
    channel.onmessage = (ev) => {
      if (ev.type === "stdout") {
        let msg: AuthMessage;
        try {
          msg = JSON.parse(ev.line);
        } catch {
          return;
        }
        if (msg.type === "bridge_error") failure = String(msg.message);
        else onMessage(msg);
      } else if (ev.type === "stderr") {
        errors.push(ev.line);
        // The first start of all installs the SDK.
        if (/^\s*(Installed|Prepared|Downloading|Resolved|Building)/.test(ev.line)) authStore.set({ setup: ev.line.trim() });
      } else {
        if (authStore.get().setup) authStore.set({ setup: null });
        if (failure || ev.code) reject(new Error(failure ?? (errors.slice(-3).join("\n") || "Claude Code could not be started.")));
        else resolve();
      }
    };
  });
  const id = ipc.claudeAuth(action, channel);
  const done = id.then(() => ended);
  done.catch(() => undefined);
  return { id, done };
}

function applyStatus(msg: AuthMessage) {
  const text = (key: string) => (typeof msg[key] === "string" && msg[key] ? (msg[key] as string) : null);
  const signedIn = msg.signed_in === true;
  authStore.set({
    signedIn,
    account: signedIn
      ? {
          method: text("method") ?? "",
          provider: text("provider"),
          keySource: text("key_source"),
          email: text("email"),
          organization: text("organization"),
          plan: text("plan"),
        }
      : null,
  });
}

let checking: Promise<void> | null = null;

/** Ask Claude Code whether somebody is signed in. If it can't say, nothing changes. */
export async function checkSignIn(): Promise<boolean | null> {
  checking ??= run("status", (msg) => msg.type === "auth_status" && applyStatus(msg))
    .done.catch((err) => console.warn("Could not check the Claude Code sign-in:", errorMessage(err)))
    .finally(() => (checking = null));
  await checking;
  return authStore.get().signedIn;
}

let current: { id: Promise<string> } | null = null;

/** Sign in through the browser. Resolves when that is done, failed (`error` says why) or was cancelled. */
export async function signIn(method: SignInMethod): Promise<boolean> {
  cancelSignIn();
  authStore.set({ attempt: { method, url: null, problem: null, checking: false }, error: null });
  let failure: string | null = "The sign-in was not completed.";
  const update = (patch: Partial<SignInAttempt>) => {
    if (current === command) authStore.set((s) => (s.attempt ? { attempt: { ...s.attempt, ...patch } } : {}));
  };
  const command = run(`login-${method}`, (msg) => {
    if (msg.type === "auth_page") update({ url: String(msg.url) });
    else if (msg.type === "auth_notice") update({ problem: String(msg.text), checking: false });
    else if (msg.type === "auth_result") failure = msg.ok ? null : String(msg.message);
    else if (msg.type === "auth_status") applyStatus(msg);
  });
  current = command;
  try {
    await command.done;
  } catch (err) {
    // It may have failed only after signing in, while asking for the account.
    if (failure) failure = errorMessage(err);
  }
  if (current !== command) return false;
  current = null;
  authStore.set((s) => ({ attempt: null, error: failure, changes: s.changes + (failure ? 0 : 1) }));
  if (!failure && !authStore.get().signedIn) await checkSignIn();
  return !failure;
}

/** Pass on the code the sign-in page shows when it can't reach Claude Code by itself. */
export async function submitSignInCode(code: string) {
  const command = current;
  if (!command || !code.trim()) return;
  authStore.set((s) => (s.attempt ? { attempt: { ...s.attempt, problem: null, checking: true } } : {}));
  try {
    await ipc.claudeSend(await command.id, { type: "auth_code", code });
  } catch (err) {
    if (current === command) authStore.set((s) => (s.attempt ? { attempt: { ...s.attempt, problem: errorMessage(err), checking: false } } : {}));
  }
}

export function cancelSignIn() {
  const command = current;
  current = null;
  if (authStore.get().attempt || authStore.get().error) authStore.set({ attempt: null, error: null });
  void command?.id.then((id) => ipc.claudeStop(id)).catch(() => undefined);
}

/** Remove Claude Code's stored credentials. Throws when that fails. */
export async function removeSignIn() {
  cancelSignIn();
  let failure: string | null = null;
  await run("logout", (msg) => {
    if (msg.type === "auth_result" && !msg.ok) failure = String(msg.message);
    else if (msg.type === "auth_status") applyStatus(msg);
  }).done;
  if (failure) throw new Error(failure);
  authStore.set((s) => ({ changes: s.changes + 1 }));
}

/** Whether Claude Code keeps these credentials, so that signing out removes them. */
export function canSignOut(account: Account | null): boolean {
  return account?.method === "claude.ai" || (account?.method === "api_key" && account.keySource === "/login managed key");
}

const PROVIDERS: Record<string, string> = { bedrock: "Amazon Bedrock", vertex: "Google Vertex AI", foundry: "Microsoft Foundry" };

/** What Claude Code is signed in with, e.g. "Claude Max". */
export function planLabel(account: Account): string {
  switch (account.method) {
    case "claude.ai":
      return account.plan ? `Claude ${account.plan[0].toUpperCase()}${account.plan.slice(1)}` : "Claude account";
    case "third_party":
      return PROVIDERS[account.provider ?? ""] ?? account.provider ?? "Another provider";
    case "api_key":
      return account.keySource === "/login managed key" ? "Anthropic Console" : `API key${account.keySource ? ` from ${account.keySource}` : ""}`;
    case "api_key_helper":
      return "API key from your settings";
    case "oauth_token":
      return "Access token from the environment";
    default:
      return "Signed in";
  }
}
