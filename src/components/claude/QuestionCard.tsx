// Questions from Claude (its AskUserQuestion tool): one page per question while
// they are open, a short list of the answers afterwards.
import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { questionsFrom, type Question } from "../../lib/claudeTools";
import { createStore, useStore } from "../../lib/store";
import type { PermissionItem } from "../../state/claude";
import { Check, ChevronLeft, ChevronRight, CircleQuestionMark } from "../icons";
import { useRespond } from "./scope";

interface Draft {
  page: number;
  /** The last page change went back (for the direction of the transition). */
  back: boolean;
  /** Picked options and typed answers, by the question's text. */
  picked: Record<string, string[]>;
  typed: Record<string, string>;
}

const EMPTY: Draft = { page: 0, back: false, picked: {}, typed: {} };

/** Unsent answers: they survive switching conversations and moving the panel. */
const drafts = createStore<Record<string, Draft | undefined>>({});

/** The answers given so far, as Claude Code expects them. */
function answersOf(questions: Question[], draft: Draft): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const { question } of questions) {
    const typed = draft.typed[question]?.trim();
    const all = [...(draft.picked[question] ?? []), ...(typed ? [typed] : [])];
    if (all.length) answers[question] = all.join(", ");
  }
  return answers;
}

export function QuestionCard({ item }: { item: PermissionItem }) {
  const questions = useMemo(() => questionsFrom(item.input), [item.input]);
  return item.status === "pending" && questions.length > 0 ? <OpenQuestions item={item} questions={questions} /> : <ClosedQuestions item={item} questions={questions} />;
}

