"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { FIELD_FOCUS, FOCUS_RING } from "@/components/ui/focus";
import { Kbd } from "@/components/ui/kbd";
import { format } from "@/i18n";
import { useMessages } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { announceTarget } from "./target-row";
import { BLANK_GROUPS, byGroup, isSearchShortcut, nextActive, rankResult, RESULT_LIMIT, type SearchGroup, type SearchItem, type SearchRecords } from "./search-index";

/** The id of a row of the list: the input names the active one by it. */
export const optionId = (listId: string, index: number): string => `${listId}-option-${index}`;

/** The key handler of the window: Ctrl K or Cmd K opens the search, and the browser keeps the key (it would go to its own bar). */
export function searchShortcutHandler(open: () => void): (e: KeyboardEvent) => void {
  return (e) => {
    if (!isSearchShortcut(e)) return;
    e.preventDefault();
    open();
  };
}

interface SearchContextValue {
  openSearch: () => void;
  /**
   * Calls `listener` at every pick, after the page has been asked for, and returns what stops it. The shell listens, so its
   * drawer closes for a pick however the search was opened, and also when the pick changes no path (a place on the page that is
   * already open), which is the only change the drawer reads on its own.
   */
  watchPick: (listener: () => void) => () => void;
}

// Outside a provider a trigger is a button that does nothing, and a listener hears nothing, so a page rendered alone (a test, a story) does not fail.
const SearchContext = createContext<SearchContextValue>({ openSearch: () => {}, watchPick: () => () => {} });

/** What a trigger calls to open the search, and what the shell calls to hear of a pick. */
export function useSearch(): SearchContextValue {
  return useContext(SearchContext);
}

const TRIGGER_BASE = `rounded-md border border-input bg-surface-2 text-muted-2 transition-colors hover:text-foreground ${FOCUS_RING}`;
const TRIGGER_VARIANT = {
  field: "flex h-8.5 w-full items-center gap-2 px-2.5 text-body",
  compact: "inline-flex size-8.5 shrink-0 items-center justify-center sm:w-70 sm:justify-start sm:gap-2 sm:px-2.5 text-body",
} as const;

/**
 * The button that opens the search. `field` is the administrator's, a full-width field in the sidebar; `compact` is the
 * customer's, an icon button that becomes a 280 px field from `sm`, with its word and its shortcut only there. The
 * administrator's top bar holds a `compact` one too, with `lg:hidden` in `className`, for the widths where the sidebar is a drawer.
 */
export function SearchTrigger({ variant = "field", className }: { variant?: "field" | "compact"; className?: string }) {
  const m = useMessages();
  const { openSearch } = useSearch();
  const compact = variant === "compact";
  return (
    <button
      type="button"
      aria-label={m.shell.search.label}
      aria-keyshortcuts="Control+K Meta+K"
      onClick={() => openSearch()}
      className={cn(TRIGGER_VARIANT[variant], TRIGGER_BASE, className)}
    >
      <Search aria-hidden="true" className="size-4 shrink-0" />
      <span className={compact ? "hidden truncate sm:inline" : "truncate"}>{m.shell.search.placeholder}</span>
      <span aria-hidden="true" className="ml-auto hidden sm:inline-flex">
        <Kbd>{m.shell.search.shortcut}</Kbd>
      </span>
    </button>
  );
}

interface SearchPanelProps {
  items: readonly SearchItem[];
  query: string;
  active: number;
  loading: boolean;
  failed: boolean;
  /** The list was cut at the limit: more rows matched than it holds. */
  cut?: boolean;
  listId: string;
  onQuery: (query: string) => void;
  onKey: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  onPick: (item: SearchItem) => void;
  onHover: (index: number) => void;
}

