import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { chromium, type Page } from "playwright";
import {
  captureBaseUrl,
  startCaptureViteServer,
  stopCaptureViteServer,
} from "../dev/captureViteServer.ts";
import type { ViteDevServer } from "vite";

/** Port distinct de `profileSelectorCollapsed.behavior` (5198) pour éviter les collisions en parallèle. */
const PORT = 5219;
const BASE = captureBaseUrl(PORT, "score-tab-bench.html");
const IT_TIMEOUT_MS = 120_000;

let activeServer: ViteDevServer | null = null;

async function waitServer(url: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`serveur inaccessible : ${url}`);
}

async function withPage(fn: (page: Page) => Promise<void>): Promise<void> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await fn(page);
  } finally {
    await browser.close();
  }
}

describe("piano roll focus (virtualisation)", () => {
  afterEach(async () => {
    if (activeServer) {
      await stopCaptureViteServer(activeServer);
      activeServer = null;
    }
  });

  it("Studio pencil previews, cancels and undoes a stroke as one edit", { timeout: IT_TIMEOUT_MS }, async () => {
    activeServer = await startCaptureViteServer(PORT);
    await waitServer(BASE);
    await withPage(async page => {
      await page.goto(captureBaseUrl(PORT, "piano-roll-a11y-capture.html") + "?studio");
      const roll = page.locator(".studio-piano-roll");
      const tools = roll.locator(".piano-drawing-tools");
      const rows = tools.locator("select").first();
      const scale = tools.locator("select").last();
      const notes = roll.locator(".piano-note");
      await scale.selectOption("A/minor");
      assert.ok(await roll.locator('.piano-row[data-scale="root"]').count() >= 3);
      assert.equal(await roll.locator('.piano-key[data-scale="root"]').first().innerText(), "A5");
      await scale.selectOption("Bb/minor");
      assert.equal(await roll.locator('.piano-key[data-scale="root"]').first().innerText(), "Bb5");
      await scale.selectOption("off");
      assert.equal(await roll.locator(".piano-row[data-scale]").count(), 0);
      await rows.selectOption("24");
      assert.equal(await notes.first().evaluate(el => el.style.height), "24px");
      const scroll = roll.locator(".piano-scroll");
      await scroll.dispatchEvent("wheel", { ctrlKey: true, shiftKey: true, deltaY: 120, clientY: 240 });
      assert.equal(await rows.inputValue(), "18");
      await roll.locator(".piano-grid-control select").selectOption("2");
      await tools.locator("button").click();
      const canvas = roll.locator(".piano-grid");
      await scroll.scrollIntoViewIfNeeded();
      const { x, y, step } = await canvas.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        const viewport = el.closest(".piano-scroll")!.getBoundingClientRect();
        const step = parseFloat((el.querySelector(".piano-snap-lines") as HTMLElement).style.backgroundSize);
        return { x: bounds.left + step * 12.5, y: viewport.top + 88, step };
      });
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 4 * step, y);
      await roll.locator(".piano-draft").nth(4).waitFor();
      assert.equal(await notes.count(), 4);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      assert.equal(await roll.locator(".piano-draft").count(), 0);
      assert.equal(await notes.count(), 4);
      await page.keyboard.press("b");
      assert.equal(await tools.locator("button").getAttribute("aria-pressed"), "true");
      await page.mouse.down();
      await page.mouse.move(x, y);
      await page.mouse.up();
      await roll.locator(".piano-note.selected").nth(4).waitFor();
      assert.equal(await notes.count(), 9);
      await page.keyboard.press("Control+z");
      assert.equal(await notes.count(), 4);
      await page.keyboard.press("Control+y");
      assert.equal(await notes.count(), 9);
    });
  });

  it("Studio edits use the visible grid and default to quantizing the selection", { timeout: IT_TIMEOUT_MS }, async () => {
    activeServer = await startCaptureViteServer(PORT);
    await waitServer(BASE);
    await withPage(async page => {
      await page.goto(captureBaseUrl(PORT, "piano-roll-a11y-capture.html") + "?studio");
      const roll = page.locator(".studio-piano-roll");
      const grid = roll.locator(".piano-grid-control select");
      const note = roll.locator('[data-note-id="n1"]');
      await grid.selectOption("2");
      await note.press("Enter");
      await note.press("ArrowRight");
      assert.equal(await note.evaluate(el => el.style.left), await roll.locator('[data-note-id="n2"]').evaluate(el => el.style.left));
      await roll.locator(".piano-note-tools").last().locator("button").last().click();
      const fields = roll.locator(".piano-quantize-fields select");
      assert.equal(await fields.first().inputValue(), "2");
      assert.equal(await fields.nth(1).inputValue(), "selected");
      await fields.first().selectOption("8");
      await fields.first().press("Escape");
      assert.equal(await fields.count(), 0);
      assert.equal(await grid.inputValue(), "2");
      await roll.locator(".piano-scroll").dispatchEvent("wheel", { ctrlKey: true, deltaY: -120, clientX: 260 });
      assert.equal(await roll.locator(".piano-zoom-controls select").inputValue(), "1.25");
      const canvas = roll.locator(".piano-grid");
      await canvas.dblclick({ position: { x: 310, y: 120 } });
      assert.equal(await roll.locator(".piano-note").count(), 5);
      await page.keyboard.press("Control+x");
      assert.equal(await roll.locator(".piano-note").count(), 4);
      await page.keyboard.press("Control+v");
      assert.equal(await roll.locator(".piano-note").count(), 5);
      await page.keyboard.press("Delete");
      assert.equal(await roll.locator(".piano-note").count(), 4);
      await page.keyboard.press("Control+z");
      assert.equal(await roll.locator(".piano-note").count(), 5);
    });
  });

  it(
    "référence : note focalisée reste document.activeElement après défilement",
    { timeout: IT_TIMEOUT_MS },
    async () => {
      activeServer = await startCaptureViteServer(PORT);
      await waitServer(BASE);
      await withPage(async (page) => {
        await page.goto(BASE, { waitUntil: "networkidle" });
        const probe = await page.evaluate(async () => {
          const api = window.__scoreTabBench;
          if (!api) throw new Error("bench API missing");
          return await api.probePianoNoteFocusAfterScroll(
            api.referenceDoc,
            "reference",
          );
        });
        assert.equal(probe.focusKeptOnNote, true, JSON.stringify(probe));
        assert.equal(probe.activeElementIsBody, false, JSON.stringify(probe));
        assert.equal(probe.activeNoteId, probe.focusedNoteId);
        assert.ok(probe.accessibleName);
        assert.match(probe.pressed ?? "", /^(true|false)$/);
        assert.equal(probe.selectedAttribute, null);
        await page.goto(captureBaseUrl(PORT, "piano-roll-a11y-capture.html"), { waitUntil: "domcontentloaded" });
        const note = page.locator(".piano-note").first();
        await note.press("Enter");
        assert.equal(await note.getAttribute("aria-pressed"), "true");
        await note.press("Shift+Space");
        assert.equal(await note.getAttribute("aria-pressed"), "false");
      });
    },
  );

  it(
    "longue : note focalisée reste document.activeElement après défilement",
    { timeout: IT_TIMEOUT_MS },
    async () => {
      activeServer = await startCaptureViteServer(PORT);
      await waitServer(BASE);
      await withPage(async (page) => {
        await page.goto(BASE, { waitUntil: "networkidle" });
        const probe = await page.evaluate(async () => {
          const api = window.__scoreTabBench;
          if (!api) throw new Error("bench API missing");
          return await api.probePianoNoteFocusAfterScroll(
            api.longReferenceDoc,
            "long",
          );
        });
        assert.equal(probe.focusKeptOnNote, true, JSON.stringify(probe));
        assert.equal(probe.activeElementIsBody, false, JSON.stringify(probe));
      });
    },
  );

  it(
    "défilement sans note focalisée : le focus reste sur .piano-roll",
    { timeout: IT_TIMEOUT_MS },
    async () => {
      activeServer = await startCaptureViteServer(PORT);
      await waitServer(BASE);
      await withPage(async (page) => {
        await page.goto(BASE, { waitUntil: "networkidle" });
        const probe = await page.evaluate(async () => {
          const api = window.__scoreTabBench;
          if (!api) throw new Error("bench API missing");
          return await api.probePianoRollFocusNotStolenOnScroll(api.referenceDoc);
        });
        assert.equal(probe.focusOnRoll, true, JSON.stringify(probe));
      });
    },
  );

  it(
    "blur : focus mémorisé relâché ; pas de data-piano-* en production",
    { timeout: IT_TIMEOUT_MS },
    async () => {
      activeServer = await startCaptureViteServer(PORT);
      await waitServer(BASE);
      await withPage(async (page) => {
        await page.goto(BASE, { waitUntil: "networkidle" });
        const probe = await page.evaluate(async () => {
          const api = window.__scoreTabBench;
          if (!api) throw new Error("bench API missing");
          return await api.probePianoFocusedNoteReleasedOnBlur(api.referenceDoc);
        });
        assert.equal(
          probe.noteStillMountedAfterBlurScroll,
          false,
          JSON.stringify(probe),
        );
        assert.equal(
          probe.hasProductionDataPianoAttrs,
          false,
          JSON.stringify(probe),
        );
      });
    },
  );
});
