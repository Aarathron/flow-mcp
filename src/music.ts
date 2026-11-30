// Google Flow Music driver (flow.google.com/music, or FLOW_MCP_MUSIC_URL):
// Generates custom AI music tracks (Lyria), revises existing tracks, lists tracks, splits stems
// (vocals, drums, bass, instruments), and downloads tracks/stems directly into the project folder so
// flow_assemble / Flow Studio's Cut tab can mix them seamlessly.
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { getMusicPage } from "./chrome.js";
import { downloadsNow, extensionOf, useOwnDownloadDir, waitForDownloadedFile } from "./flow.js";

export type MusicFormat = "mp3" | "wav" | "m4a";
export type StemKind = "vocals" | "drums" | "bass" | "other" | "instrumental";

export interface MusicTrackInfo {
  title: string;
  duration?: string;
}

export interface GenerateMusicOptions {
  dir: string;
  stemPrefix: string;
  prompt: string;
  lyrics?: string;
  instrumental?: boolean;
  revise_track?: string;
  format?: MusicFormat;
  split_stems?: boolean;
  stems?: StemKind[];
}

export interface SplitStemsOptions {
  dir: string;
  track: string;
  stems?: StemKind[];
  format?: MusicFormat;
}

const pause = (page: Page, ms: number) => page.waitForTimeout(ms);
const MUSIC_TIMEOUT_MS = 5 * 60_000;
const STEM_TIMEOUT_MS = 4 * 60_000;

async function ensureMusicReady(page: Page): Promise<void> {
  await pause(page, 1500);
  const url = page.url();
  if (/accounts\.google\.com|\/about(\?|$)/.test(url)) {
    throw new Error("Not signed in to Google Flow Music. Run `npm run login`, sign in to Google, and open Flow Music.");
  }
  // If flow.google.com/music redirected to the main Flow workspace, look for a "Music" navigation button/link.
  if (/^https:\/\/flow\.google\.com\/?(\?|$)/.test(url)) {
    const musicLink = page.getByRole("link", { name: /\bmusic\b/i }).or(page.getByRole("button", { name: /\bmusic\b/i })).first();
    if (await musicLink.isVisible().catch(() => false)) {
      await musicLink.click({ timeout: 5000 }).catch(() => {});
      await pause(page, 2000);
    }
  }
}

async function visibleControls(page: Page): Promise<string> {
  const labels = await page
    .locator("button, [role='menuitem'], [role='tab']")
    .evaluateAll((els) =>
      els
        .filter((e) => (e as HTMLElement).offsetParent !== null)
        .map((e) => (e.getAttribute("aria-label") || e.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean),
    )
    .catch(() => []);
  return [...new Set(labels)].slice(0, 20).join(" | ") || "none";
}

// Reads the list of tracks currently visible in Flow Music.
async function readTracks(page: Page): Promise<MusicTrackInfo[]> {
  return page.evaluate(() => {
    const candidates = [
      ...document.querySelectorAll('[role="listitem"], [role="row"], [data-track-id], article, [class*="track"], [class*="song"]'),
    ];
    const seen = new Set<string>();
    const out: { title: string; duration?: string }[] = [];
    for (const el of candidates) {
      const h = el as HTMLElement;
      if (!h.offsetParent) continue;
      const raw = (h.getAttribute("aria-label") || h.innerText || "").trim();
      if (!raw || raw.length > 240) continue;
      const lines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !/^(play|pause|download|more_vert|more options|share|like|thumb_up|thumb_down|stem|music_note)$/i.test(l));
      if (!lines.length) continue;
      const duration = lines.find((l) => /^\d{1,2}:\d{2}$/.test(l));
      const title = lines.find((l) => l !== duration && l.length >= 2 && l.length <= 120);
      if (!title || seen.has(title.toLowerCase())) continue;
      seen.add(title.toLowerCase());
      out.push({ title, duration });
    }
    return out;
  });
}

export async function listMusicTracks(): Promise<{ url: string; tracks: MusicTrackInfo[] }> {
  const page = await getMusicPage();
  await ensureMusicReady(page);
  const tracks = await readTracks(page);
  return { url: page.url(), tracks };
}

function trackLocator(page: Page, title: string): Locator {
  return page
    .locator('[role="listitem"], [role="row"], [data-track-id], article, [class*="track"], [class*="song"]')
    .filter({ hasText: title })
    .first();
}

async function pickAudioFormat(page: Page, format: MusicFormat): Promise<void> {
  const re = new RegExp(`\\b${format}\\b`, "i");
  const item = page.getByRole("menuitem", { name: re }).or(page.getByRole("button", { name: re })).first();
  if (await item.isVisible({ timeout: 2500 }).catch(() => false)) {
    await item.click({ timeout: 5000 });
  }
}

