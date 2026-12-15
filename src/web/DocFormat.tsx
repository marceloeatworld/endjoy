import type { KeyboardEvent, RefObject } from 'react';

// One change to the text of a doc: `value` replaces from..to, then from
// selStart to selEnd is selected.
export interface Edit {
  from: number;
  to: number;
  value: string;
  selStart: number;
  selEnd: number;
}

export type Block = 'text' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'bullet' | 'numbered' | 'todo' | 'quote';

const STYLES: Array<{ block: Block; label: string }> = [
  { block: 'text', label: 'Text' },
  { block: 'h1', label: 'Heading 1' },
  { block: 'h2', label: 'Heading 2' },
  { block: 'h3', label: 'Heading 3' },
  { block: 'h4', label: 'Heading 4' },
  { block: 'h5', label: 'Heading 5' },
  { block: 'h6', label: 'Heading 6' },
];

const HEADINGS: Array<Block> = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

const LINE = /^(\s*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )?(.*)$/;

interface Line {
  indent: string;
  marker: string;
  rest: string;
  block: Block;
}

function parseLine(line: string): Line {
  const [, indent = '', marker = '', rest = ''] = LINE.exec(line) ?? [];
  let block: Block = 'text';
  if (marker.startsWith('#')) {
    block = HEADINGS[marker.trim().length - 1] ?? 'h6';
  } else if (marker.includes('[')) {
    block = 'todo';
  } else if (/^[-*+] $/.test(marker)) {
    block = 'bullet';
  } else if (/^\d/.test(marker)) {
    block = 'numbered';
  } else if (marker === '> ') {
    block = 'quote';
  }
  return { indent, marker, rest, block };
}

function markerFor(block: Block, number: number): string {
  if (block.startsWith('h')) {
    return `${'#'.repeat(Number(block.slice(1)))} `;
  }
  const markers: Partial<Record<Block, string>> = {
    bullet: '- ',
    numbered: `${String(number)}. `,
    todo: '- [ ] ',
    quote: '> ',
  };
  return markers[block] ?? '';
}

// The whole lines the selection touches. A selection that ends at the start
// of a line does not take that line in.
interface Range {
  from: number;
  to: number;
}

function lineRange(text: string, start: number, end: number): Range {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const next = text.indexOf('\n', last);
  return { from, to: next === -1 ? text.length : next };
}

// The style of the line the caret is on.
export function blockAt(text: string, at: number): Block {
  const { from, to } = lineRange(text, at, at);
  return parseLine(text.slice(from, to)).block;
}

// Gives the lines the selection touches a style, or back to plain text when
// they all have it already.
export function setBlock(text: string, start: number, end: number, block: Block): Edit {
  const { from, to } = lineRange(text, start, end);
  const lines = text.slice(from, to).split('\n');
  const parsed = lines.map(parseLine);
  const styled = parsed.filter((line) => line.rest.trim() !== '' || line.block !== 'text');
  const target = styled.length > 0 && styled.every((line) => line.block === block) ? 'text' : block;
  let number = 0;
  const changed = parsed.map((line, index) => {
    if (lines.length > 1 && line.rest.trim() === '' && line.block === 'text') {
      return lines[index] ?? '';
    }
    number += 1;
    // Headings start at the margin; list items and quotes keep their indent.
    const indent = target.startsWith('h') ? '' : line.indent;
    return indent + markerFor(target, number) + line.rest;
  });
  const value = changed.join('\n');
  if (start === end && lines.length === 1) {
    const first = parsed[0];
    const before = first ? first.indent.length + first.marker.length : 0;
    const after = (changed[0] ?? '').length - (first?.rest.length ?? 0);
    const caret = from + Math.max(after, start - from - before + after);
    return { from, to, value, selStart: caret, selEnd: caret };
  }
  return { from, to, value, selStart: from, selEnd: from + value.length };
}

