/**
 * Web MIDI input helpers (#96).
 */

import type { MidiControllerEvent } from "@song-maker/score-engine";

export type MidiInputDevice = {
  id: string;
  name: string;
};

export type MidiNoteMessage = {
  type: "noteon" | "noteoff";
  pitch: number;
  velocity: number;
  channel: number;
  timeStamp: number;
};

type MidiControllerMessage = Omit<MidiControllerEvent, "tick" | "id"> & {
  type: "controller";
  timeStamp: number;
};

type MidiInputMessage = MidiNoteMessage | MidiControllerMessage;

export async function requestMidiAccess(): Promise<MIDIAccess | null> {
  if (typeof navigator === "undefined" || !navigator.requestMIDIAccess) {
    return null;
  }
  try {
    return await navigator.requestMIDIAccess({ sysex: false });
  } catch {
    return null;
  }
}

export function listMidiInputs(access: MIDIAccess | null): MidiInputDevice[] {
  if (!access) return [];
  const out: MidiInputDevice[] = [];
  access.inputs.forEach((input) => {
    if (input.state === "disconnected") return;
    out.push({
      id: input.id,
      name: input.name?.trim() || `MIDI ${input.id.slice(0, 6)}`,
    });
  });
  return out;
}

export function parseMidiMessage(
  data: Uint8Array,
  timeStamp: number,
): MidiInputMessage | null {
  if (data.length < 3 || data[1] > 127 || data[2] > 127) return null;
  const status = data[0]! & 0xf0;
  const channel = data[0]! & 15;
  const pitch = data[1]!;
  const velocity = data.length > 2 ? data[2]! : 0;
  if (status === 0x90) {
    if (velocity === 0) {
      return { type: "noteoff", pitch, velocity: 0, channel, timeStamp };
    }
    return { type: "noteon", pitch, velocity, channel, timeStamp };
  }
  if (status === 0x80) {
    return { type: "noteoff", pitch, velocity, channel, timeStamp };
  }
  if (status === 0xe0) return { type: "controller", kind: "pitchBend", channel, value: pitch | (velocity << 7), timeStamp };
  if (status === 0xb0 && (pitch === 1 || pitch === 64)) return {
    type: "controller", kind: pitch === 1 ? "modulation" : "sustain", channel, value: velocity, timeStamp,
  };
  return null;
}

export type MidiInputSubscription = {
  disconnect: () => void;
};

function findInput(
  access: MIDIAccess,
  deviceId: string,
): MIDIInput | null {
  let found: MIDIInput | null = null;
  access.inputs.forEach((input) => {
    if (input.id === deviceId) found = input;
  });
  return found;
}

export function subscribeMidiInput(
  access: MIDIAccess | null,
  deviceId: string | null,
  onMessage: (msg: MidiInputMessage) => void,
): MidiInputSubscription {
  if (!access || !deviceId) {
    return { disconnect: () => undefined };
  }
  const input = findInput(access, deviceId);
  if (!input) {
    return { disconnect: () => undefined };
  }
  const previous = input.onmidimessage;
  input.onmidimessage = (ev: MIDIMessageEvent) => {
    if (!ev.data) return;
    const msg = parseMidiMessage(new Uint8Array(ev.data), ev.timeStamp);
    if (msg) onMessage(msg);
  };
  return {
    disconnect: () => {
      input.onmidimessage = previous;
    },
  };
}