async function downloadTrackFromRow(page: Page, row: Locator, targetStem: string, format: MusicFormat): Promise<string> {
  await useOwnDownloadDir(page);
  await row.scrollIntoViewIfNeeded().catch(() => {});
  const box = await row.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await pause(page, 400);
  }
  const before = downloadsNow();
  const directDl = row.getByRole("button", { name: /download/i }).first();
  if (await directDl.isVisible().catch(() => false)) {
    await directDl.click({ timeout: 8000 });
    await pickAudioFormat(page, format);
  } else {
    const more = row.getByRole("button", { name: /more|options|menu/i }).first();
    if (await more.isVisible().catch(() => false)) await more.click({ timeout: 8000 });
    else await row.click({ button: "right" });
    const dlItem = page.getByRole("menuitem", { name: /download|export/i }).first();
    if (!(await dlItem.isVisible({ timeout: 5000 }).catch(() => false))) {
      const shown = await visibleControls(page);
      await page.keyboard.press("Escape").catch(() => {});
      throw new Error(`Flow Music track menu did not show a Download option. Visible controls: ${shown}`);
    }
    await dlItem.click({ timeout: 8000 });
    await pickAudioFormat(page, format);
  }
  const file = await waitForDownloadedFile(page, before, 180_000);
  const ext = extensionOf(file);
  const finalExt = ext === ".bin" ? `.${format}` : ext;
  const target = `${targetStem}${finalExt}`;
  renameSync(file, target);
  await page.keyboard.press("Escape").catch(() => {});
  return target;
}

