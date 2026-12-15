// Keyboard shortcuts that work anywhere in the window, and the list Settings
// shows. A few can be given other keys, saved on this device; the rest are fixed.

import { z } from 'zod';

export const IS_MAC = /Mac|iPhone|iPad/u.test(navigator.userAgent);

// The shortcuts whose keys can be changed, with the keys they start with.
export const REBINDABLE = {
  settings: { name: 'Open or close Settings', keys: 'Mod+Comma' },
  shortcuts: { name: 'Open Keyboard shortcuts in Settings', keys: 'Mod+Slash' },
  complete: { name: 'Complete or reopen the current conversation', keys: 'Mod+Shift+KeyD' },
} as const;
export type RebindableId = keyof typeof REBINDABLE;
const REBINDABLE_IDS: Array<RebindableId> = ['settings', 'shortcuts', 'complete'];

export type ShortcutAction = { kind: 'project'; index: number } | { kind: 'section'; index: number } | { kind: RebindableId };

// Keys are written as modifiers then the key's code, joined by "+": Mod is
// Ctrl on Windows and Linux and Command on a Mac; Ctrl there is Control.
// null means the shortcut was cleared and has no keys.
const KeysSchema = z.string().nullable().optional();
const BindingsSchema = z.object({ settings: KeysSchema, shortcuts: KeysSchema, complete: KeysSchema });
export type Bindings = z.infer<typeof BindingsSchema>;
const BINDINGS_KEY = 'endjoy.shortcuts';

export function readBindings(): Bindings {
  try {
    return BindingsSchema.parse(JSON.parse(localStorage.getItem(BINDINGS_KEY) ?? '{}'));
  } catch {
    return {};
  }
}

export function saveBindings(bindings: Bindings): void {
  localStorage.setItem(BINDINGS_KEY, JSON.stringify(bindings));
}

export function keysOf(bindings: Bindings, id: RebindableId): string | null {
  const chosen = bindings[id];
  return chosen === undefined ? REBINDABLE[id].keys : chosen;
}

// While Settings records new keys, no shortcut fires.
let recording = false;
export function setRecording(on: boolean): void {
  recording = on;
}

// The keys of a press, in the form bindings use.
export function keysOfEvent(event: KeyboardEvent): string {
  const parts: Array<string> = [];
  if (IS_MAC ? event.metaKey : event.ctrlKey) {
    parts.push('Mod');
  }
  if (IS_MAC ? event.ctrlKey : event.metaKey) {
    parts.push(IS_MAC ? 'Ctrl' : 'Meta');
  }
  if (event.altKey) {
    parts.push('Alt');
  }
  if (event.shiftKey) {
    parts.push('Shift');
  }
  parts.push(event.code);
  return parts.join('+');
}

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
]);
export function isModifierOnly(event: KeyboardEvent): boolean {
  return MODIFIER_CODES.has(event.code);
}

// Why these keys cannot be a shortcut, or undefined when they can.
export function bindingProblem(keys: string): string | undefined {
  const parts = keys.split('+');
  const code = parts.at(-1) ?? '';
  const functionKey = /^F(?:[1-9]|1\d)$/u.test(code);
  const nonTyping = /^(?:Arrow|Enter$|Tab$|Home$|End$|Page|Insert$)/u.test(code);
  if (functionKey || parts.includes('Mod') || parts.includes('Ctrl') || (parts.includes('Alt') && nonTyping)) {
    return undefined;
  }
  return IS_MAC ? 'Add ⌘, ⌃ or ⌥ to the key, or pick a function key.' : 'Add Ctrl or Alt to the key, or pick a function key.';
}

// Keys used by shortcuts that cannot be changed, with what they do.
const SECTION = 'Go to a section';
function fixedKeys(): Map<string, string> {
  const fixed = new Map<string, string>();
  for (let number = 1; number <= 9; number++) {
    fixed.set(`Mod+Digit${number}`, 'Open a project');
  }
  for (let number = 1; number <= 7; number++) {
    fixed.set(IS_MAC ? `Ctrl+Digit${number}` : `Alt+Digit${number}`, SECTION);
    fixed.set(`Mod+Alt+Digit${number}`, SECTION);
  }
  fixed.set('Mod+KeyS', 'Save the open file');
  fixed.set('Mod+KeyF', 'Find in the open file');
  fixed.set(IS_MAC ? 'Mod+Alt+KeyF' : 'Mod+KeyH', 'Find and replace');
  fixed.set('Mod+KeyG', 'Next match');
  fixed.set('Mod+Shift+KeyG', 'Previous match');
  fixed.set('Mod+Enter', 'Send now');
  return fixed;
}

// What already uses these keys: a changeable shortcut, or a fixed one.
export function keysTakenBy(
  bindings: Bindings,
  keys: string,
  except: RebindableId,
): { id: RebindableId } | { fixed: string } | undefined {
  const id = REBINDABLE_IDS.find((other) => other !== except && keysOf(bindings, other) === keys);
  if (id !== undefined) {
    return { id };
  }
  const fixed = fixedKeys().get(keys);
  return fixed === undefined ? undefined : { fixed };
}