function OpenQuestions({ item, questions }: { item: PermissionItem; questions: Question[] }) {
  const respond = useRespond();
  const draft = useStore(drafts, (s) => s[item.id] ?? EMPTY);
  const card = useRef<HTMLDivElement>(null);
  const advance = useRef(0);
  const changedAt = useRef(0);
  const refocus = useRef(false);

  const last = questions.length - 1;
  const page = Math.min(draft.page, last);
  const q = questions[page];
  const picked = draft.picked[q.question] ?? [];
  const typed = draft.typed[q.question] ?? "";
  const answers = answersOf(questions, draft);
  const firstOpen = questions.findIndex((x) => !answers[x.question]);
  const openCount = questions.length - Object.keys(answers).length;

  const change = (update: (d: Draft) => Partial<Draft>) =>
    drafts.set((s) => {
      const d = s[item.id] ?? EMPTY;
      return { [item.id]: { ...d, ...update(d) } };
    });

  const go = (to: number) => {
    window.clearTimeout(advance.current);
    if (to < 0 || to > last || to === page) return;
    changedAt.current = Date.now();
    refocus.current = !!document.activeElement?.closest(".question") && !!card.current?.contains(document.activeElement);
    change(() => ({ page: to, back: to < page }));
  };

  const pick = (label: string) => {
    change((d) => {
      const cur = d.picked[q.question] ?? [];
      const on = cur.includes(label);
      const next = q.multiSelect ? (on ? cur.filter((l) => l !== label) : [...cur, label]) : on && typed.trim() ? [] : [label];
      return { picked: { ...d.picked, [q.question]: next } };
    });
    window.clearTimeout(advance.current);
    // A single choice answers the question: show it for a moment, then move on.
    if (!q.multiSelect && !typed.trim() && page < last) advance.current = window.setTimeout(() => go(page + 1), 220);
  };

  const submit = () => {
    // "Submit" takes the place of "Next": a double click there must not send.
    if (openCount === questions.length || Date.now() - changedAt.current < 400) return;
    respond(item.id, "allow", { updatedInput: { ...item.input, answers } });
    drafts.set({ [item.id]: undefined });
  };

  const skip = () => {
    respond(item.id, "deny", { message: "The user declined to answer." });
    drafts.set({ [item.id]: undefined });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft") go(page - 1);
    else if (e.key === "ArrowRight") go(page + 1);
    else return;
    e.preventDefault();
  };

  useEffect(() => () => window.clearTimeout(advance.current), []);

  // Keep the keyboard in the card and the question in view when the page changes.
  useLayoutEffect(() => {
    const el = card.current;
    if (!el || !changedAt.current) return;
    if (refocus.current) (el.querySelector<HTMLElement>(".option.on") ?? el.querySelector<HTMLElement>(".option, .question input"))?.focus({ preventScroll: true });
    refocus.current = false;
    el.scrollIntoView({ block: "nearest" });
  }, [page]);

  return (
    <div className="permission-card question-card pending" ref={card} onKeyDown={onKeyDown}>
      <div className="permission-head">
        <CircleQuestionMark size={14} />
        <span>Claude has {questions.length === 1 ? "a question" : "questions"}</span>
        {questions.length > 1 && (
          <span className="question-count" aria-live="polite">
            {page + 1} of {questions.length}
          </span>
        )}
      </div>
      {questions.length > 1 && (
        <div className="question-steps">
          {questions.map((x, i) => (
            <button
              key={i}
              className={`question-step${i === page ? " current" : ""}${answers[x.question] ? " done" : ""}`}
              aria-current={i === page ? "step" : undefined}
              title={x.question}
              onClick={() => go(i)}
            >
              <span>{x.header || `Question ${i + 1}`}</span>
              {answers[x.question] && <Check size={11} aria-label="answered" />}
            </button>
          ))}
        </div>
      )}
      <div key={page} className={`question ${draft.back ? "from-left" : "from-right"}`}>
        <div className="question-text" id={`question-${item.id}`}>
          {q.question}
          {q.multiSelect && <span className="question-hint">Choose one or more</span>}
        </div>
        <div className="question-options" role={q.multiSelect ? "group" : "radiogroup"} aria-labelledby={`question-${item.id}`}>
          {q.options.map((o) => {
            const on = picked.includes(o.label);
            return (
              <button key={o.label} className={`option${on ? " on" : ""}`} role={q.multiSelect ? "checkbox" : "radio"} aria-checked={on} onClick={() => pick(o.label)}>
                <span className="option-text">
                  <span className="option-label">{o.label}</span>
                  {o.description && <span className="option-desc">{o.description}</span>}
                </span>
                <span className={`option-mark${q.multiSelect ? " box" : ""}`}>{on && <Check size={12} />}</span>
              </button>
            );
          })}
        </div>
        <input
          className="text-input small"
          placeholder={q.options.length ? "Other answer…" : "Your answer…"}
          aria-label="Other answer"
          value={typed}
          onChange={(e) => {
            window.clearTimeout(advance.current);
            const text = e.target.value;
            change((d) => ({ typed: { ...d.typed, [q.question]: text } }));
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            if (page < last) go(page + 1);
            else submit();
          }}
        />
      </div>
      <div className="permission-actions">
        <button className="btn small ghost question-skip" onClick={skip}>
          {questions.length > 1 ? "Skip all" : "Skip"}
        </button>
        {page === last && openCount > 0 && openCount < questions.length && firstOpen !== page && (
          <button className="question-open" onClick={() => go(firstOpen)}>
            {openCount} not answered
          </button>
        )}
        {page > 0 && (
          <button className="btn small" onClick={() => go(page - 1)}>
            <ChevronLeft size={12} /> Back
          </button>
        )}
        {page < last ? (
          <button className={`btn small${answers[q.question] ? " primary" : ""}`} onClick={() => go(page + 1)}>
            Next <ChevronRight size={12} />
          </button>
        ) : (
          <button className="btn small primary" disabled={openCount === questions.length} onClick={submit}>
            {questions.length > 1 ? "Submit answers" : "Submit answer"}
          </button>
        )}
      </div>
    </div>
  );
}

function ClosedQuestions({ item, questions }: { item: PermissionItem; questions: Question[] }) {
  const answered = item.status === "allowed" || item.status === "always";
  const answers = (item.input.answers ?? {}) as Record<string, unknown>;
  return (
    <div className={`permission-card question-card ${item.status}`}>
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
