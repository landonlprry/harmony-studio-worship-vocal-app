// Drives the real app in Chromium with a sung vocal playing into the microphone.
// usage: node e2e/studio.mjs <url> <vocal.wav> <screenshot dir>
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const { chromium, devices } = createRequire(import.meta.url)("playwright");
const [url, vocal, shots] = process.argv.slice(2);

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
  `--use-file-for-fake-audio-capture=${vocal}`, "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ["microphone"], acceptDownloads: true });
const page = await ctx.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(e.message));
page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
page.on("dialog", (d) => d.accept());
const shot = (n) => page.screenshot({ path: `${shots}/${n}.png` });
const project = () => page.evaluate(() => fetch(`/api/projects/${location.hash.slice(2)}`).then((r) => r.json()));
const settled = async () => { await page.waitForTimeout(1300); for (let i = 0; i < 120; i++) { await page.waitForTimeout(400); const p = await project(); if (!p.jobs.length && p.tracks.every((t) => t.guide?.current)) return p; } throw new Error("never settled"); };

await page.goto(url);
await shot("home");
await page.getByRole("button", { name: "New song" }).click();
await page.getByText("Sing the melody").waitFor();
await shot("empty");
await page.getByLabel("Song name").fill("Amazing Grace");
await page.getByLabel("Meter").selectOption("3");
await page.getByLabel("Tempo (bpm)").fill("80");
await page.getByLabel("Tempo (bpm)").press("Enter");

// record with a count-in
await page.getByRole("button", { name: "Record", exact: true }).click();
await page.waitForTimeout(6000);
await shot("recording");
await page.waitForTimeout(5500);
await page.getByRole("button", { name: "Stop and use this take" }).click();
await page.getByLabel("Tracks").waitFor({ timeout: 60000 });
let p = await project();
console.log("recorded", p.duration, "offset", p.offset, "notes", p.melody.map((n) => n.pitch).join(" "), "key", p.keyEstimate);
assert(Math.abs(p.offset - (3 * 0.75 + 0.25)) < 0.25, "downbeat is one bar after recording began");
assert(p.melody.length >= 7);

// upload replaces it
await page.locator("input[type=file]").setInputFiles(vocal);
await page.waitForFunction((d) => fetch(`/api/projects/${location.hash.slice(2)}`).then((r) => r.json()).then((p) => p.duration !== d && !p.jobs.length), p.duration, { polling: 500 });
await page.getByLabel("First downbeat (seconds)").fill("0.75");
await page.getByLabel("First downbeat (seconds)").press("Enter");
const chords = page.getByLabel("Chord", { exact: true });
for (const [i, c] of ["G", "G/B", "C", "G"].entries()) { await chords.nth(i).fill(c); await chords.nth(i).press("Enter"); }
await page.getByText("Choir", { exact: true }).click();
await page.getByRole("button", { name: "Create harmonies" }).click();
await page.getByLabel("Mute Bass").waitFor({ timeout: 60000 });
p = await settled();
console.log("tracks", p.tracks.map((t) => `${t.name}: ${t.notes.map((n) => n.pitch).join(" ")}`));
assert.deepEqual(p.tracks.map((t) => t.part), ["soprano", "alto", "tenor", "bass"]);
assert.equal(p.melody.map((n) => n.pitch).join(" "), "62 67 71 71 69 67 64 62");

// playback
await page.waitForTimeout(600);
await page.keyboard.press("Space");
await page.waitForTimeout(3500);
await shot("desktop");
assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight - innerHeight), 0, "the page itself never scrolls");
const secs = async () => { const [m, s] = (await page.locator(".time output").textContent()).split(":"); return +m * 60 + +s; };
const t1 = await secs();
await page.waitForTimeout(1000);
const t2 = await secs();
assert(t1 > 2.5 && Math.abs(t2 - t1 - 1) < 0.35, `clock runs at real speed (${t1} -> ${t2})`);
await page.keyboard.press("Space");

// mixer
await page.getByLabel("Mute Alto").click();
await page.getByLabel("Solo Tenor").click();
await page.getByLabel("Bass volume").fill("0.5");
await page.waitForTimeout(700);
p = await project();
assert(p.tracks[1].muted && p.tracks[2].solo && Math.abs(p.tracks[3].volume - 0.444) < 0.01);
await page.getByLabel("Mute Alto").click();
await page.getByLabel("Solo Tenor").click();

// edit a note by dragging it up two rows, then undo and redo from the keyboard
await page.getByLabel("Part to edit").selectOption({ label: "Soprano" });
const before = p.tracks[0].notes;
const grid = page.locator(".roll-grid");
await grid.click({ position: { x: 5, y: 5 } });
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowRight");
await page.keyboard.press("ArrowDown");
p = await settled();
assert.equal(p.tracks[0].notes[1].pitch, before[1].pitch - 1);
await page.keyboard.press("Control+z");
p = await settled();
assert.equal(p.tracks[0].notes[1].pitch, before[1].pitch);
const box = await grid.boundingBox();
const view = await page.evaluate(() => { const g = document.querySelector(".roll-grid"); return { w: g.clientWidth, h: g.clientHeight }; });
const pitches = before.map((n) => n.pitch), mid = (Math.min(...pitches) + Math.max(...pitches)) / 2, row = 16;
const n = before[1], pps = view.w / (p.duration + 0.5);
const x = box.x + ((n.start + n.end) / 2) * pps, y = box.y + (mid + view.h / row / 2 - n.pitch + 0.5) * row;
await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y - 20, { steps: 4 }); await page.mouse.move(x, y - 2 * row, { steps: 4 });
await shot("drag"); await page.mouse.up();
p = await settled();
assert.equal(p.tracks[0].notes[1].pitch, n.pitch + 2);
assert(p.tracks[0].edited);

// exports
await page.getByRole("button", { name: "Export" }).click();
await shot("export");
for (const name of ["Full vocal mix", "All stems and MIDI"]) {
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
  console.log("download", d.suggestedFilename());
  await d.saveAs(`${shots}/${d.suggestedFilename()}`);
}
await page.getByRole("button", { name: "Close" }).click();
await page.getByRole("button", { name: "Voice" }).first().click();
await page.waitForTimeout(500);
await shot("voice");
await page.keyboard.press("Escape");
const state = await ctx.storageState();
const here = page.url();

// phone and tablet, on the same session
for (const [name, device] of [["iphone", devices["iPhone 15"]], ["ipad", devices["iPad Pro 11"]], ["ipad-landscape", devices["iPad Pro 11 landscape"]]]) {
  const { defaultBrowserType, ...opts } = device;
  const c = await browser.newContext({ ...opts, storageState: state });
  const q = await c.newPage();
  q.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  await q.goto(here);
  await q.getByLabel("Tracks").waitFor();
  await q.waitForTimeout(1200);
  await q.screenshot({ path: `${shots}/${name}-mix.png` });
  const overflow = await q.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert(overflow <= 0, `${name} scrolls sideways by ${overflow}`);
  if (name !== "ipad-landscape") for (const tab of ["Lead", "Song", "Parts", "Notes"]) {
    await q.getByRole("navigation").getByRole("button", { name: tab }).tap();
    await q.waitForTimeout(400);
    await q.screenshot({ path: `${shots}/${name}-${tab.toLowerCase()}.png` });
    assert((await q.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} ${tab} scrolls sideways`);
  }
  await c.close();
}
await browser.close();
assert.deepEqual(problems, []);
console.log("ok");
