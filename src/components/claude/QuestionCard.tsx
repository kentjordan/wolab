// Questions from Claude (its AskUserQuestion tool), one page per question. In
// the panel they take the place of the message box, on the dashboard they are a
// card. The conversation keeps a short list of the answers.
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { questionsFrom, splitQuestion, type Question } from "../../lib/claudeTools";
import { createStore, useStore } from "../../lib/store";
import type { PermissionItem } from "../../state/claude";
import { Check, ChevronLeft, CircleQuestionMark } from "../icons";
import { focusComposer, mayTakeFocus } from "./focus";
import { useRespond } from "./scope";

interface Draft {
  page: number;
  /** The last page change went back (for the direction of the transition). */
  back: boolean;
  /** Picked options and own answers, by the question's text. */
  picked: Record<string, string[] | undefined>;
  typed: Record<string, string>;
}

const EMPTY: Draft = { page: 0, back: false, picked: {}, typed: {} };

/** Unsent answers: they survive switching conversations and moving the panel. */
const drafts = createStore<Record<string, Draft | undefined>>({});

/** The option Claude suggests. It is picked to start with. */
const suggested = (q: Question) => (q.multiSelect ? undefined : q.options.find((o) => /\(recommended\)$/i.test(o.label.trim())));

function pickedIn(draft: Draft, q: Question): string[] {
  const start = suggested(q);
  return draft.picked[q.question] ?? (start ? [start.label] : []);
}

/** The answers given so far, as Claude Code expects them. */
function answersOf(questions: Question[], draft: Draft): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const picked = pickedIn(draft, q);
    const typed = draft.typed[q.question]?.trim();
    const all = typed && (q.multiSelect || !picked.length) ? [...picked, typed] : picked;
    if (all.length) answers[q.question] = all.join(", ");
  }
  return answers;
}

/** The open question in the Claude panel, along its bottom edge. */
export function QuestionSheet({ item }: { item: PermissionItem }) {
  const questions = useMemo(() => questionsFrom(item.input), [item.input]);
  return <OpenQuestions item={item} questions={questions} sheet />;
}

export function QuestionCard({ item }: { item: PermissionItem }) {
  const questions = useMemo(() => questionsFrom(item.input), [item.input]);
  return item.status === "pending" ? <OpenQuestions item={item} questions={questions} /> : <ClosedQuestions item={item} questions={questions} />;
}

