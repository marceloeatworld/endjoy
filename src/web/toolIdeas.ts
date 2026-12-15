// Ideas for tools, offered in the tool gallery. Each is a whole request an
// agent can build from; the user can send it as it is or change it first.
export interface ToolIdea {
  name: string;
  kind: 'Files' | 'Media' | 'Computer' | 'Writing' | 'Fun';
  color: string;
  summary: string;
  prompt: string;
}

export const TOOL_KINDS = ['Files', 'Media', 'Computer', 'Writing', 'Fun'] as const;

export const TOOL_IDEAS: Array<ToolIdea> = [
  {
    name: 'Markdown reader',
    kind: 'Files',
    color: '#3d6fb6',
    summary: 'Pick any Markdown file of the project and read it formatted, with its headings to jump to.',
    prompt:
      'Make a tool that lists the Markdown files of this project, opens the one I pick formatted for reading, and shows its headings in a sidebar that jumps to each one. Skip node_modules and hidden folders.',
  },
  {
    name: 'Space finder',
    kind: 'Files',
    color: '#7a5bb5',
    summary: 'See which folders and files of the project take the most room on disk.',
    prompt:
      'Make a tool that shows which folders and files of this project take the most space on disk, largest first, with sizes in KB, MB or GB. Clicking a folder shows what is inside it. Include a Refresh button.',
  },
  {
    name: 'Bulk renamer',
    kind: 'Files',
    color: '#b5733d',
    summary: 'Rename many files of a folder at once, with a preview before anything changes.',
    prompt:
      'Make a tool that renames many files in a folder of this project at once. I pick the folder and give a find text and a replace text (or a numbering pattern); it shows every old and new name first, flags clashes, and renames only when I press Rename. Never touch files outside the project.',
  },
  {
    name: 'Image shrinker',
    kind: 'Media',
    color: '#2f8f83',
    summary: 'Make the pictures of a folder smaller to share or ship, keeping the originals.',
    prompt:
      'Make a tool that lists the images of a folder of this project with their size and dimensions, and makes smaller copies of the ones I pick (a maximum width I choose, and a quality setting), saved next to the originals with -small in the name. Use a tool already installed on this computer, such as ImageMagick, and tell me in the page if none is.',
  },
  {
    name: 'Clip transcriber',
    kind: 'Media',
    color: '#b5466b',
    summary: 'Turn a video or audio file into text with timestamps.',
    prompt:
      'Make a tool that turns a video or audio file of this project into text with timestamps, using a speech-to-text program already installed on this computer, such as whisper. It shows the transcript, lets me copy it, and saves it as a .txt next to the file. If no such program is installed, the page says which one to install.',
  },
  {
    name: 'Agent CLI updater',
    kind: 'Computer',
    color: '#4c8a3f',
    summary: 'See and update the versions of the coding agent command line tools on this computer.',
    prompt:
      'Make a tool that shows the installed versions of the coding agent command line tools on this computer (such as claude, codex and opencode), checks whether newer ones exist, and updates the one I pick with the way it was installed, showing the output as it runs.',
  },
  {
    name: 'Port viewer',
    kind: 'Computer',
    color: '#5d6470',
    summary: 'Which programs listen on which ports of this computer, with a way to stop them.',
    prompt:
      'Make a tool that lists the programs listening on network ports of this computer, with the port, the program name, its process ID and its folder, refreshed every few seconds. Each row has a Stop button that asks before ending the program.',
  },
  {
    name: 'Changelog drafter',
    kind: 'Writing',
    color: '#a5612a',
    summary: 'A draft of release notes from the commits since the last tag.',
    prompt:
      'Make a tool that reads the git commits of this project since the last tag (or a tag I pick) and drafts release notes from them, grouped into Added, Changed and Fixed, in plain words a user understands. I can edit the draft in the page and copy it.',
  },
  {
    name: 'Word counter',
    kind: 'Writing',
    color: '#6a7d2b',
    summary: 'Words, reading time and longest sentences of the project\'s text files.',
    prompt:
      'Make a tool that counts the words of each Markdown and text file of this project, with the reading time, and for the one I pick shows its five longest sentences so I can shorten them.',
  },
  {
    name: 'Focus timer',
    kind: 'Fun',
    color: '#c0453a',
    summary: 'A work timer with breaks, as a single page.',
    prompt:
      'Make a tool, a single page with no server, that runs a focus timer: 25 minutes of work, then a 5-minute break, with a longer break every fourth round. It shows the time left large, plays a short sound at each switch, and counts the rounds done today.',
  },
  {
    name: 'Colour picker',
    kind: 'Fun',
    color: '#8e4fb0',
    summary: 'Build a colour palette and copy it as CSS.',
    prompt:
      'Make a tool, a single page with no server, that builds a colour palette: I pick a base colour and it suggests lighter and darker shades and a few matching colours, shows how text reads on each, and copies the palette as CSS custom properties.',
  },
];
