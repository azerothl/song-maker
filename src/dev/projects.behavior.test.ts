import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { chromium, type Browser } from "playwright";
import type { ViteDevServer } from "vite";
import { captureBaseUrl, startCaptureViteServer, stopCaptureViteServer } from "./captureViteServer";

let server: ViteDevServer;
let browser: Browser;

before(async () => {
  server = await startCaptureViteServer(0);
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  if (server) await stopCaptureViteServer(server);
});

for (const locale of ["fr", "en"]) {
  it(`${locale} project search, naming and keyboard navigation at minimum window size`, async () => {
    const page = await browser.newPage({ viewport: { width: 960, height: 640 } });
    try {
      await page.addInitScript((lang) => localStorage.setItem("song-maker.locale", lang), locale);
      await page.goto(captureBaseUrl(server.config.server.port!, "projects-capture.html"));
      const rows = page.locator("tbody tr");
      await rows.nth(1).waitFor();
      const search = page.getByRole("searchbox");
      await search.fill("VIDE");
      assert.equal(await rows.count(), 1);
      const toggle = rows.getByRole("button", { name: /Actions.*Projet vide/ });
      await toggle.press("Enter");
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Escape");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.ok(await toggle.evaluate((button) => document.activeElement === button));

      // A broken native confirm must never approve a destructive action.
      await page.evaluate(() => {
        window.confirm = () => { throw new Error("unexpected native confirmation"); };
      });
      await toggle.click();
      await page.getByRole("button", { name: locale === "fr" ? "Supprimer" : "Delete" }).click();
      const confirmation = page.getByRole("alertdialog", { name: /Projet vide/ });
      await confirmation.waitFor();
      const cancel = confirmation.getByRole("button", { name: locale === "fr" ? "Annuler" : "Cancel" });
      assert.ok(await cancel.evaluate((button) => document.activeElement === button));
      await page.keyboard.press("Escape");
      await confirmation.waitFor({ state: "hidden" });
      assert.equal(await rows.count(), 1);
      assert.ok(await toggle.evaluate((button) => document.activeElement === button));

      await toggle.click();
      await page.getByRole("button", { name: locale === "fr" ? "Renommer" : "Rename" }).click();
      const input = page.getByRole("dialog").getByRole("textbox");
      assert.equal(await input.inputValue(), "Projet vide");
      assert.equal(await page.getByRole("radio").count(), 0);
      await input.press("Escape");
      assert.ok(await toggle.evaluate((button) => document.activeElement === button));

      await search.fill("unknown");
      await page.locator(".user-library-empty button").click();
      assert.equal(await rows.count(), 2);
      assert.ok(await search.evaluate((field) => document.activeElement === field));

      const create = page.getByRole("button", { name: locale === "fr" ? "Nouveau projet" : "New project" });
      await create.click();
      assert.ok(await input.evaluate((field) => document.activeElement === field));
      for (const invalid of ["  ", "titre.", "nom?", "🎵".repeat(121)]) {
        await input.fill(invalid);
        await input.press("Enter");
        assert.equal(await input.getAttribute("aria-invalid"), "true");
        assert.ok((await page.getByRole("alert").innerText()).length > 5);
      }
      await input.fill("Piano");
      assert.equal(await page.getByRole("alert").count(), 0);
      await page.keyboard.press("Tab");
      await page.keyboard.press("ArrowDown");
      assert.ok(await page.getByRole("radio", { name: /Générer|Generate/ }).isChecked());
      await page.keyboard.press("Escape");
      assert.ok(await create.evaluate((button) => document.activeElement === button));
    } finally {
      await page.close();
    }
  });
}

it("quick WAV export renders the saved MIDI instrument and its insert without audio clips", async () => {
  const page = await browser.newPage();
  try {
    await page.goto(captureBaseUrl(server.config.server.port!, "projects-capture.html") + "?midi-export");
    const row = page.locator("tbody tr").filter({ hasText: "Projet vide" });
    await row.waitFor();
    await row.locator(".row-actions button").first().click();
    await page.getByRole("button", { name: /^(Exporter|Export)$/ }).click();
    await page.waitForFunction(() => document.body.dataset.exportSteps?.includes("rendered"), undefined, { timeout: 5000 });
    assert.equal(await page.locator("body").getAttribute("data-export-steps"), "instrument insert rendered");
  } finally {
    await page.close();
  }
});
