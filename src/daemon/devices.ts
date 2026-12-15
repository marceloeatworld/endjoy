import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { AccessSchema } from '../shared/protocol.ts';
import type { Access, Device } from '../shared/protocol.ts';
import { isMissing, writeFileWhole } from './store.ts';
import { newId, now } from './turn.ts';

// The devices allowed to connect from outside this computer.
//
// A device pairs once with a short code shown on this computer and receives a
// long random token. Only a hash of the token is stored here, so reading this
// file does not let anyone connect.

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CODE_LIFETIME_MS = 5 * 60 * 1000;
const MAX_WRONG_CODES = 5;
const TOKEN_BYTES = 32;
const MAX_NAME_CHARS = 80;

const Stored = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    pairedAt: z.string(),
    lastSeenAt: z.string().optional(),
    tokenHash: z.string(),
    // Devices paired before levels existed keep full access.
    access: AccessSchema.default('full'),
  }),
);

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class Devices {
  private readonly file: string;
  private devices: z.infer<typeof Stored> = [];
  private pairing: { code: string; expiresAt: number; wrong: number } | undefined;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'devices.json');
  }

  async load(): Promise<void> {
    try {
      this.devices = Stored.parse(JSON.parse(await readFile(this.file, 'utf8')));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }

  private async save(): Promise<void> {
    await mkdir(join(this.file, '..'), { recursive: true });
    // Readable by this user only: the file decides who may connect.
    await writeFileWhole(this.file, `${JSON.stringify(this.devices, null, 2)}\n`, 0o600);
  }

  list(): Array<Device> {
    return this.devices.map(({ id, name, pairedAt, lastSeenAt, access }) => ({ id, name, pairedAt, lastSeenAt, access }));
  }

  activePairing(): { code: string; expiresAt: string } | undefined {
    if (!this.pairing || this.pairing.expiresAt < Date.now()) {
      this.pairing = undefined;
      return undefined;
    }
    return { code: this.pairing.code, expiresAt: new Date(this.pairing.expiresAt).toISOString() };
  }

  // Makes a new code, valid for five minutes and for one device.
  startPairing(): void {
    const bytes = randomBytes(CODE_LENGTH);
    const code = [...bytes].map((byte) => CODE_CHARS[byte % CODE_CHARS.length]).join('');
    this.pairing = { code, expiresAt: Date.now() + CODE_LIFETIME_MS, wrong: 0 };
  }

  // Pairs a device that sent a code. Returns its token, or undefined if the code
  // is wrong or expired. After a few wrong tries the code stops working.
  async pair(code: string, name: string): Promise<string | undefined> {
    const active = this.activePairing();
    if (!this.pairing || !active) {
      return undefined;
    }
    if (!sameText(code.trim().toUpperCase(), active.code)) {
      this.pairing.wrong += 1;
      if (this.pairing.wrong >= MAX_WRONG_CODES) {
        this.pairing = undefined;
      }
      return undefined;
    }
    this.pairing = undefined;
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    this.devices.push({
      id: newId(),
      name: name.trim().slice(0, MAX_NAME_CHARS) || 'Device',
      pairedAt: now(),
      tokenHash: hash(token),
      access: 'full',
    });
    await this.save();
    return token;
  }

  // The id of the paired device the token belongs to, or undefined.
  check(token: string | null): string | undefined {
    if (token === null || token === '') {
      return undefined;
    }
    const wanted = hash(token);
    const device = this.devices.find((candidate) => sameText(candidate.tokenHash, wanted));
    if (device) {
      device.lastSeenAt = now();
    }
    return device?.id;
  }

  // A device's level, or undefined once it is removed.
  access(deviceId: string): Access | undefined {
    return this.devices.find((device) => device.id === deviceId)?.access;
  }

  async setAccess(deviceId: string, access: Access): Promise<void> {
    const device = this.devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
      throw new Error('That device is no longer paired.');
    }
    device.access = access;
    await this.save();
  }

  async remove(deviceId: string): Promise<void> {
    this.devices = this.devices.filter((device) => device.id !== deviceId);
    await this.save();
  }
}
