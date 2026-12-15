import { indentWithTab } from '@codemirror/commands';
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { Compartment, EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { basicSetup, EditorView } from 'codemirror';
import { useEffect, useEffectEvent, useRef } from 'react';

// Colours from the page's own variables, so the editor follows light and dark.
const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--bg)', color: 'var(--text)', fontSize: '13px' },
  '.cm-scroller': { fontFamily: 'ui-monospace, monospace', lineHeight: '1.5' },
  '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--muted)', borderRight: '1px solid var(--line)' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--accent) 8%, transparent)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent) !important',
  },
  '.cm-cursor': { borderLeftColor: 'var(--text)' },
});

// Syntax colours readable on both the light and the dark background.
const highlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: 'light-dark(#8a2f9a, #d79bea)' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'light-dark(#a33a1f, #f0a58a)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'light-dark(#22743a, #8fd6a0)' },
  { tag: [tags.comment, tags.meta], color: 'var(--muted)', fontStyle: 'italic' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName)],
    color: 'light-dark(#1f5aa6, #8cbcf5)',
  },
  { tag: [tags.typeName, tags.className, tags.namespace], color: 'light-dark(#0f6e78, #7fd3db)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'light-dark(#5a4a12, #e6cf8a)' },
  { tag: [tags.tagName, tags.heading], color: 'light-dark(#8a2f9a, #d79bea)', fontWeight: 'bold' },
  { tag: tags.invalid, color: 'light-dark(#b00020, #ff8a8a)' },
]);

// A code editor for a project file: highlighting picked from the file name,
// line numbers, search (Ctrl or Cmd+F) and Ctrl or Cmd+S to save.
// `text` is read when the editor is made; later changes come from typing, or
// from `replaced`, which puts new text in when it changes.
export default function CodeEditor(props: {
  path: string;
  text: string;
  // Selected and scrolled to when given.
  line: number | undefined;
  onChange: (text: string) => void;
  onSave: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  // The latest callbacks, for the listeners made once with the editor.
  const changed = useEffectEvent((text: string) => {
    props.onChange(text);
  });
  const saved = useEffectEvent(() => {
    props.onSave();
  });
  // Read only when the editor is made for a file.
  const initial = useEffectEvent(() => props.text);

  useEffect(() => {
    if (!host.current) {
      return;
    }
    const language = new Compartment();
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initial(),
        extensions: [
          basicSetup,
          keymap.of([
            indentWithTab,
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                saved();
                return true;
              },
            },
          ]),
          language.of([]),
          syntaxHighlighting(highlight),
          theme,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              changed(update.state.doc.toString());
            }
          }),
        ],
      }),
    });
    view.current = editor;
    const found = LanguageDescription.matchFilename(languages, props.path.split('/').at(-1) ?? '');
    void found?.load().then((support) => {
      editor.dispatch({ effects: language.reconfigure(support) });
    });
    return () => {
      editor.destroy();
      view.current = undefined;
    };
  }, [props.path]);

  // Text put in from outside, such as a version, replaces what is shown.
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== props.text) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: props.text } });
    }
  }, [props.text]);

  useEffect(() => {
    const editor = view.current;
    if (!editor || props.line === undefined) {
      return;
    }
    const line = editor.state.doc.line(Math.min(Math.max(1, props.line), editor.state.doc.lines));
    editor.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
    editor.focus();
  }, [props.line]);

  return <div ref={host} className="codeEditor" aria-label={`Contents of ${props.path}`} />;
}
