// Bygger events.json av ägarens öppna ärenden. Event som skrivits in för hand i filen lämnas orörda.
const fs = require("fs");
const { execFileSync } = require("child_process");

const LABELS = ["Spel", "Datum", "Tid", "Beskrivning", "Serveradress", "Minecraft-version", "Mods"];

function fields(body) {
  const parts = body.replace(/\r/g, "").split(new RegExp(`^### (${LABELS.join("|")})$`, "m"));
  const f = {};
  for (let i = 1; i < parts.length; i += 2) {
    const value = parts[i + 1].trim();
    f[parts[i]] = value === "_No response_" ? "" : value;
  }
  return f;
}

function parseDate(date, time) {
  const day = new Date(date + "T00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || isNaN(day) || !day.toISOString().startsWith(date))
    throw new Error(`Datumet "${date}" stämmer inte. Skriv år-månad-dag, till exempel 2027-01-08.`);
  if (!time) return date;
  const t = /^(\d{1,2})[:.](\d\d)$/.exec(time);
  if (!t || t[1] > 23 || t[2] > 59) throw new Error(`Tiden "${time}" stämmer inte. Skriv till exempel 20:00.`);
  return `${date}T${t[1].padStart(2, "0")}:${t[2]}`;
}

async function parseMods(text, version, fetch) {
  const mods = text.split(/[,\n]/).map(m => m.trim()).filter(Boolean)
    .map(m => (/modrinth\.com\/[a-z]+\/([^/?#\s]+)/i.exec(m) || [, m.toLowerCase().replace(/[^a-z0-9\s._+-]/g, "").replace(/\s+/g, "-")])[1]);
  if (mods.length && !/^\d+(\.\d+)+$/.test(version)) throw new Error("Fyll i Minecraft-version, till exempel 1.21.1.");
  for (const mod of mods) {
    if (!/^[A-Za-z0-9][\w.+-]*$/.test(mod)) throw new Error(`Modnamnet "${mod}" stämmer inte.`);
    const res = await fetch(`https://api.modrinth.com/v2/project/${mod}/version?loaders=["fabric"]&game_versions=["${version}"]`);
    if (res.status === 404) throw new Error(`Hittar inte modden "${mod}". Klistra in länken till modden från modrinth.com i stället.`);
    if (!res.ok) throw new Error("Modrinth svarar inte just nu. Redigera eventet om en stund för att försöka igen.");
    if (!(await res.json()).length) throw new Error(`Modden "${mod}" finns inte för Minecraft ${version} med Fabric.`);
  }
  return mods;
}

async function toEvent(issue, fetch) {
  const f = fields(issue.body);
  if (!issue.title.trim()) throw new Error("Eventet saknar namn. Skriv det i rubriken.");
  const event = { id: "event-" + issue.number, title: issue.title.trim(), game: f.Spel, date: parseDate(f.Datum, f.Tid), text: f.Beskrivning };
  if (f.Serveradress) event.server = f.Serveradress;
  const mods = await parseMods(f.Mods || "", f["Minecraft-version"], fetch);
  if (mods.length) Object.assign(event, { minecraft: f["Minecraft-version"], mods });
  return event;
}

// Ett event med fel behåller sin förra version, så att ett skrivfel inte tar bort det för spelarna.
async function build(current, issues, fetch) {
  const events = current.filter(e => !/^event-\d+$/.test(e.id));
  const errors = {};
  for (const issue of issues) {
    try { events.push(await toEvent(issue, fetch)); }
    catch (ex) {
      errors[issue.number] = ex.message;
      events.push(...current.filter(e => e.id === "event-" + issue.number));
    }
  }
  return { events, errors };
}

const isEvent = i => !i.pull_request && /^### Datum\r?$/m.test(i.body || "");

async function main() {
  const { action, issue } = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (!isEvent(issue)) return;
  const repo = process.env.GITHUB_REPOSITORY;
  const api = async (path, options) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/issues${path}`, { ...options, headers: { Authorization: "Bearer " + process.env.GH_TOKEN } });
    if (!res.ok) throw new Error(`GitHub svarade ${res.status} på ${path}`);
    return res.json();
  };
  // shortcut: högst 100 öppna event, bläddra igenom flera sidor om det blir fler.
  const open = (await api(`?state=open&creator=${repo.split("/")[0]}&per_page=100`)).filter(i => isEvent(i) && i.number !== issue.number);
  const live = action !== "deleted" && issue.state === "open";
  if (live) open.push(issue);

  const { events, errors } = await build(JSON.parse(fs.readFileSync("events.json", "utf8")), open, fetch);
  fs.writeFileSync("events.json", JSON.stringify(events, null, 2) + "\n");
  const git = (...args) => execFileSync("git", args, { stdio: ["ignore", "pipe", "inherit"] }).toString();
  if (git("status", "--porcelain", "events.json")) {
    git("-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-m", `Uppdatera event (ärende ${issue.number})`, "events.json");
    git("push");
  }
  if (action === "deleted") return;
  const error = errors[issue.number];
  const body = error ? `❌ ${error}\n\nTryck på **Edit** vid eventet, rätta och spara.`
    : live ? "✅ Klart! Eventet syns i EventHub Launcher om ungefär fem minuter.\n\n**Ändra:** tryck på **Edit** och spara. **Ta bort:** tryck på **Close issue**."
    : "Eventet är borttaget och försvinner från EventHub Launcher om ungefär fem minuter.";
  await api(`/${issue.number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
}

module.exports = { build };
if (require.main === module) main().catch(ex => { console.error(ex); process.exit(1); });