// What a key press asks for, or undefined when it is not a shortcut. A press a
// field already handled (an editor's own Ctrl+/, say) does not count.
export function shortcutOf(event: KeyboardEvent): ShortcutAction | undefined {
  if (recording || event.defaultPrevented || event.repeat || document.querySelector('dialog[open]') !== null) {
    return undefined;
  }
  const keys = keysOfEvent(event);
  const bindings = readBindings();
  const id = REBINDABLE_IDS.find((candidate) => keysOf(bindings, candidate) === keys);
  if (id !== undefined) {
    return { kind: id };
  }
  const match = /^Digit([1-9])$/u.exec(event.code);
  if (match === null) {
    return undefined;
  }
  const number = Number(match[1]);
  if (fixedKeys().get(keys) === SECTION) {
    return { kind: 'section', index: number - 1 };
  }
  return keys === `Mod+Digit${number}` ? { kind: 'project', index: number - 1 } : undefined;
}

const KEY_NAMES = new Map([
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Backslash', '\\'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Minus', '-'],
  ['Equal', '='],
  ['Backquote', '`'],
  ['ArrowUp', '↑'],
  ['ArrowDown', '↓'],
  ['ArrowLeft', '←'],
  ['ArrowRight', '→'],
  ['Enter', IS_MAC ? 'Return' : 'Enter'],
]);
const MODIFIER_NAMES: Record<string, string> = IS_MAC
  ? { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' }
  : { Mod: 'Ctrl+', Meta: 'Meta+', Alt: 'Alt+', Shift: 'Shift+' };
// Mac order is Control, Option, Shift, Command.
const MAC_ORDER = ['Ctrl', 'Alt', 'Shift', 'Mod'];

// Keys as people read them: Ctrl+Shift+D, or ⇧⌘D on a Mac.
export function describeKeys(keys: string | null): string {
  if (keys === null) {
    return 'None';
  }
  const parts = keys.split('+');
  const code = parts.pop() ?? '';
  const key = KEY_NAMES.get(code) ?? code.replace(/^(?:Key|Digit|Numpad)/u, '');
  const modifiers = IS_MAC ? MAC_ORDER.filter((name) => parts.includes(name)) : parts;
  return `${modifiers.map((name) => MODIFIER_NAMES[name] ?? `${name}+`).join('')}${key}`;
}

const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const SHIFT = IS_MAC ? '⇧' : 'Shift+';
const ENTER = IS_MAC ? 'Return' : 'Enter';

export interface ShortcutRow {
  action: string;
  keys: string;
  id?: RebindableId;
}

// Every shortcut by group, the changeable ones with their current keys.
export function shortcutGroups(bindings: Bindings): Array<{ name: string; rows: Array<ShortcutRow> }> {
  const changeable = (id: RebindableId): ShortcutRow => ({
    action: REBINDABLE[id].name,
    keys: describeKeys(keysOf(bindings, id)),
    id,
  });
  return [
    {
      name: 'Moving around',
      rows: [
        { action: 'Open the first to ninth project in the list', keys: `${MOD}1 to ${MOD}9` },
        {
          action: 'Go to Chats, Files, Changes, Workflows, Notes, Processes, Tools',
          keys: IS_MAC ? '⌃1 to ⌃7, or ⌥⌘1 to ⌥⌘7' : 'Alt+1 to Alt+7, or Ctrl+Alt+1 to Ctrl+Alt+7',
        },
        { action: 'Move to the previous or next conversation in the list', keys: '↑ or ↓' },
        changeable('complete'),
        changeable('settings'),
        changeable('shortcuts'),
      ],
    },
    {
      name: 'Writing a message',
      rows: [
        { action: 'Send, or queue it while the agent works', keys: ENTER },
        { action: 'Start a new line', keys: `${SHIFT}${ENTER}` },
        { action: 'While the agent works: send now and let it take it up', keys: `${MOD}${ENTER}` },
      ],
    },
    {
      name: 'Files',
      rows: [
        { action: 'Save the open file', keys: `${MOD}S` },
        { action: 'Find in the open file', keys: `${MOD}F` },
        { action: 'Find and replace', keys: IS_MAC ? '⌥⌘F' : 'Ctrl+H' },
        { action: 'Next or previous match', keys: `${MOD}G or ${SHIFT}${MOD}G` },
      ],
    },
  ];
}

// Mentioned so the browser's own keys are not a surprise.
export const BROWSER_NOTE = `In a browser tab, the browser may keep some of these for itself (${
  IS_MAC ? '⌘1 to ⌘9' : 'Ctrl+1 to Ctrl+9 and Alt+1 to Alt+8'
} switch tabs); the endjoy app gets them all.`;
