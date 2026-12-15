// Ready-made workflows to start from. Adding one saves an ordinary workflow
// in a collection named after its category; it runs on demand, and a
// suggested schedule is only a hint the user can set themselves.

export const CATEGORIES = [
  'Daily',
  'Computer',
  'Shipping',
  'Code health',
  'Writing',
  'Research',
  'Marketing',
  'Fun',
] as const;

export type Category = (typeof CATEGORIES)[number];

export type GalleryWorkflow = {
  id: string;
  title: string;
  category: Category;
  description: string;
  suggested?: string;
  featured?: boolean;
  instructions: string;
};

export const GALLERY: Array<GalleryWorkflow> = [
  {
    id: 'design-workshop',
    title: 'Compare design directions',
    category: 'Shipping',
    featured: true,
    description: 'Build working versions of one screen next to each other, pick one, then apply it to the product.',
    instructions: `Help me redesign the part of the product I name. If I have not named one, ask me which screen or component to work on and what bothers me about it.

1. Read the code of that part and note what it has to show and do.
2. Build one page in the project, outside the product's own pages, that shows several different design directions for it, next to each other. Make each one work with real content: buttons respond, lists scroll, forms take input. Give each a short name and one line on its idea.
3. Start that page with the project's dev server, register the process, and tell me where to open it.
4. Ask me which direction I prefer and what to change. Refine the one I pick on the same page and ask again.
5. Change the product itself only once I clearly say to apply a direction. Then apply it, remove the comparison page, and list the files you changed.`,
  },
  {
    id: 'morning-briefing',
    title: 'Morning briefing',
    category: 'Daily',
    featured: true,
    suggested: 'Every weekday at 8:30 AM',
    description: 'A short note on what changed in the project since yesterday and what is waiting.',
    instructions: `Write my morning briefing for this project.

- Read the commits since yesterday morning, on every branch, and the uncommitted changes.
- Read the docs that changed since then.
- Look for TODO and FIXME comments added since then.

Save a doc named Briefings/ followed by today's date (such as Briefings/2026-03-14) with three short parts: what changed, what looks unfinished, and what I could do first today. Keep it under 300 words and link to files by path. Change nothing else.`,
  },
  {
    id: 'end-of-day',
    title: 'End of day notes',
    category: 'Daily',
    suggested: 'Every weekday at 6:00 PM',
    description: 'Capture where today stopped, so tomorrow starts quickly.',
    instructions: `Write my end of day notes for this project.

Look at today's commits, the uncommitted changes and the conversations of this project that ran today. Save a doc named Notes/ followed by today's date with: what got done, what is half done (with the files involved), and the first thing to do tomorrow, written as one concrete step. Do not commit or change any file other than that doc.`,
  },
  {
    id: 'disk-space',
    title: 'Find what fills the disk',
    category: 'Computer',
    description: 'List the biggest folders and the safe things to clear, without deleting anything on your own.',
    instructions: `Find out what takes the most space on this computer.

1. List the 15 biggest folders in my home folder, with their sizes.
2. Point out the ones that are usually safe to clear: package caches, build output, old downloads, trash, container images. Say which command would clear each one.
3. Ask me which ones to clear. Delete nothing until I answer, and then only what I chose.`,
  },
  {
    id: 'computer-checkup',
    title: 'Computer checkup',
    category: 'Computer',
    suggested: 'Every Monday at 9:00 AM',
    description: 'Free disk space, memory, long-running programs and pending updates, in one report.',
    instructions: `Give this computer a checkup and report, without changing anything.

Check: free disk space on each drive, memory in use and what uses the most, programs that have run for more than a day, and whether system or package updates are waiting. Save the report as a doc named Checkups/ followed by today's date, starting with anything that needs my attention.`,
  },
  {
    id: 'prepare-release',
    title: 'Prepare a release',
    category: 'Shipping',
    featured: true,
    description: 'Tests, build, changelog and release notes, ready for you to tag.',
    instructions: `Prepare the next release of this project.

1. Run the tests and the build. If either fails, stop and tell me what failed.
2. List the commits since the latest tag and sort them into new features, fixes and other changes.
3. Suggest the next version number from those changes, following the project's versioning.
4. Update the changelog file if the project has one, in its existing style.
5. Save draft release notes, written for users rather than developers, as a doc named Releases/ followed by the version.
6. Ask me before creating a tag, pushing, or publishing anything.`,
  },
  {
    id: 'try-first-minutes',
    title: 'Test the onboarding as a newcomer',
    category: 'Shipping',
    description: 'Go through the product as a new user would and note every stumble.',
    instructions: `Use this product the way someone who has never seen it would, from the very first screen.

Start it the way the README says. Follow the first steps a new user would take, with no knowledge of the code. Note every place where you had to guess, wait, read an error, or look at the code to continue. Save the notes as a doc named First five minutes, most serious first, each with what happened and a suggested fix. Fix nothing yet.`,
  },
  {
    id: 'dependency-check',
    title: 'Weekly dependency check',
    category: 'Code health',
    suggested: 'Every Monday at 9:00 AM',
    description: 'Update the safe dependency versions, run the tests, and report the rest.',
    instructions: `Check this project's dependencies.

1. List the outdated dependencies with their current and latest versions.
2. Update only patch and minor versions, then run the tests and the build.
3. If something breaks, undo that update and note it.
4. Do not commit. Tell me what you updated, what you left and why, and which major updates are waiting, with a line on what each would change.`,
  },
  {
    id: 'dead-code',
    title: 'Find dead code',
    category: 'Code health',
    description: 'Files, exports and functions nothing uses, listed for you to confirm.',
    instructions: `Find code in this project that nothing uses anymore: files never imported, exported names never imported, functions never called, and dependencies never loaded.

Check each finding by searching the whole project, including tests, scripts and configuration. Save the list as a doc named Dead code, grouped by how sure you are. Ask me before deleting anything, then delete only what I confirm and run the tests.`,
  },
  {
    id: 'readme-refresh',
    title: 'Bring the README up to date',
    category: 'Writing',
    description: 'Compare the README with the code and fix what no longer matches.',
    instructions: `Check this project's README against the code as it is now.

Try every command it gives. Compare the features, options, file names and requirements it mentions with the code. Fix what is out of date, add what is missing that a new user needs on the first day, and keep the README's tone and structure. Show me the changes and a list of anything you were unsure about.`,
  },
  {
    id: 'weekly-update',
    title: 'Draft a weekly progress note',
    category: 'Writing',
    suggested: 'Every Friday at 4:00 PM',
    description: 'A short update for teammates, from this week\'s commits and docs.',
    instructions: `Write this week's update on the project for my teammates.

Read the commits of the last seven days and the docs that changed. Write it for people who do not read the code: what shipped, what is in progress, what is blocked and on what. Under 250 words, no commit hashes. Save it as a doc named Updates/ followed by today's date.`,
  },
  {
    id: 'research-question',
    title: 'Research a question',
    category: 'Research',
    description: 'Look something up properly and keep the answer, with its sources, as a doc.',
    instructions: `Ask me what I want to find out and why, if I have not said.

Search for it, read the sources themselves rather than summaries of them, and prefer official documentation and primary sources. Save a doc named Research/ followed by a short title, with: the answer in a few lines, the evidence for it, where sources disagree, and every source with its link. Say plainly what you could not confirm.`,
  },
  {
    id: 'compare-options',
    title: 'Compare libraries',
    category: 'Research',
    description: 'Three options for a job, compared on what matters for this project.',
    instructions: `Help me choose a library or tool. Ask me what it is for, if I have not said.

Find three serious options. For each, check: how well it fits this project's language and setup, how active its maintenance is, its license, its size, and what using it would look like in this code, with a short example. Save the comparison as a doc named Research/ followed by the job, ending with your recommendation and the reason.`,
  },
  {
    id: 'launch-plan',
    title: 'Write a launch plan',
    category: 'Marketing',
    description: 'Who it is for, what to say, where to say it, and a week-by-week plan.',
    instructions: `Write a launch plan for this product. First ask me who it is for, what makes it different, and when I want to launch, unless the docs already say.

Read the code and docs to understand what it does. Save a doc named Launch plan with: the audience, the one-sentence pitch, three messages to repeat, the places to announce it, and a plan from four weeks before launch to two weeks after, with one owner and one deliverable per item.`,
  },
  {
    id: 'about-page',
    title: 'Draft an About page',
    category: 'Marketing',
    description: 'A plain, specific About page drafted from what the product really does.',
    instructions: `Draft an About page for this product.

Read the code and docs to learn what it does and for whom. Ask me for anything only I know, such as who made it and why. Write in plain words, with specific examples of what someone can do with it, and without claims the code does not back. Save the draft as a doc named About page.`,
  },
  {
    id: 'tiny-game',
    title: 'Make a tiny game',
    category: 'Fun',
    description: 'A small browser game, built in a folder of its own and started for you to play.',
    instructions: `Make a small game I can play in the browser. Ask me what kind of game I would like, or surprise me if I say so.

Put it in a new folder named game, in plain HTML, CSS and JavaScript with no build step. Keep it to one screen with a score and a way to restart. Start a local server for it, register the process, and tell me where to open it. Touch nothing outside that folder.`,
  },
];
