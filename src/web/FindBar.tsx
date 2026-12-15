import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';

// What the find bar looks for, and which match is shown.
export type FindState = {
  query: string;
  matchCase: boolean;
  wholeWords: boolean;
  current: number;
  replacing: boolean;
};

export function startFind(query: string, replacing: boolean): FindState {
  return { query, matchCase: false, wholeWords: false, current: 0, replacing };
}

// Words selected in the doc start the search when they are a few words on one line.
export function prefill(selected: string): string {
  return selected.length <= 80 && !selected.includes('\n') ? selected : '';
}

export function findPattern(find: FindState | undefined): RegExp | undefined {
  if (find === undefined || find.query === '') {
    return undefined;
  }
  const escaped = find.query.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const body = find.wholeWords ? String.raw`(?<![\p{L}\p{N}_])${escaped}(?![\p{L}\p{N}_])` : escaped;
  return new RegExp(body, find.matchCase ? 'gu' : 'giu');
}

// Where each match is in a text, as [start, end).
export function textMatches(text: string, pattern: RegExp | undefined): Array<[number, number]> {
  return pattern === undefined ? [] : [...text.matchAll(pattern)].map((match) => [match.index, match.index + match[0].length]);
}

// The shown match when there are `count`, stepping round at either end.
export function shownMatch(find: FindState | undefined, count: number): number {
  return find === undefined || count === 0 ? 0 : ((find.current % count) + count) % count;
}

// The matches highlighted in the formatted view, kept outside React: the
// browser's highlight registry holds them, and this tells React how many.
function highlightStore() {
  let count = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    count: () => count,
    // Highlights the matches of `search` in `root`, the one at `current` apart.
    show: (root: HTMLElement | null, search: RegExp | undefined, current: number) => {
      const ranges: Array<Range> = [];
      if (root !== null && search !== undefined) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          for (const match of (node.textContent ?? '').matchAll(search)) {
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            ranges.push(range);
          }
        }
      }
      const highlights = typeof CSS === 'undefined' ? undefined : CSS.highlights;
      highlights?.delete('find');
      highlights?.delete('find-current');
      const shown = ranges.length === 0 ? undefined : ranges[((current % ranges.length) + ranges.length) % ranges.length];
      if (shown !== undefined) {
        highlights?.set('find', new Highlight(...ranges));
        highlights?.set('find-current', new Highlight(shown));
        shown.startContainer.parentElement?.scrollIntoView({ block: 'nearest' });
      }
      if (ranges.length !== count) {
        count = ranges.length;
        for (const listener of listeners) {
          listener();
        }
      }
    },
  };
}

// Finds in the formatted view: the visible text, never across paragraphs or
// styles, with every match highlighted. Resolves with how many there are.
export function useViewHighlights(
  view: RefObject<HTMLElement | null>,
  pattern: RegExp | undefined,
  current: number,
  text: string,
): number {
  const [store] = useState(highlightStore);
  const source = pattern?.source;
  const flags = pattern?.flags;
  useEffect(() => {
    store.show(view.current, source === undefined ? undefined : new RegExp(source, flags), current);
    return () => {
      store.show(null, undefined, 0);
    };
    // The text changes what is rendered, so the matches are looked for again.
  }, [store, view, source, flags, current, text]);
  return useSyncExternalStore(store.subscribe, store.count);
}