function OpenQuestions({ item, questions, sheet = false }: { item: PermissionItem; questions: Question[]; sheet?: boolean }) {
  const respond = useRespond();
  const draft = useStore(drafts, (s) => s[item.id] ?? EMPTY);
  const card = useRef<HTMLDivElement>(null);
  const own = useRef<HTMLTextAreaElement>(null);
  const shownAt = useRef(0);
  const [takeFocus] = useState(() => sheet && mayTakeFocus());
  const refocus = useRef(takeFocus);

  const last = questions.length - 1;
  const page = Math.min(draft.page, last);
  const q = questions[page];
  const { ask, context } = useMemo(() => splitQuestion(q.question), [q.question]);
  const picked = pickedIn(draft, q);
  const typed = draft.typed[q.question] ?? "";
  const answers = answersOf(questions, draft);
  const firstOpen = questions.findIndex((x) => !answers[x.question]);
  const openCount = questions.length - Object.keys(answers).length;
  // With a suggestion only the picked option explains itself. Otherwise there is
  // nothing to start from, so all of them do.
  const compact = !!suggested(q);

  const change = (update: (d: Draft) => Partial<Draft>) =>
    drafts.set((s) => {
      const d = s[item.id] ?? EMPTY;
      return { [item.id]: { ...d, ...update(d) } };
    });

  const go = (to: number) => {
    if (to < 0 || to > last || to === page) return;
    refocus.current = !!document.activeElement?.closest(".ask-body") && !!card.current?.contains(document.activeElement);
    change(() => ({ page: to, back: to < page }));
  };

  const pick = (label: string) =>
    change((d) => {
      const cur = pickedIn(d, q);
      const next = !q.multiSelect ? [label] : cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label];
      return { picked: { ...d.picked, [q.question]: next } };
    });

  /** An own answer: next to the picked ones, or instead of the only one. */
  const write = (text: string) =>
    change((d) => ({
      typed: { ...d.typed, [q.question]: text },
      ...(!q.multiSelect && { picked: { ...d.picked, [q.question]: text.trim() ? [] : undefined } }),
    }));

  const close = () => {
    drafts.set({ [item.id]: undefined });
    if (sheet) focusComposer();
  };

  const submit = () => {
    if (openCount === questions.length) return;
    respond(item.id, "allow", { updatedInput: { ...item.input, answers } });
    close();
  };

  const skip = () => {
    respond(item.id, "deny", { message: "The user declined to answer." });
    close();
  };

  const next = () => {
    // "Submit" takes the place of "Next": a double click there must not send, and
    // neither may a key that was meant for what was here before.
    if (Date.now() - shownAt.current < 400) return;
    if (page < last) go(page + 1);
    else submit();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const writing = e.target === own.current;
    if ((!writing && !(e.target instanceof HTMLInputElement)) || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter" && !e.shiftKey) next();
    else if (writing) return;
    else if (e.key === "ArrowLeft") go(page - 1);
    else if (e.key === "ArrowRight") go(page + 1);
    else {
      // Whoever starts to write has an own answer.
      if (e.key.length === 1 && e.key !== " ") own.current?.focus();
      return;
    }
    e.preventDefault();
  };

  // Keep the keyboard in the card and the question in view when the page changes.
  useLayoutEffect(() => {
    const el = card.current!;
    const first = !shownAt.current;
    shownAt.current = Date.now();
    if (refocus.current) (el.querySelector<HTMLElement>("input:checked") ?? el.querySelector<HTMLElement>("input, textarea"))?.focus({ preventScroll: true });
    refocus.current = false;
    if (!first) el.scrollIntoView({ block: "nearest" });
  }, [page]);

  // The own answer grows with its text.
  useLayoutEffect(() => {
    const el = own.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [typed, page]);

  return (
    <div className={`ask ${sheet ? "sheet" : "card"}`} ref={card} role="group" aria-labelledby={`ask-${item.id}`} onKeyDown={onKeyDown}>
      {last > 0 && (
        <div className="ask-pager">
          {page > 0 && (
            <button className="ask-back" onClick={() => go(page - 1)} title="Previous question" aria-label="Previous question">
              <ChevronLeft size={16} />
            </button>
          )}
          <span aria-live="polite">
            Question {page + 1} of {questions.length}
          </span>
          {page === last && openCount > 0 && openCount < questions.length && firstOpen !== page && (
            <button className="ask-missing" onClick={() => go(firstOpen)}>
              {openCount} not answered
            </button>
          )}
        </div>
      )}
      <div className="ask-main">
        <div key={page} className={`ask-body${draft.back ? " back" : ""}`}>
          <div className="ask-text">
            <h3 id={`ask-${item.id}`} className={ask.length > 90 ? "long" : undefined}>
              {ask}
            </h3>
            {context && <p>{context}</p>}
            {q.multiSelect && <p>Choose one or more.</p>}
          </div>
          <div className="ask-options" role={q.multiSelect ? "group" : "radiogroup"} aria-labelledby={`ask-${item.id}`}>
            {q.options.map((o) => {
              const on = picked.includes(o.label);
              const open = on || !compact;
              return (
                <label
                  key={o.label}
                  className={`ask-option${on ? " on" : ""}${open ? " open" : ""}`}
                  title={open ? undefined : o.description}
                  // The options move when one opens: a double click must not pick another.
                  onClick={(e) => e.detail > 1 && e.preventDefault()}
                >
                  <input
                    type={q.multiSelect ? "checkbox" : "radio"}
                    name={`${item.id}-${page}`}
                    checked={on}
                    onChange={(e) => {
                      pick(o.label);
                      e.currentTarget.focus({ preventScroll: true });
                    }}
                  />
                  <span className="ask-mark">{q.multiSelect && on && <Check size={14} />}</span>
                  <span className="ask-label">{o.label}</span>
                  {o.description && (
                    <span className="ask-more">
                      <span>{o.description}</span>
                    </span>
                  )}
                </label>
              );
            })}
            <textarea
              ref={own}
              className={`ask-option${typed.trim() && (q.multiSelect || !picked.length) ? " on" : ""}`}
              rows={1}
              placeholder={q.options.length ? "Other answer…" : "Your answer…"}
              aria-label={q.options.length ? "Other answer" : "Your answer"}
              value={typed}
              onChange={(e) => write(e.target.value)}
              onFocus={() => typed.trim() && write(typed)}
              spellCheck={false}
            />
          </div>
        </div>
        <div className="ask-actions">
          <button className="ask-skip" onClick={skip}>
            {last > 0 ? "Skip all" : "Skip"}
          </button>
          <button className={`ask-next${page < last && !answers[q.question] ? " quiet" : ""}`} disabled={page === last && openCount === questions.length} onClick={next}>
            {page < last ? "Next" : last > 0 ? "Submit answers" : "Submit answer"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ClosedQuestions({ item, questions }: { item: PermissionItem; questions: Question[] }) {
  const answered = item.status === "allowed" || item.status === "always";
  const answers = (item.input.answers ?? {}) as Record<string, unknown>;
  return (
    <div className={`permission-card ${item.status}`}>
      <div className="permission-head">
        <CircleQuestionMark size={14} />
        <span>Claude asked {questions.length === 1 ? "a question" : `${questions.length} questions`}</span>
        <span className={`perm-status ${item.status}`}>{answered ? "Answered" : item.status === "denied" ? "Skipped" : "Cancelled"}</span>
      </div>
      <dl className="question-answers">
        {questions.map((q) => {
          const answer = answers[q.question];
          return (
            <div key={q.question}>
              <dt>{q.question}</dt>
              {answered && (typeof answer === "string" && answer ? <dd>{answer}</dd> : <dd className="none">Not answered</dd>)}
            </div>
          );
        })}
      </dl>
    </div>
  );
}
