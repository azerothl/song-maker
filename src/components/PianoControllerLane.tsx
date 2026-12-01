import { useState, type RefObject } from "react";
import type { MidiControllerEvent } from "../lib/score";
import { t } from "../ui/i18n";

const controllerKinds = ["modulation", "sustain", "pitchBend"] as const;

export function PianoControllerLane({ events, scroll, left, visibleWidth, width, pxPerTick, pasteAt, onChange }: {
  events: MidiControllerEvent[];
  scroll: RefObject<HTMLDivElement | null>;
  left: number;
  visibleWidth: number;
  width: number;
  pxPerTick: number;
  pasteAt: number;
  onChange: (events: MidiControllerEvent[]) => void;
}) {
  const [kind, setKind] = useState<MidiControllerEvent["kind"]>("modulation");
  const [selectedId, setSelectedId] = useState<string>();
  const [channel, setChannel] = useState(0);
  const selected = events.find(event => event.id === selectedId && event.kind === kind);
  const limit = kind === "pitchBend" ? 16383 : 127;
  const edit = (patch: Partial<MidiControllerEvent>) => onChange(events.map(event =>
    event.id === selectedId ? { ...event, ...patch } : event));

  function add() {
    const id = crypto.randomUUID();
    onChange([...events, { id, kind, tick: pasteAt, channel: selected?.channel ?? channel,
      value: kind === "pitchBend" ? 8192 : kind === "sustain" ? 127 : 64 }]);
    setSelectedId(id);
  }

  return <div className="piano-controller-lane">
    <div className="piano-quantize-fields">
      <label>{t("production.midi.controllerKind")}
        <select aria-label={t("production.midi.controllerKind")} value={kind} onChange={event => {
          setKind(event.target.value as typeof kind);
          setSelectedId(undefined);
        }}>
          {controllerKinds.map(value => <option key={value} value={value}>{t(`production.midi.controller.${value}`)}</option>)}
        </select>
      </label>
      <label>{t("production.midi.controllerChannel")}
        <input type="number" min={1} max={16} value={(selected?.channel ?? channel) + 1} onChange={event => {
          const next = Math.min(15, Math.max(0, Math.round(Number(event.target.value)) - 1));
          if (selected) edit({ channel: next });
          else setChannel(next);
        }} />
      </label>
      <label>{t("production.midi.controllerTick")}
        <input type="number" min={0} disabled={!selected} value={selected?.tick ?? pasteAt}
          onChange={event => edit({ tick: Math.max(0, Math.round(Number(event.target.value))) })} />
      </label>
      <label>{t("production.midi.controllerValue")}
        <input type="number" min={0} max={limit} disabled={!selected} value={selected?.value ?? ""}
          onChange={event => edit({ value: Math.min(limit, Math.max(0, Math.round(Number(event.target.value)))) })} />
      </label>
      <button type="button" className="btn" onClick={add}>{t("production.midi.controllerAdd")}</button>
      <button type="button" className="btn" disabled={!selected} onClick={() => {
        onChange(events.filter(event => event.id !== selectedId));
        setSelectedId(undefined);
      }}>{t("production.midi.controllerRemove")}</button>
    </div>
    <div ref={scroll} className="piano-velocity-scroll" role="group" aria-label={t("production.midi.controllerLane")}>
      <div className="piano-velocity-track" style={{ width }}>
        {events.filter(event => event.kind === kind && (event.id === selectedId || (
          event.tick * pxPerTick >= left - 240 && event.tick * pxPerTick <= left + visibleWidth + 240
        ))).map(event => (
          <button key={event.id} type="button" className="piano-velocity-bar"
            style={{ left: event.tick * pxPerTick, height: `${Math.max(14, event.value / limit * 100)}%` }}
            aria-pressed={event.id === selectedId}
            aria-label={t("production.midi.controllerEvent", { channel: event.channel + 1, tick: event.tick, value: event.value })}
            onClick={() => setSelectedId(event.id)} />
        ))}
      </div>
    </div>
  </div>;
}
