// Sticky notes: the card a note is written in, and the project's Notes list.

import { useState } from 'react';
import type { ReactNode } from 'react';

import type { ClientMessage, Conversation, Note } from '../shared/protocol.ts';

type Send = (message: ClientMessage) => void;

// What a note puts in a message: the quoted words, then the note.
export function noteForReply(note: { quote?: string | undefined; text: string }): string {
  const quote =
    note.quote === undefined
      ? ''
      : `${note.quote
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')}\n\n`;
  return `${quote}${note.text}`;
}

// A note being written or one already saved. Enter starts a new line; Ctrl or
// Cmd + Enter, or selecting elsewhere, saves; Escape restores the text, and on a
// new note with nothing typed, drops it.
export function NoteCard(props: {
  // Set on a saved note, so selecting its highlighted words can find it.
  noteId?: string | undefined;
  text: string;
  quote?: string | undefined;
  isNew: boolean;
  onSave: (text: string) => void;
  onDiscard: () => void;
  onRemove?: (() => void) | undefined;
  onAddToReply?: (() => void) | undefined;
  footer?: ReactNode;
}) {
  const [text, setText] = useState(props.text);
  // Escape drops what was typed; the blur that follows must not save it.
  const [cancelled, setCancelled] = useState(false);
  return (
    <div className="stickyNote" data-note-id={props.noteId}>
      {props.onRemove && (
        <button type="button" className="quiet noteRemove" aria-label="Delete note" title="Delete note" onClick={props.onRemove}>
          ×
        </button>
      )}
      {props.quote !== undefined && <blockquote>{props.quote}</blockquote>}
      <textarea
        aria-label="Note"
        placeholder="Write a note"
        value={text}
        autoFocus={props.isNew}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        onChange={(event) => {
          setCancelled(false);
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setCancelled(true);
            setText(props.text);
            if (props.isNew && text.trim() === '') {
              props.onDiscard();
            } else {
              event.currentTarget.blur();
            }
          }
        }}
        onBlur={() => {
          const kept = text.trim();
          if (cancelled || kept === '') {
            setText(props.text);
            if (props.isNew) {
              props.onDiscard();
            }
          } else if (props.isNew || kept !== props.text) {
            props.onSave(kept);
          }
        }}
      />
      {(props.onAddToReply !== undefined || props.footer !== undefined) && (
        <div className="noteFooter">
          {props.footer}
          {props.onAddToReply && !props.isNew && (
            <button type="button" className="quiet" onClick={props.onAddToReply}>
              Add to reply
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const DAY_MS = 86_400_000;

function dayName(day: string, today: string, yesterday: string): string {
  if (day === today) {
    return 'Today';
  }
  if (day === yesterday) {
    return 'Yesterday';
  }
  return new Date(`${day}T12:00:00`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function localDay(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Every note of the project under the day it was taken, newest day first, with
// New note... for one tied to no message.
export function NotesList(props: {
  projectId: string;
  notes: Array<Note>;
  conversations: Array<Conversation>;
  onOpenConversation: (conversation: Conversation) => void;
  send: Send;
  readOnly: boolean;
  // The time now, from the app's clock.
  now: number;
}) {
  const { projectId, send } = props;
  const [writing, setWriting] = useState(false);
  const today = localDay(new Date(props.now).toISOString());
  const yesterday = localDay(new Date(props.now - DAY_MS).toISOString());
  const days = [...new Set(props.notes.map((note) => localDay(note.createdAt)))].toSorted().toReversed();
  if (!days.includes(today) && !props.readOnly) {
    days.unshift(today);
  }
  return (
    <section className="notesList">
      <h2>Notes</h2>
      {props.notes.length === 0 && !writing && (
        <p className="empty">
          No notes yet. Select words in a reply and choose Add note, use Note in a conversation, or write one here.
        </p>
      )}
      {days.map((day) => {
        const ofDay = props.notes
          .filter((note) => localDay(note.createdAt) === day)
          .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
        return (
          <div key={day}>
            <h3>
              {dayName(day, today, yesterday)} {ofDay.length > 0 && <span className="hint">({ofDay.length})</span>}
            </h3>
            {day === today && !props.readOnly &&
              (writing ? (
                <NoteCard
                  text=""
                  isNew
                  onSave={(text) => {
                    send({ type: 'note.save', projectId, text });
                    setWriting(false);
                  }}
                  onDiscard={() => {
                    setWriting(false);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="quiet newNote"
                  onClick={() => {
                    setWriting(true);
                  }}
                >
                  New note...
                </button>
              ))}
            {ofDay.map((note) => {
              const conversation = props.conversations.find((each) => each.id === note.conversationId);
              return (
                <NoteCard
                  key={`${note.id}:${note.updatedAt}`}
                  text={note.text}
                  quote={note.quote}
                  isNew={false}
                  onSave={(text) => {
                    send({ type: 'note.save', projectId, id: note.id, text });
                  }}
                  onDiscard={() => {}}
                  onRemove={
                    props.readOnly
                      ? undefined
                      : () => {
                          send({ type: 'note.remove', projectId, id: note.id });
                        }
                  }
                  footer={
                    note.conversationId === undefined ? undefined : conversation ? (
                      <button
                        type="button"
                        className="quiet"
                        onClick={() => {
                          props.onOpenConversation(conversation);
                        }}
                      >
                        {`In ${conversation.title}`}
                      </button>
                    ) : (
                      <span className="hint">From a deleted conversation</span>
                    )
                  }
                />
              );
            })}
          </div>
        );
      })}
    </section>
  );
}