/** The inside of the dialog: the field, what is loading or failed, and the rows under their group. */
export function SearchPanel({ items, query, active, loading, failed, cut = false, listId, onQuery, onKey, onPick, onHover }: SearchPanelProps) {
  const m = useMessages();
  const t = m.shell.search;
  // The last line of a list that was cut: it says so and asks for more typing. It is the live region's text and a plain line, not a row.
  const capNote = !loading && cut && items.length !== 0 ? format(t.capNote, { count: RESULT_LIMIT }) : "";
  // The panel mounts when the dialog opens, and its list can already be loading, empty or cut at that first render (a blank query
  // lists more than the limit). A live region inserted with its text is often not announced (WCAG 4.1.3), so the region mounts
  // empty and takes its text in the first effect, which is a change inside a region that is already there.
  const [announce, setAnnounce] = useState(false);
  useEffect(() => setAnnounce(true), []);
  const current = items[active];
  // The rows come in the order of their groups, so a group is a run of rows with the same one.
  const runs: { group: SearchItem["group"]; rows: { item: SearchItem; index: number }[] }[] = [];
  items.forEach((item, index) => {
    const last = runs.at(-1);
    if (last && last.group === item.group) last.rows.push({ item, index });
    else runs.push({ group: item.group, rows: [{ item, index }] });
  });

  return (
    <div>
      <input
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-activedescendant={current ? optionId(listId, active) : undefined}
        aria-label={t.label}
        placeholder={t.placeholder}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={onKey}
        className={`${FIELD_FOCUS} h-11 w-full border-b bg-transparent pl-4 pr-12 text-base md:text-body`}
      />
      {/* The one live region, mounted for as long as the dialog is: its text changes, and a change is announced where a region inserted with its text is often not. It is empty until the first effect. */}
      <div role="status" className="sr-only">
        {!announce ? "" : loading ? t.loading : items.length === 0 ? t.empty : capNote}
      </div>
      {loading ? (
        <div aria-hidden="true" className="px-4 py-2 text-body text-muted-2">
          {t.loading}
        </div>
      ) : null}
      {failed ? (
        <div role="alert" className="px-4 py-2 text-body text-down">
          {t.recordsError}
        </div>
      ) : null}
      <div id={listId} role="listbox" aria-label={t.label} className="max-h-80 overflow-y-auto p-2">
        {runs.map((run) => (
          <div key={run.group} role="group" aria-label={t.groups[run.group]}>
            <div aria-hidden="true" className="px-3 pb-1 pt-2 text-label text-muted-2">
              {t.groups[run.group]}
            </div>
            {run.rows.map(({ item, index }) => (
              <div
                key={item.id}
                id={optionId(listId, index)}
                role="option"
                aria-selected={index === active}
                onClick={() => onPick(item)}
                onMouseMove={() => onHover(index)}
                className="flex h-9 cursor-pointer items-center gap-3 rounded-md px-3 text-body aria-selected:bg-hover"
              >
                <span className="truncate">{item.label}</span>
                {item.detail !== null ? <span className="ml-auto text-caption text-muted-2 truncate">{item.detail}</span> : null}
              </div>
            ))}
          </div>
        ))}
      </div>
      {!loading && items.length === 0 ? (
        <div aria-hidden="true" className="px-4 py-6 text-center text-body text-muted-2">
          {t.empty}
        </div>
      ) : null}
      {capNote !== "" ? (
        <div aria-hidden="true" className="border-t px-4 py-2 text-caption text-muted-2">
          {capNote}
        </div>
      ) : null}
    </div>
  );
}

type LoadRecords = () => Promise<SearchRecords>;

/**
 * One search for a shell. It holds the dialog, the shortcut and the rows; the triggers below it only ask it to open.
 * `loadRecords` reads what is not a page (the administrator's applications, customers and people): at the first open, again
 * at a later open after a failure (unless the read says another one would fail the same, see `SearchRecords`), and again at
 * the open after it is given another function, which is how a refresh of the layout says that the records may have changed.
 * The rows of an earlier read stay in the list while the next one runs. The customer's has none: the pages and the
 * applications its layout read are all it needs. `blankGroups` are the groups an empty query lists: the pages, unless the shell
 * asks for more (the customer's lists their own applications too).
 */
