import type { Attachment, Mention, Project } from '../shared/protocol.ts';
import type { Conversations } from './conversations.ts';
import { listDocs, listFiles, pathInTree, readDoc, treeFor } from './files.ts';
import { chainedInstructions } from './workflows.ts';
import type { Workflows } from './workflows.ts';

// The @ picker: finding things of a project by name, and turning the ones a
// message mentions into what the agent is given.

const MAX_RESULTS = 20;
const MAX_FILES_LISTED = 5000;
// Text of a mentioned doc, workflow or conversation handed to the agent.
const MAX_NOTE_CHARS = 20_000;

export interface MentionSources {
  dataDir: string;
  conversations: Conversations;
  workflows: Workflows;
}

// Every file of the project by relative path: what git tracks or would track,
// or the top level of a folder that is not a repository.
async function projectFiles(project: Project): Promise<Array<string>> {
  const child = Bun.spawn(['git', 'ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: project.path,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) === 0) {
    return output.split('\n').filter((path) => path !== '').slice(0, MAX_FILES_LISTED);
  }
  const top = await listFiles(await treeFor('', project, false), '');
  return top.filter((entry) => !entry.dir).map((entry) => entry.name);
}

export async function searchMentions(
  sources: MentionSources,
  project: Project,
  query: string,
): Promise<Array<Mention>> {
  const wanted = query.toLowerCase();
  const docs = await listDocs(await treeFor(sources.dataDir, project, true));
  const all: Array<Mention> = [
    ...docs.map((name) => ({ kind: 'doc' as const, ref: name, label: name })),
    // A workflow waiting for review on the computer cannot be added to a message.
    ...(await sources.workflows.list(project.id))
      .filter((workflow) => workflow.review !== true)
      .map((workflow) => ({
      kind: 'workflow' as const,
      ref: workflow.id,
      label: workflow.title || 'Untitled workflow',
    })),
    ...(await sources.conversations.list(project.id)).map((conversation) => ({
      kind: 'conversation' as const,
      ref: conversation.id,
      label: conversation.title,
    })),
    ...(await projectFiles(project)).map((path) => ({ kind: 'file' as const, ref: path, label: path })),
  ];
  const matching = all.filter((item) => item.label.toLowerCase().includes(wanted));
  // Names that start with what was typed come before names that only contain it.
  return matching
    .toSorted(
      (a, b) =>
        Number(b.label.toLowerCase().startsWith(wanted)) - Number(a.label.toLowerCase().startsWith(wanted)),
    )
    .slice(0, MAX_RESULTS);
}

// What the agent gets for each mention: the path of a file, or the text of a
// doc, a workflow or another conversation.
export async function resolveMentions(
  sources: MentionSources,
  project: Project,
  mentions: Array<Mention>,
): Promise<Array<Attachment>> {
  return Promise.all(
    mentions.map(async (mention): Promise<Attachment> => {
      const name = `@${mention.label}`;
      if (mention.kind === 'file') {
        const path = await pathInTree(await treeFor(sources.dataDir, project, false), mention.ref);
        return { name, path };
      }
      let note: string;
      if (mention.kind === 'doc') {
        const content = await readDoc(await treeFor(sources.dataDir, project, true), mention.ref);
        note = `Doc "${mention.ref}":\n${content}`;
      } else if (mention.kind === 'workflow') {
        const all = await sources.workflows.list(project.id);
        const workflow = all.find((item) => item.id === mention.ref);
        if (!workflow) {
          throw new Error(`The workflow ${mention.label} no longer exists.`);
        }
        if (workflow.review === true) {
          throw new Error(`The workflow ${mention.label} needs review on the computer endjoy runs on first.`);
        }
        note = `Workflow "${workflow.title}". Follow these instructions:\n${chainedInstructions(workflow, all)}`;
      } else {
        const { conversation, events } = await sources.conversations.open(project.id, mention.ref);
        const said = events.flatMap((event) => {
          if (event.kind === 'user') {
            return [`User: ${event.text}`];
          }
          return event.kind === 'assistant' ? [`Assistant: ${event.text}`] : [];
        });
        note = `Another conversation in this project, "${conversation.title}":\n${said.join('\n\n')}`;
      }
      const left = note.length - MAX_NOTE_CHARS;
      const hint = mention.kind === 'doc' ? ' read_doc returns the whole doc.' : '';
      return {
        name,
        path: '',
        note:
          left > 0
            ? `${note.slice(0, MAX_NOTE_CHARS)}\n\n[Cut off here: ${left} more characters were left out.${hint}]`
            : note,
      };
    }),
  );
}