// Triggers Flow Music's Stem Split feature on an existing track and downloads each requested stem.
export async function splitMusicStems(o: SplitStemsOptions): Promise<{ track: string; stems: { name: string; file: string }[] }> {
  const page = await getMusicPage();
  await ensureMusicReady(page);
  const format = o.format ?? "wav";
  const want = (o.stems?.length ? o.stems : (["vocals", "drums", "bass", "other"] as StemKind[])).map((s) => s.toLowerCase());

  const row = trackLocator(page, o.track);
  if (!(await row.isVisible({ timeout: 6000 }).catch(() => false))) {
    const tracks = await readTracks(page);
    throw new Error(
      `No Flow Music track matching "${o.track}". Visible tracks: ${tracks.map((t) => t.title).join(", ") || "none"}.`,
    );
  }

  // Open the track or its options menu and trigger "Stem split" / "Split stems".
  const more = row.getByRole("button", { name: /more|options|menu/i }).first();
  if (await more.isVisible().catch(() => false)) {
    await more.click({ timeout: 6000 });
    await pause(page, 500);
  } else {
    await row.click();
    await pause(page, 1200);
  }
  const splitBtn = page
    .getByRole("menuitem", { name: /stem\s*split|split\s*stems|separate\s*stems/i })
    .or(page.getByRole("button", { name: /stem\s*split|split\s*stems|separate\s*stems/i }))
    .first();
  if (!(await splitBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
    const shown = await visibleControls(page);
    await page.keyboard.press("Escape").catch(() => {});
    throw new Error(`Flow Music did not show a "Stem split" option for "${o.track}". Visible controls: ${shown}`);
  }
  await splitBtn.click({ timeout: 8000 });

  // Wait for stems UI to finish separating.
  const deadline = Date.now() + STEM_TIMEOUT_MS;
  const stemPattern = /\b(vocals?|drums?|bass|other|instruments?|instrumental|melody|guitar|piano)\b/i;
  while (Date.now() < deadline) {
    await pause(page, 2500);
    const hasStems = await page.locator("button, [role='listitem'], [class*='stem']").filter({ hasText: stemPattern }).count().catch(() => 0);
    const busy = await page.locator("main").first().innerText().then((t) => /splitting|separating|\d+%/i.test(t), () => false);
    if (hasStems >= 2 && !busy) break;
  }

  const stemDir = join(o.dir, "stems", o.track.replace(/[^\w.-]+/g, "_"));
  mkdirSync(stemDir, { recursive: true });
  const saved: { name: string; file: string }[] = [];

  for (const kind of want) {
    const re =
      kind === "other"
        ? /\b(other|instruments?|melody|accompaniment)\b/i
        : kind === "instrumental"
          ? /\b(instrumental|no\s*vocals|music\s*only)\b/i
          : new RegExp(`\\b${kind}s?\\b`, "i");
    const stemRow = page.locator('[role="listitem"], [class*="stem"], [role="row"], div').filter({ hasText: re }).filter({ has: page.getByRole("button", { name: /download|more|options/i }) }).first();
    if (!(await stemRow.isVisible().catch(() => false))) continue;
    try {
      const file = await downloadTrackFromRow(page, stemRow, join(stemDir, kind), format);
      saved.push({ name: kind, file });
      await pause(page, 800);
    } catch {
      // Continue attempting remaining requested stems.
    }
  }

  if (!saved.length) {
    // Fallback: try a "Download all stems" button (usually yields a ZIP).
    const dlAll = page.getByRole("button", { name: /download\s*(all\s*)?stems/i }).first();
    if (await dlAll.isVisible().catch(() => false)) {
      await useOwnDownloadDir(page);
      const before = downloadsNow();
      await dlAll.click();
      await pickAudioFormat(page, format);
      const file = await waitForDownloadedFile(page, before, 180_000);
      const ext = extensionOf(file);
      const target = join(stemDir, `stems${ext === ".bin" ? ".zip" : ext}`);
      renameSync(file, target);
      saved.push({ name: "all", file: target });
    }
  }
  if (!saved.length) {
    throw new Error(`Stem split finished on "${o.track}", but no stem download buttons matched (${want.join(", ")}). Visible controls: ${await visibleControls(page)}`);
  }
  return { track: o.track, stems: saved };
}

// Generates (or revises) a song in Google Flow Music and downloads it into the project folder.
export async function generateMusic(o: GenerateMusicOptions): Promise<{
  output: string;
  track: string;
  format: string;
  stems?: { name: string; file: string }[];
  note?: string;
}> {
  const page = await getMusicPage();
  await ensureMusicReady(page);
  const format = o.format ?? "mp3";
  mkdirSync(o.dir, { recursive: true });

  const beforeTracks = new Set((await readTracks(page)).map((t) => t.title.toLowerCase()));

  if (o.revise_track) {
    const existing = trackLocator(page, o.revise_track);
    if (!(await existing.isVisible({ timeout: 5000 }).catch(() => false))) {
      throw new Error(`No Flow Music track matching "${o.revise_track}" to revise.`);
    }
    await existing.click();
    await pause(page, 1200);
  }

  // Toggle Instrumental switch/button when requested and offered by Flow Music.
  if (o.instrumental !== undefined) {
    const toggle = page
      .getByRole("switch", { name: /instrumental/i })
      .or(page.getByRole("checkbox", { name: /instrumental/i }))
      .or(page.getByRole("button", { name: /^instrumental$/i }))
      .first();
    if (await toggle.isVisible().catch(() => false)) {
      const on = (await toggle.getAttribute("aria-checked")) === "true" || (await toggle.getAttribute("aria-pressed")) === "true";
      if (on !== o.instrumental) {
        await toggle.click({ timeout: 4000 }).catch(() => {});
        await pause(page, 400);
      }
    }
  }

  // Fill lyrics box if Flow Music exposes a separate lyrics field.
  if (o.lyrics?.trim()) {
    const lyricsBox = page.getByRole("textbox", { name: /lyrics/i }).or(page.locator('textarea[placeholder*="lyric" i]')).first();
    if (await lyricsBox.isVisible().catch(() => false)) {
      await lyricsBox.fill(o.lyrics.trim());
      await pause(page, 300);
    }
  }

  const promptBox = page.locator(".ProseMirror, textarea, [role='textbox']").first();
  if (!(await promptBox.isVisible({ timeout: 8000 }).catch(() => false))) {
    throw new Error(`Could not find Flow Music's prompt box on ${page.url()}. Visible controls: ${await visibleControls(page)}`);
  }
  await promptBox.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  const fullPrompt = [
    o.prompt.replace(/\s*\n+\s*/g, " ").trim(),
    o.instrumental ? "Instrumental only, no vocals." : "",
    o.lyrics?.trim() ? `Lyrics: ${o.lyrics.trim()}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  await page.keyboard.type(fullPrompt, { delay: 6 });
  await pause(page, 500);

  const go = page.getByRole("button", { name: /^(create|generate|make|start generation|send|submit)$/i }).first();
  if (await go.isVisible().catch(() => false)) {
    if (!(await go.isEnabled().catch(() => false))) throw new Error("Flow Music did not accept the prompt (Generate button stayed disabled).");
    await go.click();
  } else {
    await page.keyboard.press("Enter");
  }

  // Wait for a new track to appear and finish generating.
  const deadline = Date.now() + MUSIC_TIMEOUT_MS;
  let created: MusicTrackInfo | undefined;
  while (Date.now() < deadline) {
    await pause(page, 3000);
    const busy = await page.locator("main").first().innerText().then((t) => /generating|creating|composing|\d+%/i.test(t), () => false);
    const tracks = await readTracks(page);
    const fresh = tracks.find((t) => !beforeTracks.has(t.title.toLowerCase()));
    if (fresh && !busy) {
      created = fresh;
      break;
    }
  }
  if (!created) {
    throw new Error(`Timed out after ${Math.round(MUSIC_TIMEOUT_MS / 1000)}s waiting for Flow Music to finish generating a track.`);
  }

  const row = trackLocator(page, created.title);
  const output = await downloadTrackFromRow(page, row, join(o.dir, o.stemPrefix), format);
  let stems: { name: string; file: string }[] | undefined;
  let note: string | undefined;
  if (o.split_stems) {
    try {
      const split = await splitMusicStems({ dir: o.dir, track: created.title, stems: o.stems, format: "wav" });
      stems = split.stems;
    } catch (err) {
      note = `Track downloaded, but stem split failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { output, track: created.title, format: output.split(".").pop() ?? format, stems, note };
}
