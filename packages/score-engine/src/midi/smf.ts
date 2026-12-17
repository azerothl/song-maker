// Standard MIDI key signature (signed sf from -7 to +7; mi selects the row).
const tonics = {
  major: ["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"],
  minor: ["Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#", "G#", "D#", "A#"],
};

export function sharpFlatToTonic(sf: number, mode: keyof typeof tonics): string {
  return tonics[mode][Math.max(-7, Math.min(7, sf)) + 7]!;
}

export function tonicModeToSf(tonic: string, mode: keyof typeof tonics): number {
  const index = tonics[mode].indexOf(tonic);
  return index < 0 ? 0 : index - 7;
}

/** Write complete chunks without passing the track's bytes as function arguments. */
export function assembleSmf(format: 0 | 1, ppq: number, tracks: number[][]): Uint8Array {
  const bytes = new Uint8Array(tracks.reduce((n, track) => n + 8 + track.length, 14));
  const view = new DataView(bytes.buffer);
  bytes.set([0x4d, 0x54, 0x68, 0x64]); // MThd
  view.setUint32(4, 6);
  view.setUint16(8, format);
  view.setUint16(10, tracks.length);
  view.setUint16(12, ppq);
  let offset = 14;
  for (const track of tracks) {
    bytes.set([0x4d, 0x54, 0x72, 0x6b], offset); // MTrk
    view.setUint32(offset + 4, track.length);
    bytes.set(track, offset + 8);
    offset += 8 + track.length;
  }
  return bytes;
}
