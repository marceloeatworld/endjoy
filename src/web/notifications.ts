import { useEffect, useRef } from 'react';

import { QUIET_FOREVER } from '../shared/protocol.ts';
import type { Conversation, Project } from '../shared/protocol.ts';

// System notifications, chosen on each device and kept in its browser storage.
export const NOTICES = ['message', 'decision'] as const;
export type Notice = (typeof NOTICES)[number];

const KEY = 'endjoy.notify.';
export const NOTICE_NAMES: Record<Notice, string> = {
  message: 'A reply arrives',
  decision: 'An agent is waiting for you',
};

// On unless this device turned it off; nothing shows before the browser allows it.
export function noticeOn(notice: Notice): boolean {
  return localStorage.getItem(KEY + notice) !== 'off';
}

export function setNotice(notice: Notice, on: boolean): void {
  localStorage.setItem(KEY + notice, on ? 'on' : 'off');
}

// The sound when an agent replies or needs a decision: chimes (a short tone,
// or two for a decision), a spoken line naming the conversation, or none.
export const SOUNDS = ['chimes', 'voice', 'off'] as const;
export type Sound = (typeof SOUNDS)[number];
export const SOUND_NAMES: Record<Sound, string> = { chimes: 'Chimes', voice: 'Voice', off: 'Off' };
const SOUND_KEY = 'endjoy.sound';
// Before Voice there was only an on and off switch for chimes.
const OLD_CHIMES_KEY = 'endjoy.chimes';

export function soundChoice(): Sound {
  const stored = localStorage.getItem(SOUND_KEY);
  return SOUNDS.find((sound) => sound === stored) ?? (localStorage.getItem(OLD_CHIMES_KEY) === 'off' ? 'off' : 'chimes');
}
export function setSound(sound: Sound): void {
  localStorage.setItem(SOUND_KEY, sound);
}

export function voiceSupported(): boolean {
  return typeof speechSynthesis !== 'undefined';
}

// Says a short line with the browser's own speech; chimes where it has none.
export function speak(notice: Notice, title: string): void {
  if (!voiceSupported()) {
    chime(notice);
    return;
  }
  // A title is often a sentence; its own end punctuation would break the line.
  const name = title.replace(/[\s.!?:;,]+$/u, '');
  const line = notice === 'decision' ? `${name} needs your decision.` : `${name} has a reply.`;
  const utterance = new SpeechSynthesisUtterance(line);
  utterance.lang = 'en';
  utterance.rate = 1.05;
  speechSynthesis.speak(utterance);
}

export function playSound(sound: Sound, notice: Notice, title: string): void {
  if (sound === 'chimes') {
    chime(notice);
  } else if (sound === 'voice') {
    speak(notice, title);
  }
}

let audio: AudioContext | undefined;
export function chime(notice: Notice): void {
  audio ??= new AudioContext();
  const context = audio;
  void context.resume();
  const notes = notice === 'decision' ? [660, 880] : [784];
  notes.forEach((frequency, index) => {
    const start = context.currentTime + index * 0.16;
    const tone = context.createOscillator();
    const level = context.createGain();
    tone.type = 'sine';
    tone.frequency.value = frequency;
    level.gain.setValueAtTime(0.0001, start);
    level.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
    level.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
    tone.connect(level).connect(context.destination);
    tone.start(start);
    tone.stop(start + 0.5);
  });
}

// Whether Do not disturb is on, from the time the daemon keeps for every device.
export function isQuiet(until: string | undefined): boolean {
  return until !== undefined && (until === QUIET_FOREVER || Date.parse(until) > Date.now());
}

export function notificationsSupported(): boolean {
  return typeof Notification !== 'undefined';
}

// What a change of status calls for, if anything.
function noticeFor(was: Conversation['status'], now: Conversation['status']): Notice | undefined {
  if (now === 'needs-input' && was !== 'needs-input') {
    return 'decision';
  }
  if (was === 'working' && (now === 'ready' || now === 'watching')) {
    return 'message';
  }
  return undefined;
}

// When an agent replies or needs a decision: a system notification while this
// window is hidden or not in front (selecting it opens the conversation), and
// the chosen sound unless the user is looking at that conversation. Do not
// disturb silences both.
export function useNotifications(
  conversations: Record<string, Array<Conversation>>,
  projects: Array<Project>,
  openId: string | undefined,
  quietUntil: string | undefined,
  open: (conversation: Conversation) => void,
): void {
  // Statuses as last seen, by conversation. A conversation seen for the first
  // time (a list arriving) notifies nothing.
  const seen = useRef(new Map<string, Conversation['status']>());
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    const away = document.hidden || !document.hasFocus();
    const allowed = notificationsSupported() && Notification.permission === 'granted';
    for (const list of Object.values(conversations)) {
      for (const conversation of list) {
        const was = seen.current.get(conversation.id);
        seen.current.set(conversation.id, conversation.status);
        const notice = was === undefined ? undefined : noticeFor(was, conversation.status);
        if (notice === undefined || !noticeOn(notice) || isQuiet(quietUntil)) {
          continue;
        }
        if (away || conversation.id !== openId) {
          playSound(soundChoice(), notice, conversation.title);
        }
        if (!away || !allowed) {
          continue;
        }
        const project = projects.find((each) => each.id === conversation.projectId)?.name ?? '';
        const shown = new Notification(conversation.title, {
          body: notice === 'decision' ? `Needs a decision in ${project}.` : `New reply in ${project}.`,
          // A newer notice about the same conversation replaces the older one.
          tag: conversation.id,
        });
        shown.addEventListener('click', () => {
          window.focus();
          openRef.current(conversation);
          shown.close();
        });
      }
    }
  }, [conversations, projects, openId, quietUntil]);
}
