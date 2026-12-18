"use client";

import * as React from "react";
import { AppTerminalSessionDtoSchema, TerminalSessionDtoSchema, type TerminalSessionDto } from "@hosting-panel/contracts";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { emptyText, feed, lineText, type TerminalRun, type TerminalStyle, type TerminalText } from "@/lib/terminal-text";
import { endText, inputFits, keyToInput, runReadLoop, terminalErrorText, writeErrorText } from "@/lib/terminal-session";

// The classes of a run come from these fixed lists and nowhere else: a class is never built from what the shell printed
// (DESIGN.md "Terminal"). They are written out in full so that Tailwind finds each one in the source.
const FG_CLASS = [
  "text-term-0", "text-term-1", "text-term-2", "text-term-3", "text-term-4", "text-term-5", "text-term-6", "text-term-7",
  "text-term-8", "text-term-9", "text-term-10", "text-term-11", "text-term-12", "text-term-13", "text-term-14", "text-term-15",
] as const;

/** Bold is a weight, dim is the dim colour over any colour, and a colour is one of the 16 of the palette. */
export function runClass(style: TerminalStyle): string | undefined {
  const colour = style.dim ? "text-term-dim" : style.fg === null ? undefined : FG_CLASS[style.fg];
  const classes = [colour, style.bold ? "font-bold" : undefined].filter((c): c is string => c !== undefined);
  return classes.length > 0 ? classes.join(" ") : undefined;
}

// Not a component: the spans stay in the tree of the one that calls it (a finished line is `TerminalLine` below).
const runSpans = (runs: readonly TerminalRun[]) =>
  runs.map((r, i) => (
    <span key={i} className={runClass(r)}>
      {r.text}
    </span>
  ));

/**
 * A finished line never changes (feed makes a new array for a line it changes and keeps the others), so a read that adds
 * lines leaves the old ones alone: memo skips a line whose runs are the same array.
 */
const TerminalLine = React.memo(function TerminalLine({ runs }: { runs: readonly TerminalRun[] }) {
  return <div>{lineText(runs) === "" ? "\u00a0" : runSpans(runs)}</div>;
});

/** What is typed and not yet sent, with the caret in it: `caret` null is the end of the line. */
export interface TerminalMirror {
  readonly line: string;
  readonly caret: number | null;
  readonly focused: boolean;
}

// A block over the character at the caret: solid and blinking while the input has focus, an outline when it has not.
// The blink is `steps(1)` (globals.css) and stops under prefers-reduced-motion.
const CURSOR_FOCUSED = "bg-term-text text-term-ground animate-term-blink motion-reduce:animate-none";
const CURSOR_BLURRED = "outline outline-1 -outline-offset-1 outline-term-text";

function mirrorNodes({ line, caret, focused }: TerminalMirror) {
  const at = Math.min(Math.max(caret ?? line.length, 0), line.length);
  const point = line.codePointAt(at);
  const under = point === undefined ? "" : String.fromCodePoint(point);
  return (
    <span aria-hidden="true">
      {line.slice(0, at)}
      <span className={focused ? CURSOR_FOCUSED : CURSOR_BLURRED}>{under || "\u00a0"}</span>
      {line.slice(at + under.length)}
    </span>
  );
}

