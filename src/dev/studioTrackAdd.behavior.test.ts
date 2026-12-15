import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { importMidiBytes } from "../lib/score";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import type { ViteDevServer } from "vite";
import { startCaptureViteServer, stopCaptureViteServer } from "./captureViteServer";

let server: ViteDevServer;
let browser: Browser;
let baseUrl: string;

before(async () => {
  server = await startCaptureViteServer(0);
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Vite n’a pas exposé son port de capture.");
  }
  baseUrl = `http://127.0.0.1:${address.port}/studio-track-add-capture.html`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (server) await stopCaptureViteServer(server);
});

describe("ajout de piste dans Studio", () => {
  for (const [locale, width, height] of [["fr", 960, 640], ["en", 1440, 900]] as const) {
    it(`${locale}: first take stays usable at ${width}×${height}, even after an error and reopening`, async () => {
      const page = await browser.newPage({ viewport: { width, height } });
      try {
        await page.addInitScript((lang) => {
          localStorage.setItem("song-maker.locale", lang);
          navigator.mediaDevices.getUserMedia = async () => {
            throw new DOMException("Test", "NotAllowedError");
          };
        }, locale);
        await page.goto(baseUrl);
        const firstTake = page.locator(".studio-empty-actions").getByRole("button", {
          name: locale === "fr" ? "Enregistrer une piste" : "Record a track",
        });
        await firstTake.press("Enter");
        const actions = page.locator(".record-actions");
        const visibleControl = async () => {
          const canHit = await actions.getByRole("button").first().evaluate((btn) => {
            const rect = btn.getBoundingClientRect();
            const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return rect.y >= 0 && rect.bottom <= window.innerHeight && btn.contains(top);
          });
          assert.equal(canHit, true, "Record controls must not be clipped below the player");
        };
        await page.waitForFunction(() => document.activeElement?.id === "record-panel-title");
        await visibleControl();
        await actions.getByRole("button").press("Enter");
        const error = page.locator(".record-panel").getByRole("alert");
        await error.waitFor();
        assert.match(await error.innerText(), locale === "fr" ? /Autorisez-le/ : /Allow it/);
        await visibleControl();
        await page.locator(".record-panel-header button").press("Enter");
        await page.waitForFunction(() => document.activeElement?.closest(".studio-empty-actions") != null);
        assert.ok(await firstTake.evaluate((el) => el === document.activeElement));

        await firstTake.click();
        await page.evaluate(() => window.__captureSetRecordPhase?.("review"));
        const preview = page.locator(".record-review");
        await preview.waitFor();
        await visibleControl();
        await page.locator(".production-add-track-btn").press("Enter");
        await page.getByRole("dialog").getByRole("button", {
          name: locale === "fr" ? "Enregistrer une prise" : "Record a take",
        }).press("Enter");
        await page.waitForFunction(() => document.activeElement?.id === "record-panel-title");
        assert.ok(await preview.isVisible(), "Reopening must not reset a pending take");
        await visibleControl();
      } finally {
        await page.close();
      }
    });
  }

  it("imports, edits with the keyboard and re-exports a MIDI file from a blank Studio", async () => {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    try {
      await page.goto(baseUrl);
      await page.getByRole("button", { name: "Partition et MIDI" }).press("Enter");
      await page.waitForFunction(() => document.activeElement?.id === "score-mode-edit");
      // Type 0, 480 PPQ, two quarter notes: C4 then E4.
      const bytes = Buffer.from(
        "4d546864000000060000000101e04d54726b0000001600903c648360803c0000904064836080400000ff2f00",
        "hex",
      );
      const picker = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: "Importer MIDI" }).press("Enter");
      await (await picker).setFiles({ name: "two.mid", mimeType: "audio/midi", buffer: bytes });
      const notes = page.locator(".piano-note");
      await notes.nth(1).waitFor();
      await notes.first().press("Enter");
      await page.keyboard.press("ArrowUp");
      await page.locator('.piano-note[aria-label*="C#4"]').waitFor();
      await page.getByRole("tab", { name: "Portée", exact: true }).click();
      await page.locator(".abc-staff-paper svg").first().waitFor();
      await page.getByRole("tab", { name: "Éditeur de notes", exact: true }).click();

      const saved = page.waitForEvent("download");
      await page.getByRole("button", { name: "Exporter MIDI" }).press("Enter");
      const file = await saved;
      assert.match(file.suggestedFilename(), /\.mid$/);
      const exported = importMidiBytes(readFileSync(await file.path())).document;
      assert.deepEqual(
        exported.voices.flatMap(({ notes }) => notes.map(({ pitch, startTick, durationTick }) =>
          [pitch, startTick, durationTick])),
        [[61, 0, 960], [64, 960, 960]],
      );
    } finally {
      await page.close();
    }
  });

  it("garde l’état de génération visible dans le Studio pendant le travail", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(`${baseUrl}#job-progress`, { waitUntil: "domcontentloaded" });
      const banner = page.locator(".song-job-banner[role='status']").first();
      await banner.waitFor({ state: "visible" });

      assert.equal(await banner.locator("span").innerText(), "Génération YuE2 en cours");
      assert.equal(await banner.getAttribute("aria-live"), "polite");
      assert.equal(
        await page.getByRole("button", { name: "Annuler l’opération" }).isVisible(),
        true,
      );
    } finally {
      await page.close();
    }
  });

  it("annonce que l'instrument IA peut déjà contenir le mix source", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Ajouter une piste" }).click();
      await page.getByRole("dialog", { name: /Quel type de piste/ }).waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Choisir une partie" }).click();

      const dialog = page.getByRole("dialog", { name: "Nouvelle partie instrumentale" });
      await dialog.waitFor({ state: "visible" });
      await dialog.getByLabel("Le son du morceau").check();
      const notice = dialog.getByRole("note");
      assert.match(await notice.innerText(), /mix d’origine/);
      assert.match(await notice.innerText(), /pas seulement la partie choisie/);
      assert.equal(await dialog.getByRole("button", { name: "Générer et ajouter à l’arrangement" }).isDisabled(), true);
    } finally {
      await page.close();
    }
  });

  it("crée la piste dans le mix et ouvre son éditeur", async () => {
    const page = await browser.newPage();
    const browserErrors: string[] = [];
    page.on("pageerror", (error) => browserErrors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors.push(message.text());
    });
    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Ajouter une piste" }).waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Ajouter une piste" }).click();
      await page.getByRole("dialog", { name: /Quel type de piste/ }).waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Ouvrir le piano roll" }).click();

      try {
        await page.waitForFunction(() => {
          const state = window.__captureGetMidiTrackState?.();
          return Boolean(
            state?.mix?.tracks.some((track) => track.role === "midi") &&
              state.voices.some((voice) => voice.role === "other"),
          );
        });
      } catch (error) {
        const browserState = await page.evaluate(() => ({
          midi: window.__captureGetMidiTrackState?.() ?? null,
          visibleText: document.body.innerText.slice(-3000),
          captureEnabled: document.querySelector("[data-capture-mock='studio-track-add']") !== null,
        }));
        throw new Error(
          `${String(error)}\n` +
            `La piste MIDI n'a pas été persistée dans le délai imparti.\n` +
            `État navigateur : ${JSON.stringify(browserState)}\n` +
            `Erreurs navigateur : ${browserErrors.join(" | ") || "aucune"}`,
        );
      }

      const persisted = await page.evaluate(() => window.__captureGetMidiTrackState?.());
      assert.equal(persisted?.mix?.tracks.length, 1);
      assert.equal(persisted?.mix?.tracks[0].name, "Instrument MIDI 1");
      assert.equal(persisted?.voices.length, 1);
      assert.equal(persisted?.voices[0].name, "Instrument MIDI 1");
      assert.equal(await page.getByRole("heading", { name: "Instrument MIDI 1" }).count(), 1);
      assert.equal(await page.locator(".studio-midi-dock").isVisible(), true);

      await page.locator(".studio-midi-instrument-settings > summary").click();
      const soundTab = page.getByRole("tab", { name: "Son" });
      const pluginTab = page.getByRole("tab", { name: "Plug-in" });
      const midiTab = page.getByRole("tab", { name: "MIDI" });
      const panels = page.locator(".midi-settings-tabpanel");
      assert.equal(await soundTab.getAttribute("aria-selected"), "true");
      assert.equal(await panels.nth(0).isVisible(), true);
      assert.equal(await panels.nth(1).isVisible(), false);
      assert.equal(await panels.nth(2).isVisible(), false);

      await pluginTab.click();
      assert.equal(await pluginTab.getAttribute("aria-selected"), "true");
      assert.equal(await panels.nth(0).isVisible(), false);
      assert.equal(await panels.nth(1).isVisible(), true);
      const instrumentSelect = page.getByLabel("Instrument VST3", { exact: true });
      try {
        await instrumentSelect.locator('option', { hasText: "MODO DRUM" }).waitFor({ state: "attached", timeout: 5000 });
      } catch (error) {
        const selects = await page.locator('select').evaluateAll((elements) => elements.map((element) => element.outerHTML));
        throw new Error(`${error}\nSelects: ${JSON.stringify(selects)}\nErrors: ${browserErrors.join(" | ")}`);
      }
      assert.equal(await instrumentSelect.locator('option', { hasText: "MODO BASS 2" }).count(), 1);
      assert.equal(await instrumentSelect.locator('option', { hasText: "SampleTank 4" }).count(), 1);

      await midiTab.click();
      await midiTab.press("ArrowRight");
      assert.equal(await soundTab.getAttribute("aria-selected"), "true");
      assert.equal(await panels.nth(0).isVisible(), true);
      assert.equal(await panels.nth(2).isVisible(), false);
    } finally {
      await page.close();
    }
  });

  for (const viewport of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }]) {
  it(`ouvre le choix VST3 depuis les réglages de piste à ${viewport.width}px et charge le catalogue automatiquement`, async () => {
    const page = await browser.newPage({ viewport });
    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Ajouter une piste" }).click();
      await page.getByRole("button", { name: "Ouvrir le piano roll" }).click();
      const dock = page.locator(".studio-midi-dock");
      await dock.waitFor({ state: "visible" });
      await dock.locator(".studio-midi-dock-close").click();
      await page.getByRole("button", { name: "Réglages de la piste : Instrument MIDI 1", exact: true }).click();
      const popin = page.locator(".production-track-detail-popin");
      await popin.getByRole("button", { name: "Choisir un instrument VST3", exact: true }).click();
      await dock.waitFor({ state: "visible" });
      assert.equal(await dock.getByRole("tab", { name: "Plug-in" }).getAttribute("aria-selected"), "true");
      const select = dock.getByLabel("Instrument VST3", { exact: true });
      await select.locator('option', { hasText: "MODO DRUM" }).waitFor({ state: "attached" });
      assert.equal(await select.isEnabled(), true);
      await page.waitForFunction(() => {
        const element = document.querySelector('.studio-midi-dock .midi-vst3-block select[aria-label]');
        const inspector = element?.closest('details');
        if (!element || !inspector) return false;
        const bounds = element.getBoundingClientRect();
        const panel = inspector.getBoundingClientRect();
        return bounds.top >= panel.top && bounds.bottom <= Math.min(panel.bottom, window.innerHeight) + 1;
      }, undefined, { timeout: 5000 });
      const bounds = await select.boundingBox();
      assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= viewport.height + 1,
        `the instrument chooser must be visible: ${JSON.stringify(bounds)}`);
      await select.selectOption({ label: "MODO DRUM" });
      await dock.getByText("MODO DRUM est assigné à cette voix.", { exact: true }).waitFor({ state: "visible" });
      assert.equal(await select.inputValue(), "C:\\capture-vst3\\MODO DRUM.vst3");
    } finally {
      await page.close();
    }
  });
  }

  it("affiche au moins deux octaves dans le piano-roll aux deux formats desktop", async () => {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }]) {
      const page = await browser.newPage({ viewport });
      try {
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Ajouter une piste" }).click();
        await page.getByRole("button", { name: "Ouvrir le piano roll" }).click();
        await page.locator(".studio-midi-dock .piano-scroll").waitFor({ state: "visible" });

        const geometry = await page.evaluate(() => {
          const scroll = document.querySelector(".studio-midi-dock .piano-scroll");
          if (!(scroll instanceof HTMLElement)) return null;
          const bounds = scroll.getBoundingClientRect();
          const keys = Array.from(document.querySelectorAll<HTMLElement>(".studio-midi-dock .piano-key"));
          return {
            keyHeight: keys[0]?.getBoundingClientRect().height ?? 0,
            visibleKeys: keys.filter((key) => {
              const rect = key.getBoundingClientRect();
              return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
            }).length,
          };
        });

        assert.ok(geometry, `Piano-roll absent à ${viewport.width}×${viewport.height}`);
        assert.ok(geometry.keyHeight >= 7, `Rangées MIDI trop petites à ${viewport.width}×${viewport.height}`);
        assert.ok(
          geometry.visibleKeys >= 24,
          `Moins de 24 touches visibles à ${viewport.width}×${viewport.height}: ${geometry.visibleKeys} touches`,
        );
      } finally {
        await page.close();
      }
    }
  });

  it("stabilise le défilement et permet de redimensionner une note, de zoomer et de changer la mesure", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Ajouter une piste" }).click();
      await page.getByRole("button", { name: "Ouvrir le piano roll" }).click();

      const dock = page.locator(".studio-midi-dock");
      const scroll = dock.locator(".piano-scroll");
      const viewport = await scroll.boundingBox();
      assert.ok(viewport);
      const geometry = await scroll.evaluate(async element => {
        const sizes = new Set<string>();
        for (let frame = 0; frame < 20; frame++) {
          await new Promise(requestAnimationFrame);
          if (frame >= 3) sizes.add(`${element.clientWidth}/${element.clientHeight}/${element.scrollWidth}`);
        }
        return [...sizes];
      });
      assert.equal(geometry.length, 1, JSON.stringify(geometry));
      const initialKeyHeight = await dock.locator(".piano-key").first().evaluate(element => element.clientHeight);

      await page.mouse.dblclick(viewport.x + 150, viewport.y + 110);
      const note = dock.locator(".piano-note");
      const initial = await note.boundingBox();
      const handle = await note.locator(".piano-note-resize").boundingBox();
      assert.ok(initial && handle);
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 70, y + 15, { steps: 4 });
      const preview = await note.boundingBox();
      assert.ok(preview && preview.width > initial.width);
      assert.equal(preview.x, initial.x);
      assert.equal(preview.y, initial.y);
      await page.mouse.up();
      assert.ok((await note.boundingBox())!.width > initial.width);

      await dock.getByRole("button", { name: "Annuler", exact: true }).click();
      assert.equal((await note.boundingBox())!.width, initial.width);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 70, y, { steps: 4 });
      await page.mouse.up();
      assert.ok((await note.boundingBox())!.width < initial.width);

      const grid = dock.locator(".piano-grid");
      const gridWidth = (await grid.boundingBox())!.width;
      await dock.getByRole("button", { name: "Zoom avant", exact: true }).click();
      assert.equal(await dock.getByRole("combobox", { name: "Zoom horizontal" }).inputValue(), "1.25");
      await dock.getByRole("combobox", { name: "Zoom horizontal" }).selectOption("4");
      assert.ok((await grid.boundingBox())!.width > gridWidth);
      const beatCount = () => dock.locator(".piano-measure-marker").first().locator("i").count();
      assert.equal(await beatCount(), 3);
      await dock.getByLabel("Mesure", { exact: true }).selectOption("7/8");
      assert.equal(await beatCount(), 6);

      await dock.getByRole("button", { name: "Agrandir l’éditeur" }).click();
      await page.waitForFunction(height => (
        document.querySelector<HTMLElement>(".studio-midi-editor .piano-key")?.clientHeight ?? 0
      ) > height, initialKeyHeight);
    } finally {
      await page.close();
    }
  });
});
