// Marks the words a sticky note quotes inside its reply, with the CSS Custom
// Highlight API so the reply's own elements stay untouched.

export const NOTE_HIGHLIGHT = 'endjoy-note';

// The range of `quote` in the text under `root`, ignoring whitespace: a
// selection across paragraphs reads with line breaks the text nodes do not have.
function rangeOf(root: Element, quote: string): Range | undefined {
  const wanted = quote.replaceAll(/\s+/gu, '');
  if (wanted === '') {
    return undefined;
  }
  const places: Array<{ node: Node; offset: number }> = [];
  let compact = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    for (let offset = 0; offset < text.length; offset++) {
      if (!/\s/u.test(text.charAt(offset))) {
        compact += text.charAt(offset);
        places.push({ node, offset });
      }
    }
  }
  const at = compact.indexOf(wanted);
  const first = places[at];
  const last = places[at + wanted.length - 1];
  if (at === -1 || first === undefined || last === undefined) {
    return undefined;
  }
  const range = document.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset + 1);
  return range;
}

// Highlights each note's quoted words in `container` and returns the range of
// each note found, by note id.
export function highlightNotes(
  container: Element,
  notes: Array<{ id: string; eventId?: string | undefined; quote?: string | undefined }>,
): Map<string, Range> {
  const ranges = new Map<string, Range>();
  for (const note of notes) {
    if (note.eventId === undefined || note.quote === undefined) {
      continue;
    }
    const reply = container.querySelector(`[data-event-id="${CSS.escape(note.eventId)}"] .replyText`);
    const range = reply === null ? undefined : rangeOf(reply, note.quote);
    if (range !== undefined) {
      ranges.set(note.id, range);
    }
  }
  CSS.highlights.set(NOTE_HIGHLIGHT, new Highlight(...ranges.values()));
  return ranges;
}

// The note whose highlighted words are under the point, if any.
export function noteAt(ranges: Map<string, Range>, x: number, y: number): string | undefined {
  for (const [id, range] of ranges) {
    for (const box of range.getClientRects()) {
      if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
        return id;
      }
    }
  }
  return undefined;
}
