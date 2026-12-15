import { useEffect, useRef, useState } from 'react';

import type { ClientMessage, Workflow } from '../shared/protocol.ts';
import { CATEGORIES, GALLERY } from './gallery.ts';
import type { Category, GalleryWorkflow } from './gallery.ts';
import { Reply } from './Markdown.tsx';

type Send = (message: ClientMessage) => void;

// The ready-made workflows: Featured, then a shelf per category, a search
// and a page per workflow. Add saves a copy in the project's workflows.
export function Gallery(props: {
  projectId: string;
  workflows: Array<Workflow> | undefined;
  onOpen: (workflow: Workflow) => void;
  onClose: () => void;
  send: Send;
}) {
  const { projectId, send } = props;
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category | undefined>();
  const [detail, setDetail] = useState<GalleryWorkflow | undefined>();
  const [justAdded, setJustAdded] = useState<GalleryWorkflow | undefined>();
  const search = useRef<HTMLInputElement>(null);

  // The gallery opens to be searched or browsed, and so does its list on the
  // way back from a workflow's page.
  useEffect(() => {
    if (detail === undefined) {
      search.current?.focus();
    }
  }, [detail]);

  // A gallery workflow counts as added while the project has a workflow with
  // the same instructions; changing them makes it addable again.
  const addedAs = (entry: GalleryWorkflow) =>
    (props.workflows ?? []).find((workflow) => workflow.instructions === entry.instructions);

  function add(entry: GalleryWorkflow) {
    send({
      type: 'workflow.save',
      projectId,
      title: entry.title,
      instructions: entry.instructions,
      collection: entry.category,
    });
    setJustAdded(entry);
  }

  function addButton(entry: GalleryWorkflow, label: string) {
    const added = addedAs(entry);
    return added === undefined ? (
      <button
        type="button"
        onClick={() => {
          add(entry);
        }}
      >
        {label}
      </button>
    ) : (
      <button
        type="button"
        title="Open it in your workflows."
        onClick={() => {
          props.onOpen(added);
        }}
      >
        Added
      </button>
    );
  }

  const words = query.trim().toLowerCase();
  const matching = GALLERY.filter(
    (entry) =>
      (category === undefined || entry.category === category) &&
      (words === '' ||
        [entry.title, entry.description, entry.category, entry.instructions].some((text) =>
          text.toLowerCase().includes(words),
        )),
  );
  const shelves: Array<[string, Array<GalleryWorkflow>]> =
    words === '' && category === undefined
      ? [
          ['Featured', GALLERY.filter((entry) => entry.featured === true)],
          ...CATEGORIES.map((name): [string, Array<GalleryWorkflow>] => [
            name,
            GALLERY.filter((entry) => entry.category === name),
          ]),
        ]
      : [[category ?? 'Results', matching]];

  const added = justAdded === undefined ? undefined : addedAs(justAdded);

  return (
    <section
      className="gallery"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          if (detail === undefined) {
            props.onClose();
          } else {
            setDetail(undefined);
          }
        }
      }}
    >
      <header className="galleryHead">
        {detail === undefined ? (
          <h2>Workflow gallery</h2>
        ) : (
          <button
            type="button"
            className="linkButton"
            onClick={() => {
              setDetail(undefined);
            }}
          >
            Gallery
          </button>
        )}
        <button type="button" aria-label="Close the gallery" title="Close (Esc)" onClick={props.onClose}>
          x
        </button>
      </header>
      {detail === undefined ? (
        <>
          <input
            ref={search}
            aria-label="Search the gallery"
            placeholder="Search the gallery"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
          <div className="chips" role="group" aria-label="Categories">
            {CATEGORIES.map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={category === name}
                onClick={() => {
                  setCategory(category === name ? undefined : name);
                }}
              >
                {name}
              </button>
            ))}
          </div>
          {matching.length === 0 && <p className="empty">Nothing in the gallery matches.</p>}
          {shelves.map(([name, entries]) =>
            entries.length === 0 ? null : (
              <div key={name} className="shelf">
                <h3>{name}</h3>
                <ul className="cards">
                  {entries.map((entry) => (
                    <li key={entry.id} className="card">
                      <button
                        type="button"
                        className="cardTitle"
                        onClick={() => {
                          setDetail(entry);
                        }}
                      >
                        {entry.title}
                      </button>
                      <p>{entry.description}</p>
                      <div className="cardFoot">
                        <span className="hint">{entry.category}</span>
                        {addButton(entry, 'Add')}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </>
      ) : (
        <article className="galleryDetail">
          <h2>{detail.title}</h2>
          <p className="hint">{detail.category}</p>
          <p>{detail.description}</p>
          {detail.suggested !== undefined && (
            <p className="hint">
              Suggested: {detail.suggested}. It is added to run on demand; set a schedule in the workflow if you
              want one.
            </p>
          )}
          <div className="toolbar">{addButton(detail, 'Add to Workflows')}</div>
          <h3>Instructions</h3>
          <div className="rendered">
            <Reply text={detail.instructions} />
          </div>
        </article>
      )}
      {justAdded !== undefined && added !== undefined && (
        <p className="notice galleryNotice">
          Added {justAdded.title} to Workflows, in {justAdded.category}.{' '}
          <button
            type="button"
            className="linkButton"
            onClick={() => {
              props.onOpen(added);
            }}
          >
            View
          </button>
        </p>
      )}
    </section>
  );
}