// Wraps the selected lines in a code block, or takes the fences away when
// they already are one.
export function toggleCodeBlock(text: string, start: number, end: number): Edit {
  const { from, to } = lineRange(text, start, end);
  const lines = text.slice(from, to).split('\n');
  if (lines.length >= 2 && lines[0]?.startsWith('```') === true && lines.at(-1) === '```') {
    const value = lines.slice(1, -1).join('\n');
    return { from, to, value, selStart: from, selEnd: from + value.length };
  }
  const inner = lines.join('\n');
  const value = `\`\`\`\n${inner}\n\`\`\``;
  return { from, to, value, selStart: from + 4, selEnd: from + 4 + inner.length };
}

// Whether `mark` sits at `at` as itself, not as part of a longer run of the
// same character: `*` inside `**bold**` is not an italic mark.
function markAt(text: string, at: number, mark: string): boolean {
  if (text.slice(at, at + mark.length) !== mark) {
    return false;
  }
  if (mark !== '*') {
    return true;
  }
  const run = (from: number, step: number) => {
    let count = 0;
    for (let index = from; text[index] === '*'; index += step) {
      count += 1;
    }
    return count;
  };
  const length = run(at, 1) + run(at - 1, -1);
  return length === 1 || length === 3;
}

// Puts `mark` around the selection, such as ** for bold, or takes it off
// when the selection already has it.
export function toggleInline(text: string, start: number, end: number, mark: string): Edit {
  const size = mark.length;
  const selected = text.slice(start, end);
  if (selected.length >= size * 2 && markAt(text, start, mark) && markAt(text, end - size, mark)) {
    const value = selected.slice(size, -size);
    return { from: start, to: end, value, selStart: start, selEnd: start + value.length };
  }
  if (start >= size && markAt(text, start - size, mark) && markAt(text, end, mark)) {
    return { from: start - size, to: end + size, value: selected, selStart: start - size, selEnd: end - size };
  }
  return {
    from: start,
    to: end,
    value: `${mark}${selected}${mark}`,
    selStart: start + size,
    selEnd: end + size,
  };
}

// Makes the selection a link and selects the part still to fill in, or turns
// a selected link back into its words.
export function toggleLink(text: string, start: number, end: number): Edit {
  const selected = text.slice(start, end);
  const link = /^\[([^\]]*)\]\([^)]*\)$/.exec(selected);
  if (link) {
    const value = link[1] ?? '';
    return { from: start, to: end, value, selStart: start, selEnd: start + value.length };
  }
  if (/^https?:\/\/\S+$/.test(selected)) {
    return { from: start, to: end, value: `[link text](${selected})`, selStart: start + 1, selEnd: start + 10 };
  }
  const words = selected === '' ? 'link text' : selected;
  const value = `[${words}](https://)`;
  const url = start + words.length + 3;
  return { from: start, to: end, value, selStart: url, selEnd: url + 'https://'.length };
}

function isListItem(line: string): boolean {
  return ['bullet', 'numbered', 'todo'].includes(parseLine(line).block);
}

// Tab and Shift+Tab move list items in and out. Undefined when the caret is
// not in a list, so Tab keeps moving the focus.
export function indentList(text: string, start: number, end: number, out: boolean): Edit | undefined {
  const { from, to } = lineRange(text, start, end);
  const lines = text.slice(from, to).split('\n');
  if (!isListItem(lines[0] ?? '')) {
    return undefined;
  }
  const changed = lines.map((line) => {
    if (!isListItem(line)) {
      return line;
    }
    return out ? line.replace(/^ {1,2}/, '') : `  ${line}`;
  });
  const value = changed.join('\n');
  if (start === end && lines.length === 1) {
    const caret = Math.max(from, start + value.length - (to - from));
    return { from, to, value, selStart: caret, selEnd: caret };
  }
  return { from, to, value, selStart: from, selEnd: from + value.length };
}