export function SearchProvider({
  items,
  loadRecords,
  blankGroups = BLANK_GROUPS,
  children,
}: {
  items: readonly SearchItem[];
  loadRecords?: LoadRecords;
  blankGroups?: readonly SearchGroup[];
  children: ReactNode;
}) {
  const m = useMessages();
  const router = useRouter();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [records, setRecords] = useState<SearchRecords | null>(null);
  const [loading, setLoading] = useState(false);
  // Read in the key handler and in the read's answer, which may belong to an earlier render: refs, not state.
  const reading = useRef(false);
  // The function whose read settled the records: another function, a later one, is read at the next open.
  const doneFor = useRef<LoadRecords | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const pickListeners = useRef(new Set<() => void>());

  const watchPick = useCallback((listener: () => void) => {
    pickListeners.current.add(listener);
    return () => {
      pickListeners.current.delete(listener);
    };
  }, []);

  const load = useCallback(() => {
    if (!loadRecords || reading.current || doneFor.current === loadRecords) return;
    reading.current = true;
    setLoading(true);
    loadRecords()
      .catch((): SearchRecords => ({ items: [], failed: true }))
      .then((result) => {
        reading.current = false;
        doneFor.current = result.failed && result.retry !== false ? null : loadRecords;
        setRecords(result);
        setLoading(false);
      });
  }, [loadRecords]);

  const show = useCallback(() => {
    // What had the focus before the search gets it back when the dialog closes: the dialog has no trigger of its own.
    if (returnFocus.current === null && typeof document !== "undefined") returnFocus.current = document.activeElement as HTMLElement | null;
    setOpen(true);
    load();
  }, [load]);

  const close = () => {
    setOpen(false);
    setQuery("");
    setActive(0);
  };

  useEffect(() => {
    const handler = searchShortcutHandler(show);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [show]);

  const ranked = useMemo(() => rankResult([...items, ...(records?.items ?? [])], query, RESULT_LIMIT, blankGroups), [items, records, query, blankGroups]);
  const shown = useMemo(() => byGroup(ranked.items), [ranked]);
  const row = shown.length === 0 ? -1 : Math.min(active, shown.length - 1);

  const pick = (item: SearchItem) => {
    router.push(item.href);
    announceTarget(window, item.href);
    for (const listener of [...pickListeners.current]) listener();
    close();
  };

  const scrollTo = (index: number) => {
    if (typeof document === "undefined") return;
    document.getElementById(optionId(listId, index))?.scrollIntoView({ block: "nearest" });
  };

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      const target = shown[row];
      if (!target) return;
      e.preventDefault();
      pick(target);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const next = nextActive(row, e.key, shown.length);
    setActive(next);
    if (next >= 0) scrollTo(next);
  };

  function restoreFocus(e: Event) {
    e.preventDefault();
    const target = returnFocus.current;
    returnFocus.current = null;
    // A pick can unmount what had the focus (the drawer's trigger, when the pick closes the drawer): the page's own landing
    // place, the skip link's target, takes it then.
    (target?.isConnected ? target : document.getElementById("main"))?.focus();
  }

  const value = useMemo(() => ({ openSearch: show, watchPick }), [show, watchPick]);

  return (
    <SearchContext.Provider value={value}>
      {children}
      <Dialog open={open} onOpenChange={(next) => (next ? show() : close())}>
        <DialogContent
          motion="zoom"
          className="top-[12vh] w-[calc(100%-2rem)] max-w-xl translate-y-0 gap-0 overflow-hidden p-0"
          aria-describedby={undefined}
          onCloseAutoFocus={restoreFocus}
        >
          <DialogTitle className="sr-only">{m.shell.search.label}</DialogTitle>
          <SearchPanel
            items={shown}
            query={query}
            active={row}
            loading={loading}
            failed={!loading && (records?.failed ?? false)}
            cut={ranked.cut}
            listId={listId}
            onQuery={(next) => {
              setQuery(next);
              setActive(0);
            }}
            onKey={onKey}
            onPick={pick}
            onHover={setActive}
          />
        </DialogContent>
      </Dialog>
    </SearchContext.Provider>
  );
}
