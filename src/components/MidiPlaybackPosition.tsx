import { useEffect, useRef } from "react";
import { subscribePlaybackPosition } from "../lib/playbackPosition";
import { t } from "../ui/i18n";

export function MidiPlaybackPosition({ current, duration, onSeek }: {
  current: number;
  duration: number;
  onSeek?: (seconds: number) => void;
}) {
  const slider = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (slider.current) slider.current.valueAsNumber = current;
  }, [current, duration]);
  useEffect(() => subscribePlaybackPosition(seconds => {
    if (slider.current) slider.current.valueAsNumber = seconds;
  }), []);

  return <input ref={slider} type="range" className="studio-midi-position"
    aria-label={t("production.midi.position")}
    min={0} max={duration || 1} step={0.01} defaultValue={current}
    disabled={!onSeek} onChange={event => onSeek?.(event.currentTarget.valueAsNumber)} />;
}