// The edit a formatting key asks for: Ctrl+B or Cmd+B bold, Ctrl+I or Cmd+I
// italic, Tab and Shift+Tab in a list.
export function formatKey(event: KeyboardEvent<HTMLTextAreaElement>): Edit | undefined {
  const { value, selectionStart, selectionEnd } = event.currentTarget;
  const command = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
  if (command && event.code === 'KeyB') {
    return toggleInline(value, selectionStart, selectionEnd, '**');
  }
  if (command && event.code === 'KeyI') {
    return toggleInline(value, selectionStart, selectionEnd, '*');
  }
  if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    return indentList(value, selectionStart, selectionEnd, event.shiftKey);
  }
  return undefined;
}

// The formatting bar above a doc's text. Each button writes the Markdown for
// its style, and pressing it again on styled text takes the style off.
export function FormatBar(props: {
  area: RefObject<HTMLTextAreaElement | null>;
  text: string;
  caret: number;
  apply: (edit: Edit) => void;
}) {
  const { area, apply } = props;
  const run = (make: (text: string, start: number, end: number) => Edit | undefined) => {
    const editor = area.current;
    const edit = editor === null ? undefined : make(editor.value, editor.selectionStart, editor.selectionEnd);
    if (edit !== undefined) {
      apply(edit);
    }
  };
  const history = (command: 'undo' | 'redo') => {
    area.current?.focus();
    document.execCommand(command);
  };
  const current = blockAt(props.text, props.caret);
  const buttons: Array<{ label: string; name: string; className?: string; make: Parameters<typeof run>[0] }> = [
    { label: 'B', name: 'Bold (Ctrl+B)', className: 'formatBold', make: (t, s, e) => toggleInline(t, s, e, '**') },
    { label: 'I', name: 'Italic (Ctrl+I)', className: 'formatItalic', make: (t, s, e) => toggleInline(t, s, e, '*') },
    { label: 'S', name: 'Strikethrough', className: 'formatStrike', make: (t, s, e) => toggleInline(t, s, e, '~~') },
    { label: 'List', name: 'Bullet list', make: (t, s, e) => setBlock(t, s, e, 'bullet') },
    { label: '1. List', name: 'Numbered list', make: (t, s, e) => setBlock(t, s, e, 'numbered') },
    { label: 'To-do', name: 'To-do list', make: (t, s, e) => setBlock(t, s, e, 'todo') },
    { label: 'Quote', name: 'Quote', make: (t, s, e) => setBlock(t, s, e, 'quote') },
    { label: 'Code', name: 'Code block', make: toggleCodeBlock },
    { label: 'Link', name: 'Link', make: toggleLink },
  ];
  return (
    <div className="formatBar" role="toolbar" aria-label="Formatting">
      <select
        aria-label="Style"
        title="Style"
        value={STYLES.some((style) => style.block === current) ? current : 'text'}
        onChange={(event) => {
          const block = STYLES.find((style) => style.block === event.target.value)?.block ?? 'text';
          run((text, start, end) => {
            const now = blockAt(text, start);
            if (block !== 'text') {
              return setBlock(text, start, end, block);
            }
            // Text takes the line's own style off; a plain line stays as it is.
            return now === 'text' ? undefined : setBlock(text, start, end, now);
          });
        }}
      >
        {STYLES.map((style) => (
          <option key={style.block} value={style.block}>
            {style.label}
          </option>
        ))}
      </select>
      {buttons.map((button) => (
        <button
          key={button.name}
          type="button"
          className={button.className}
          title={button.name}
          aria-label={button.name}
          // Keeps the selection in the text while the button is pressed.
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          onClick={() => {
            run(button.make);
          }}
        >
          {button.label}
        </button>
      ))}
      <button
        type="button"
        title="Undo (Ctrl+Z)"
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        onClick={() => {
          history('undo');
        }}
      >
        Undo
      </button>
      <button
        type="button"
        title="Redo (Ctrl+Shift+Z)"
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        onClick={() => {
          history('redo');
        }}
      >
        Redo
      </button>
    </div>
  );
}
