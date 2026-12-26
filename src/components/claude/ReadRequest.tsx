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

/** The files Claude waits to read, in words. `named`: they are not listed next to it. */
export function aboutReads(requests: PermissionItem[], rel: (path: string) => string, named = false) {
  const count = requests.length;
  const files = requests.map((r) => String(r.input.file_path ?? ""));
  const names = files.map(basename);
  const folders = unique(files.map(dirname)).map((f) => (rel(f) === "." ? "the project folder" : rel(f)));
  // What Claude Code offers to remember: usually the folders of the files.
  const offers = requests.map((r) => foldersToRead(r.suggestions));
  const open = offers.every((o) => o?.length) ? unique(offers.flatMap((o) => o ?? [])) : [];
  return {
    title: `Allow Claude to read ${count === 1 ? names[0] : `${count} files`}?`,
    place:
      named && count > 1
        ? folders.length === 1
          ? `${and(names)} in ${folders[0]}`
          : and(files.map(rel))
        : `${count === 1 ? "It is" : folders.length > 1 ? "They are" : count === 2 ? "Both are" : "All are"} in ${and(folders)}`,
    files,
    names,
    oneFolder: folders.length === 1,
    /** Folders that Claude may read in for the rest of the session. */
    offer: open.length ? { label: `Allow the ${and(open.map(basename))} folder${open.length === 1 ? "" : "s"} this session`, where: open.length === 1 ? "this folder" : "these folders" } : null,
  };
}

/** In the panel, instead of the message box. */
export function ReadRequest({ requests, named }: { requests: PermissionItem[]; named: boolean }) {
  const respond = useRespond();
  const ref = useRef<HTMLDivElement>(null);
  const shownAt = useRef(0);
  const count = requests.length;
  const { title, place, files, offer } = aboutReads(requests, useRel(), named);
  const these = count === 1 ? "this file" : count === 2 ? "these two files" : `these ${count} files`;
  const always = requests.every((r) => alwaysLabel(r.suggestions)) ? alwaysLabel(requests.flatMap((r) => r.suggestions)) : null;

  const answer = (decision: Decision) => {
    // Another file may have joined just now. Nobody has read that yet.
    if (Date.now() - shownAt.current < 400) return;
    for (const r of requests) respond(r.id, decision);
    focusComposer();
  };

  useLayoutEffect(() => {
    if (!shownAt.current && mayTakeFocus()) ref.current?.querySelector("button")?.focus({ preventScroll: true });
    shownAt.current = Date.now();
  }, [count]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const buttons = [...e.currentTarget.querySelectorAll("button")];
    buttons[buttons.indexOf(document.activeElement as HTMLButtonElement) + step]?.focus();
  };

  return (
    <div className="read-request" ref={ref} role="group" aria-label={title} onKeyDown={onKeyDown}>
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
        {offer ? (
          <Choice icon={<Folder size={16} />} label={offer.label} text={`Claude reads anything in ${offer.where} without asking, until this session ends.`} onClick={() => answer("session")} />
        ) : (
          always && <Choice icon={<Folder size={16} />} label={always} text="Claude does not ask about this again." onClick={() => answer("always")} />
        )}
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