/** The output as text nodes only: finished lines in a polite log, the line in progress outside it, then what is being typed. */
export function TerminalOutput({
  text,
  label,
  head,
  mirror,
  onActivate,
  children,
}: {
  text: TerminalText;
  label: string;
  head?: string;
  mirror?: TerminalMirror;
  onActivate?: () => void;
  children?: React.ReactNode;
}) {
  const box = React.useRef<HTMLDivElement>(null);
  const atEnd = React.useRef(true);
  const typed = mirror?.line;
  React.useEffect(() => {
    if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [text, typed]);
  return (
    <div
      ref={box}
      tabIndex={0}
      role="region"
      aria-label={label}
      onScroll={(e) => {
        const b = e.currentTarget;
        atEnd.current = b.scrollHeight - b.scrollTop - b.clientHeight < 20;
      }}
      onClick={onActivate}
      className="relative mx-px h-[24em] max-h-[70vh] overflow-auto bg-term-ground p-3 whitespace-pre-wrap break-all text-term-text focus-visible:outline-none lg:h-[36em]"
    >
      <div role="log" aria-live="polite" aria-relevant="additions" aria-label={label}>
        {head && <div className="text-term-dim">{head}</div>}
        {text.lines.map((l, i) => (
          <TerminalLine key={text.base + i} runs={l} />
        ))}
      </div>
      <div>
        {runSpans(text.current)}
        {mirror && mirrorNodes(mirror)}
      </div>
      {children}
    </div>
  );
}

type Phase = "code" | "opening" | "open" | "ended";

// The dot and the word of the title bar, by state: green, yellow, and dim twice.
const STATES = {
  connected: { dot: "bg-term-2", word: "text-term-2" },
  reconnecting: { dot: "bg-term-3", word: "text-term-3" },
  notConnected: { dot: "bg-term-dim", word: "text-term-dim" },
  ended: { dot: "bg-term-dim", word: "text-term-dim" },
} as const;

const BUTTON = "h-[26px] rounded-[5px] border border-term-border px-2.5 text-xs hover:bg-term-border focus-visible:outline-2 focus-visible:outline-term-4";

/** One component of a customer's application, as the place of the shell instead of a site (ADR-0041). */
export interface TerminalComponent {
  readonly stackId: string;
  readonly componentKey: string;
}

/** Who the shell runs as (null when it has no user to name) and where: the words of the title bar, as the prompt says them. */
export interface TerminalSubject {
  readonly user: string | null;
  readonly place: string;
}

type TerminalConsoleProps = { csrfToken: string; subject: TerminalSubject } & (
  | { siteId: string; component?: undefined }
  | { siteId?: undefined; component: TerminalComponent }
);

/** A shell on one site, or in one component of an application, drawn as a terminal: code, opening, open, ended. */
export function TerminalConsole({ siteId, component, csrfToken, subject }: TerminalConsoleProps) {
  const m = useMessages();
  const t = m.admin.terminal;
  const kind = component ? "component" : "site";
  // What differs between the two is the address of the open call, its answer and a few sentences.
  const about = component ? m.admin.appStack.terminal : t;
  const [phase, setPhase] = React.useState<Phase>("code");
  const [code, setCode] = React.useState("");
  const [notice, setNotice] = React.useState<string | null>(null);
  const [session, setSession] = React.useState<Pick<TerminalSessionDto, "sessionId" | "openedAt" | "expiresAt"> | null>(null);
  const [text, setText] = React.useState<TerminalText>(emptyText);
  const [line, setLine] = React.useState("");
  const [inputError, setInputError] = React.useState<string | null>(null);
  const [reconnecting, setReconnecting] = React.useState(false);
  const [caret, setCaret] = React.useState<number | null>(null);
  const [focused, setFocused] = React.useState(false);
  const codeRef = React.useRef<HTMLInputElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const live = React.useRef<{ id: string; abort: AbortController } | null>(null);
  const writes = React.useRef<Promise<void>>(Promise.resolve());
  const headers = { "Content-Type": "application/json", "X-CSRF-Token": csrfToken };

  // Stops reading and tells the server; keepalive lets it leave with the page.
  const leave = React.useCallback(() => {
    const s = live.current;
    if (!s) return null;
    live.current = null;
    s.abort.abort();
    return fetch(`/api/admin/terminal/${s.id}/close`, { method: "POST", headers: { "X-CSRF-Token": csrfToken }, keepalive: true }).catch(() => null);
  }, [csrfToken]);

  React.useEffect(() => {
    // Shown again from the back/forward cache: the session is gone, so start the page over.
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", back);
      leave();
    };
  }, [leave]);

  React.useEffect(() => {
    if (phase === "open") inputRef.current?.focus();
    if (phase === "ended") codeRef.current?.focus();
  }, [phase]);

  function end(sentence: string) {
    setNotice(sentence);
    setReconnecting(false);
    setInputError(null);
    setPhase("ended");
  }

  async function open(e: React.FormEvent) {
    e.preventDefault();
    const before = phase;
    setPhase("opening");
    setNotice(null);
    const address = component ? `/api/admin/app-stacks/${component.stackId}/components/${component.componentKey}/terminal` : `/api/admin/sites/${siteId}/terminal`;
    const res = await fetch(address, { method: "POST", headers, body: JSON.stringify({ code }) }).catch(() => null);
    const body: unknown = await res?.json().catch(() => null);
    setCode("");
    const answer = component ? AppTerminalSessionDtoSchema : TerminalSessionDtoSchema;
    const parsed = res?.status === 201 ? answer.safeParse((body as { data?: unknown } | null)?.data) : null;
    if (!parsed?.success) {
      setNotice(terminalErrorText(m, res?.status ?? 0, body, kind));
      setPhase(before);
      return;
    }
    const abort = new AbortController();
    live.current = { id: parsed.data.sessionId, abort };
    setSession(parsed.data);
    setText(emptyText());
    setLine("");
    setCaret(null);
    setPhase("open");
    const ended = await runReadLoop({
      sessionId: parsed.data.sessionId,
      csrfToken,
      signal: abort.signal,
      onRead: (r) => {
        setReconnecting(false);
        setText((prev) => feed(prev, r.output, r.dropped));
      },
      onRetry: () => setReconnecting(true),
    });
    if (!ended || live.current?.abort !== abort) return;
    // The server may still hold a session the page counts as lost: give it up there too.
    if ("reason" in ended && ended.reason === "lost") void leave();
    live.current = null;
    end(
      "reason" in ended
        ? ended.reason === "lost" && ended.code === "NODE_TUNNEL_OFFLINE"
          ? m.errors.NODE_TUNNEL_OFFLINE
          : endText(m, ended.reason, kind)
        : terminalErrorText(m, ended.status, ended.body, kind),
    );
  }

  // Writes go one after another so Ctrl-C never overtakes the line before it.
  function send(input: string, sentLine?: string) {
    if (!inputFits(input)) return setInputError(t.tooLong);
    if (sentLine !== undefined) {
      setLine("");
      setCaret(null);
    }
    writes.current = writes.current.then(async () => {
      const s = live.current;
      if (!s) return;
      const res = await fetch(`/api/admin/terminal/${s.id}/write`, { method: "POST", headers, body: JSON.stringify({ input }) }).catch(() => null);
      if (res?.status === 204) return setInputError(null);
      const body: unknown = await res?.json().catch(() => null);
      if (sentLine !== undefined) {
        // The line that was not sent comes back, with the caret at its end as the browser puts it.
        setLine((cur) => (cur === "" ? sentLine : cur));
        setCaret(null);
      }
      setInputError(writeErrorText(m, res?.status ?? 0, body, kind));
    });
  }

  function onKey(e: React.KeyboardEvent) {
    const el = e.currentTarget as HTMLInputElement;
    const selected = el.selectionStart !== el.selectionEnd || (window.getSelection()?.toString() ?? "") !== "";
    const input = keyToInput({ key: e.key, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing }, line, selected);
    if (input === null) return;
    e.preventDefault();
    send(input, input.endsWith("\n") ? line : undefined);
  }

  async function close() {
    await leave();
    end(endText(m, "closed", kind));
  }

  // A click on the screen is a click on the line, unless it ended a selection: that one is for copying.
  function focusInput() {
    if ((window.getSelection()?.toString() ?? "") === "") inputRef.current?.focus();
  }

  const clock = (iso: string) => new Date(iso).toLocaleTimeString(m.common.dateLocale, { hour: "2-digit", minute: "2-digit" });
  const state = phase === "open" ? (reconnecting ? "reconnecting" : "connected") : phase === "ended" ? "ended" : "notConnected";
  const showOutput = text.lines.length > 0 || text.current.length > 0 || phase === "open";
  const problem = inputError ?? notice;
  return (
    <section
      aria-label={format(t.frameLabel, { place: subject.place })}
      className="scheme-dark overflow-hidden rounded-lg border border-term-border bg-term-ground font-mono text-[13.5px] leading-[1.55] text-term-text focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-term-4"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-term-border bg-term-chrome px-3 py-2 text-[12.5px]">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className={`size-2 rounded-full ${STATES[state].dot}`} />
          <span role="status" className={STATES[state].word}>
            {t.state[state]}
          </span>
        </span>
        <span className="min-w-0 break-all text-term-dim">{subject.user === null ? subject.place : format(t.subject, { user: subject.user, place: subject.place })}</span>
        <span className="grow" />
        {phase === "open" && session && <span className="text-term-dim">{format(t.endsAt, { time: clock(session.expiresAt) })}</span>}
        {phase === "open" && (
          <span className="flex flex-wrap gap-1.5">
            <button type="button" aria-label={t.ctrlCLabel} onClick={() => send("\x03")} className={`${BUTTON} text-term-text`}>
              {t.ctrlC}
            </button>
            <button type="button" aria-label={t.ctrlDLabel} onClick={() => send("\x04")} className={`${BUTTON} text-term-text`}>
              {t.ctrlD}
            </button>
            <button type="button" onClick={() => void close()} className={`${BUTTON} text-term-1`}>
              {t.close}
            </button>
          </span>
        )}
      </div>
      {showOutput && (
        <TerminalOutput
          text={text}
          label={t.outputLabel}
          head={session ? format(t.connectedAt, { start: clock(session.openedAt), end: clock(session.expiresAt) }) : undefined}
          mirror={phase === "open" ? { line, caret, focused } : undefined}
          onActivate={focusInput}
        >
          {phase === "open" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                send(`${line}\n`, line);
              }}
            >
              <label htmlFor="terminal-input" className="sr-only">
                {t.inputLabel}
              </label>
              <input
                id="terminal-input"
                ref={inputRef}
                value={line}
                onChange={(e) => {
                  setLine(e.target.value);
                  setCaret(e.target.selectionStart);
                }}
                onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={onKey}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-describedby={problem === null ? "terminal-input-hint" : undefined}
                className="sr-only text-base"
              />
            </form>
          )}
        </TerminalOutput>
      )}
      {text.dropped && <p className="border-t border-term-border px-3 py-1.5 text-xs text-term-dim">{t.dropped}</p>}
      {phase !== "open" && (
        <div className={`space-y-2 p-3 ${showOutput ? "border-t border-term-border" : ""}`}>
          <p className="max-w-[80ch] text-term-dim">{about.limits}</p>
          <form onSubmit={open} className="max-w-sm space-y-2">
            <label htmlFor="terminal-code" className="block">
              {m.login.totp}
            </label>
            <input
              id="terminal-code"
              ref={codeRef}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              pattern="[0-9]{6}"
              required
              aria-describedby="terminal-code-hint"
              className="h-8 w-full rounded-[5px] border border-term-border bg-term-chrome px-2 text-base text-term-text focus-visible:outline-2 focus-visible:outline-term-4"
            />
            <p id="terminal-code-hint" className="text-xs text-term-dim">
              {m.login.totpHint} {t.codeOnce}
            </p>
            <button
              type="submit"
              disabled={phase === "opening"}
              className="h-8 rounded-[5px] border border-term-border bg-term-chrome px-3 text-term-text hover:bg-term-border focus-visible:outline-2 focus-visible:outline-term-4 disabled:opacity-60"
            >
              {phase === "opening" ? t.opening : t.open}
            </button>
          </form>
        </div>
      )}
      <div className="border-t border-term-border bg-term-chrome px-3 py-2 text-xs text-term-dim">
        {problem === null ? (
          <p id="terminal-input-hint">
            {t.hintKeys} {t.hintLine}
          </p>
        ) : (
          <p role="alert" className="text-term-1">
            {problem}
          </p>
        )}
      </div>
    </section>
  );
}
