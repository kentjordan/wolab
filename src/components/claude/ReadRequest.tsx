// Claude asks to read files, usually outside the project. It often asks for
// several at a time, so they are answered together.
import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { alwaysLabel, foldersToRead } from "../../lib/claudeTools";
import { basename, dirname } from "../../lib/paths";
import type { Decision, PermissionItem } from "../../state/claude";
import { Check, Folder, X } from "../icons";
import { focusComposer, mayTakeFocus } from "./focus";
import { useRel, useRespond } from "./scope";

const and = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);
const unique = (list: string[]) => [...new Set(list)];

interface Props {
  requests: PermissionItem[];
  /** In the panel, instead of the message box. */
  docked?: boolean;
  /** The files are not listed above. */
  named?: boolean;
}

export function ReadRequest({ requests, docked, named }: Props) {
  const rel = useRel();
  const respond = useRespond();
  const ref = useRef<HTMLDivElement>(null);
  const shownAt = useRef(0);
  const count = requests.length;
  const files = requests.map((r) => String(r.input.file_path ?? ""));
  const folders = unique(files.map(dirname)).map((f) => (rel(f) === "." ? "the project folder" : rel(f)));
  const names = files.map(basename);

  const title = `Allow Claude to read ${count === 1 ? names[0] : `${count} files`}?`;
  const place =
    named && count > 1
      ? folders.length === 1
        ? `${and(names)} in ${folders[0]}`
        : and(files.map(rel))
      : `${count === 1 ? "It is" : folders.length > 1 ? "They are" : count === 2 ? "Both are" : "All are"} in ${and(folders)}`;
  const these = count === 1 ? "this file" : count === 2 ? "these two files" : `these ${count} files`;

  // What Claude Code offers to remember: usually the folders of the files.
  const offers = requests.map((r) => foldersToRead(r.suggestions));
  const open = unique(offers.flatMap((o) => o ?? []));
  const always = offers.every((o) => o?.length)
    ? {
        label: `Allow the ${and(open.map(basename))} folder${open.length === 1 ? "" : "s"} this session`,
        text: `Claude reads anything in ${open.length === 1 ? "this folder" : "these folders"} without asking, until this session ends.`,
        decision: "session" as const,
      }
    : {
        label: requests.every((r) => alwaysLabel(r.suggestions)) ? alwaysLabel(requests.flatMap((r) => r.suggestions)) : null,
        text: "Claude does not ask about this again.",
        decision: "always" as const,
      };

  const answer = (decision: Decision) => {
    // Another file may have joined just now. Nobody has read that yet.
    if (Date.now() - shownAt.current < 400) return;
    for (const r of requests) respond(r.id, decision);
    if (docked) focusComposer();
  };

  useLayoutEffect(() => {
    if (!shownAt.current && docked && mayTakeFocus()) ref.current?.querySelector("button")?.focus({ preventScroll: true });
    shownAt.current = Date.now();
  }, [count, docked]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll("button")];
    buttons[buttons.indexOf(document.activeElement as HTMLButtonElement) + step]?.focus();
  };

  return (
    <div className={`read-request${docked ? " docked" : ""}`} ref={ref} role="group" aria-label={title} onKeyDown={onKeyDown}>
      <h3 title={files.join("\n")}>{title}</h3>
      <p>{place}</p>
      <div className="read-choices">
        <Choice
          icon={<Check size={16} />}
          label="Allow once"
          text={
            <>
              <span>Claude reads {these} now.</span> <span>It asks again next time.</span>
            </>
          }
          onClick={() => answer("allow")}
        />
        {always.label && <Choice icon={<Folder size={16} />} label={always.label} text={always.text} onClick={() => answer(always.decision)} />}
        <Choice icon={<X size={16} />} label="Deny" text={`Claude does not read ${count === 1 ? "this file" : "these files"}.`} onClick={() => answer("deny")} />
      </div>
    </div>
  );
}

function Choice({ icon, label, text, onClick }: { icon: ReactNode; label: string; text: ReactNode; onClick: () => void }) {
  return (
    <button className="read-choice" onClick={onClick}>
      {icon}
      <b>{label}</b>
      <span>{text}</span>
    </button>
  );
}