// The text again, laid out exactly under the editor's text area, with the
// matches marked, since a text area cannot mark words itself.
export function TextMarks(props: {
  text: string;
  matches: Array<[number, number]>;
  current: number;
  marks: RefObject<HTMLDivElement | null>;
}) {
  const parts: Array<React.ReactNode> = [];
  let at = 0;
  for (const [index, [start, end]] of props.matches.entries()) {
    parts.push(
      props.text.slice(at, start),
      <mark key={start} className={index === props.current ? 'current' : undefined}>
        {props.text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  // The trailing space keeps a last empty line as tall as in the text area.
  parts.push(`${props.text.slice(at)} `);
  return (
    <div ref={props.marks} className="editor textMarks" aria-hidden>
      {parts}
    </div>
  );
}

// Ctrl+H, or Cmd+Option+F on a Mac, opens replace.
export function isReplaceKey(event: React.KeyboardEvent): boolean {
  return (event.ctrlKey && event.code === 'KeyH') || (event.metaKey && event.altKey && event.code === 'KeyF');
}

export function FindBar(props: {
  find: FindState;
  onChange: (find: FindState) => void;
  count: number;
  current: number;
  // Left out where the doc is only read.
  onReplace: ((value: string) => void) | undefined;
  // Resolves with how many were replaced, and the text after.
  onReplaceAll: ((value: string) => { replaced: number; text: string }) | undefined;
  // The text replaced in, to tell when it changes after Replace all.
  text: string;
  onClose: () => void;
}) {
  const { find, onChange } = props;
  const [value, setValue] = useState('');
  // How many were replaced, shown until the text changes again.
  const [notice, setNotice] = useState<{ message: string; text: string } | undefined>();
  const input = useRef<HTMLInputElement>(null);
  const canReplace = props.onReplace !== undefined;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  function step(by: number) {
    onChange({ ...find, current: props.current + by });
  }

  function keys(event: React.KeyboardEvent) {
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === 'Escape') {
      event.preventDefault();
      props.onClose();
    } else if (mod && event.code === 'KeyG') {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (mod && event.code === 'KeyF' && !event.altKey) {
      event.preventDefault();
      input.current?.select();
    } else if (canReplace && isReplaceKey(event)) {
      event.preventDefault();
      onChange({ ...find, replacing: true });
    }
  }

  let counter = '';
  if (find.query !== '') {
    counter = props.count === 0 ? 'No matches' : `${String(props.current + 1)} of ${String(props.count)}`;
  }

  return (
    <div className="toolbar findBar" onKeyDown={keys}>
      {canReplace && (
        <button
          type="button"
          className="linkButton"
          aria-label={find.replacing ? 'Hide replace' : 'Show replace'}
          title={find.replacing ? 'Hide replace' : 'Show replace'}
          aria-expanded={find.replacing}
          onClick={() => {
            onChange({ ...find, replacing: !find.replacing });
          }}
        >
          {find.replacing ? '▾' : '▸'}
        </button>
      )}
      <div className="findRows">
        <div className="findRow">
          <input
            ref={input}
            aria-label="Find in doc"
            placeholder="Find in doc"
            value={find.query}
            onChange={(event) => {
              setNotice(undefined);
              onChange({ ...find, query: event.target.value, current: 0 });
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="hint findCount" aria-live="polite">
            {notice?.text === props.text ? notice.message : counter}
          </span>
          <button
            type="button"
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            disabled={props.count === 0}
            onClick={() => {
              step(-1);
            }}
          >
            ↑
          </button>
          <button
            type="button"
            aria-label="Next match"
            title="Next match (Enter)"
            disabled={props.count === 0}
            onClick={() => {
              step(1);
            }}
          >
            ↓
          </button>
          <label className="check">
            <input
              type="checkbox"
              checked={find.matchCase}
              onChange={(event) => {
                onChange({ ...find, matchCase: event.target.checked, current: 0 });
              }}
            />
            Match case
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={find.wholeWords}
              onChange={(event) => {
                onChange({ ...find, wholeWords: event.target.checked, current: 0 });
              }}
            />
            Whole words
          </label>
          <button type="button" aria-label="Close find and replace" title="Close (Esc)" onClick={props.onClose}>
            x
          </button>
        </div>
        {canReplace && find.replacing && (
          <div className="findRow">
            <input
              aria-label="Replace with"
              placeholder="Replace with"
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && props.count > 0) {
                  event.preventDefault();
                  props.onReplace?.(value);
                  event.currentTarget.focus();
                }
              }}
            />
            <button
              type="button"
              disabled={props.count === 0}
              onClick={(event) => {
                props.onReplace?.(value);
                event.currentTarget.focus();
              }}
            >
              Replace
            </button>
            <button
              type="button"
              disabled={props.count === 0}
              onClick={(event) => {
                const result = props.onReplaceAll?.(value);
                if (result !== undefined) {
                  const { replaced, text } = result;
                  setNotice({ message: `Replaced ${String(replaced)} ${replaced === 1 ? 'match' : 'matches'}.`, text });
                }
                event.currentTarget.focus();
              }}
            >
              Replace all
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
