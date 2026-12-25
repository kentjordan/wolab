import { memo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, Copy } from "../icons";
import { openProjectPath } from "./openPath";
import { HighlightedCode, languageForFence } from "./Code";

function CodeBlock({ children, lang }: { children: ReactNode; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const text = String(children).replace(/\n$/, "");
  return (
    <div className="md-codeblock">
      <div className="md-codeblock-head">
        <span>{lang ?? "text"}</span>
        <button
          className="icon-btn small"
          title="Copy"
          onClick={() => {
            void navigator.clipboard.writeText(text);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>
      <HighlightedCode code={text} language={languageForFence(lang)} />
    </div>
  );
}

const PATHISH = /^[\w.@-]+(\/[\w.@-]+)*\.(py|pyi|md|toml|json|txt|csv|ya?ml|ipynb|cfg|ini|sh|sql|html|css|js|ts|tsx|rs)$/;

const components: Components = {
  a({ href, children }) {
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (href && /^https?:/.test(href)) void openUrl(href);
          else if (href) void openProjectPath(href);
        }}
      >
        {children}
      </a>
    );
  },
  code({ className, children }) {
    const lang = /language-(\S+)/.exec(className ?? "")?.[1];
    const text = String(children);
    if (lang || text.includes("\n")) return <CodeBlock lang={lang}>{children}</CodeBlock>;
    if (PATHISH.test(text.trim())) {
      return (
        <code className="md-path" onClick={() => void openProjectPath(text.trim())} title="Open in editor">
          {children}
        </code>
      );
    }
    return <code>{children}</code>;
  },
  pre({ children }) {
    return <>{children}</>;
  },
  table({ children }) {
    return (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
