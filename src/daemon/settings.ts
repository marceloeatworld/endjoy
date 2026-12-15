import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SettingsSchema } from '../shared/protocol.ts';
import type { Settings } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';

// App-wide settings, kept in settings.json in the data folder.
export class SettingsStore {
  private readonly file: string;
  private settings: Settings = SettingsSchema.parse({});

  constructor(dataDir: string) {
    this.file = join(dataDir, 'settings.json');
  }

  async load(): Promise<void> {
    try {
      this.settings = SettingsSchema.parse(JSON.parse(await readFile(this.file, 'utf8')));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }

  get(): Settings {
    return this.settings;
  }

  async update(changes: Partial<Settings>): Promise<void> {
    this.settings = { ...this.settings, ...changes };
    await mkdir(join(this.file, '..'), { recursive: true });
    await writeFileWhole(this.file, `${JSON.stringify(this.settings, null, 2)}\n`);
  }
}
