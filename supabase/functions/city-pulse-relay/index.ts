// City Pulse relay: fetches fixed public feeds that browsers can't read directly.
// Its only database use is its own table, city_pulse_frames (links for the time-lapse).
//   ?feed=air   aircraft over the Santa Monica / Malibu coast (adsb.fi, personal non-commercial use)
//   ?feed=chp   current CHP incidents on this stretch
//   ?feed=cams  which Caltrans camera streams are up
//   ?feed=fire  ALERTCalifornia wildfire cameras on this stretch and when each last sent a frame
//   ?feed=road  PCH, Topanga, Kanan and I-10 closures plus highway sign messages (Caltrans)
//   ?feed=hot   heat spots seen by NASA satellites in the last day
//   ?feed=windy webcams from Windy (needs the WINDY_KEY secret)
//   ?feed=record           saves one set of time-lapse links; called every 10 minutes by a database timer
//   ?feed=lapse&site=NAME  the last day of picture links for one lookout
const BOX = { s: 33.95, n: 34.2, w: -119.04, e: -118.39 };
const inBox = (la: number, lo: number) => la > BOX.s && la < BOX.n && lo > BOX.w && lo < BOX.e;
const UA = { "User-Agent": "CityPulse/2.0 (personal project)" };
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

async function grab(url: string, ms = 12000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`upstream ${r.status}`);
  return r;
}

async function air() {
  const j = await (await grab("https://opendata.adsb.fi/api/v3/lat/34.07/lon/-118.71/dist/20")).json();
  // deno-lint-ignore no-explicit-any
  return (j.ac || []).filter((a: any) => a.lat && a.lon && a.alt_baro !== "ground" && inBox(a.lat, a.lon))
    // deno-lint-ignore no-explicit-any
    .map((a: any) => ({ f: (a.flight || "").trim(), t: a.t || "", alt: Number(a.alt_baro) || 0, gs: a.gs || 0, tr: a.track || 0, la: a.lat, lo: a.lon }));
}

async function chp() {
  const x = await (await grab("https://media.chp.ca.gov/sa_xml/sa.xml")).text();
  if (!x.includes("<State>")) throw new Error("unexpected CHP format");
  const out = [];
  for (const m of x.matchAll(/<Log ID = "(.*?)">([\s\S]*?)<\/Log>/g)) {
    const g = m[2].match(/<LATLON>"(\d+):(\d+)"/);
    if (!g) continue;
    const la = +g[1] / 1e6, lo = -g[2] / 1e6;
    if (!inBox(la, lo)) continue;
    const f = (k: string) => (m[2].match(new RegExp(`<${k}>"(.*?)"</${k}>`)) || [])[1] || "";
    out.push({ id: m[1], k: f("LogType").replace(/^\w+-/, ""), a: f("Location"), tm: f("LogTime"), la, lo });
  }
  return out;
}

// Camera list comes from Caltrans itself, looked up once an hour. Same area and roads as scripts/update.py.
const ROADS = ["SR-1", "I-10", "US-101", "I-405", "SR-23", "SR-27", "I-105"];
let camList: { at: number; list: [string, string][] } = { at: 0, list: [] };
async function camUrls() {
  if (Date.now() - camList.at < 3600000) return camList.list;
  const j = await (await grab("https://cwwp2.dot.ca.gov/data/d7/cctv/cctvStatusD07.json", 20000)).json();
  const list: [string, string][] = [];
  for (const { cctv: c } of j.data) {
    const l = c.location, la = +l.latitude, lo = +l.longitude, v = c.imageData.streamingVideoURL || "", id = l.locationName.match(/\((\d+)\)/)?.[1];
    if (id && c.inService === "true" && ROADS.includes(l.route) && la > 33.9 && la < 34.3 && lo > -119.31 && lo < -118.355 && v.startsWith("https://wzmedia.dot.ca.gov/")) list.push([id, v]);
  }
  if (list.length) camList = { at: Date.now(), list };
  return list;
}
async function cams() {
  const todo = [...await camUrls()], up: string[] = [];
  let answered = 0;
  const run = async () => {
    for (let c; (c = todo.shift()); ) {
      try {
        const r = await fetch(c[1], { headers: UA, signal: AbortSignal.timeout(6000) });
        await r.body?.cancel();
        answered++;
        if (r.ok) up.push(c[0]);
      } catch { /* no answer: counts as down */ }
    }
  };
  await Promise.all(Array.from({ length: 16 }, run));
  if (!answered) throw new Error("camera server not answering");
  return up;
}

async function fire() {
  const j = await (await grab("https://cameras.alertcalifornia.org/public-camera-data/all_cameras-v3.json", 20000)).json();
  const out = [];
  for (const x of j.features || []) {
    const [lo, la] = x.geometry?.coordinates || [], p = x.properties || {};
    if (/^[\w-]+$/.test(p.id || "") && inBox(la, lo)) out.push({ id: p.id, n: p.name || p.id, la, lo, ts: (p.last_frame_ts || 0) * 1000 });
  }
  if (!out.length) throw new Error("no wildfire cameras found");
  return out;
}

// deno-lint-ignore no-explicit-any
type Any = any;
async function road() {
  const base = "https://cwwp2.dot.ca.gov/data/d7/";
  const [L, C] = await Promise.all([grab(base + "lcs/lcsStatusD07.json", 40000).then((r) => r.json()), grab(base + "cms/cmsStatusD07.json", 20000).then((r) => r.json())]);
  const now = Date.now() / 1000, seen = new Set<string>(), active: Any[] = [], next: Any[] = [];
  for (const { lcs: x } of L.data as Any[]) {
    const b = x.location.begin, e = x.location.end, c = x.closure, t = c.closureTimestamp;
    const la = +b.beginLatitude, lo = +b.beginLongitude;
    if (!["SR-1", "SR-27", "SR-23", "I-10"].includes(b.beginRoute) || !inBox(la, lo) || la < 33.995) continue;
    if (c.code1098.isCode1098 === "true" || c.code1022.isCode1022 === "true") continue; // finished or cancelled
    const s = +t.closureStartEpoch, end = t.isClosureEndIndefinite === "true" ? null : +t.closureEndEpoch;
    if (end && end < now) continue;
    const o = { r: b.beginRoute, a: b.beginLocationName, b: e.endLocationName, dir: x.location.travelFlowDirection, type: c.typeOfClosure, fac: c.facility, work: c.typeOfWork, s: s * 1000, e: end && end * 1000, la, lo, la2: +e.endLatitude || la, lo2: +e.endLongitude || lo };
    const k = [o.r, o.a, o.b, o.dir, o.fac, s].join("|");
    if (seen.has(k)) continue;
    seen.add(k);
    if (c.code1097.isCode1097 === "true" && s <= now) active.push(o);
    else if (s > now - 3600 && s < now + 7 * 86400) next.push(o);
  }
  const signs = [];
  for (const { cms: x } of C.data as Any[]) {
    const l = x.location, la = +l.latitude, lo = +l.longitude, m = x.message;
    if (x.inService !== "true" || !inBox(la, lo)) continue;
    const page = (n: number) => [1, 2, 3].map((i) => (m["phase" + n]?.[`phase${n}Line${i}`] || "").trim()).filter((v) => v && v !== "Not Reported").join(" ");
    const text = [page(1), page(2)].filter(Boolean);
    if (text.length) signs.push({ r: l.route, n: l.locationName.replace(/\s+/g, " ").trim(), dir: l.direction, la, lo, text });
  }
  next.sort((a, b) => a.s - b.s);
  return { active, next, signs };
}

const FC = "https://cameras.alertcalifornia.org";
async function table(q: string, init: RequestInit = {}) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/city_pulse_frames${q}`, { ...init, headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal", ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`table ${r.status}`);
  return r;
}
async function record() {
  const slot = Math.floor(Date.now() / 600000);
  if ((await (await table(`?select=slot&slot=eq.${slot}`)).json()).length) return { saved: 0 };
  const bySite = new Map<string, Any>();
  for (const c of await fire()) {
    const site = c.id.replace(/-cam\d+$/, ""), old = bySite.get(site);
    if (Date.now() - c.ts > 3600000) continue;
    // one camera per lookout: the first, except where the second has the better view
    if (!old || (["wilshire", "corralcanyon"].includes(site) && c.id.endsWith("cam02"))) bySite.set(site, c);
  }
  const frames: Record<string, string> = {}, todo = [...bySite];
  const run = async () => {
    for (let e; (e = todo.shift()); ) {
      try {
        const r = await fetch(`${FC}/public-camera-data/${e[1].id}/latest-frame.jpg`, { method: "HEAD", redirect: "manual", headers: UA, signal: AbortSignal.timeout(8000) });
        const p = r.headers.get("location") || "";
        if (/^\/insight\/[\w\-/.]+\.jpg$/.test(p)) frames[e[0]] = p;
      } catch { /* skip this lookout this time */ }
    }
  };
  await Promise.all([run(), run(), run(), run()]);
  const n = Object.keys(frames).length;
  if (!n) throw new Error("no frames");
  await table("", { method: "POST", body: JSON.stringify({ slot, frames }) });
  await table(`?at=lt.${new Date(Date.now() - 26 * 3600000).toISOString()}`, { method: "DELETE" });
  return { saved: n };
}
async function lapse(site: string) {
  const rows = await (await table(`?select=at,p:frames->>${site}&order=slot.asc&limit=200`)).json();
  return rows.filter((x: Any) => x.p).map((x: Any) => [Date.parse(x.at), FC + x.p]);
}

// Heat seen from space (NASA FIRMS, NOAA-20 and NOAA-21). A week of data shows which spots are always hot,
// such as refineries and landfills, so those can be marked as not new.
async function hot() {
  const base = "https://firms.modaps.eosdis.nasa.gov/data/active_fire/";
  const files = ["noaa-20-viirs-c2/csv/J1", "noaa-21-viirs-c2/csv/J2"].map((f) => `${base}${f}_VIIRS_C2_USA_contiguous_and_Hawaii_7d.csv`);
  const got = await Promise.allSettled(files.map((u) => grab(u, 30000).then((r) => r.text())));
  const all: { la: number; lo: number; t: number; c: string }[] = [];
  let read = 0;
  for (const g of got) {
    if (g.status !== "fulfilled" || !g.value.startsWith("latitude")) continue;
    read++;
    const [head, ...rows] = g.value.trim().split("\n"), h = head.trim().split(","), at = (k: string) => h.indexOf(k);
    for (const r of rows) {
      const v = r.split(","), la = +v[at("latitude")], lo = +v[at("longitude")];
      if (!(la > 33.89 && la < 34.3 && lo > -119.32 && lo < -118.33)) continue;
      const hm = v[at("acq_time")].padStart(4, "0");
      all.push({ la, lo, t: Date.parse(`${v[at("acq_date")]}T${hm.slice(0, 2)}:${hm.slice(2)}:00Z`), c: v[at("confidence")] });
    }
  }
  if (!read) throw new Error("no heat data");
  const near = (a: Any, b: Any) => Math.hypot((a.la - b.la) * 111, (a.lo - b.lo) * 92) < 0.8; // km
  const out: Any[] = [];
  for (const p of all.filter((x) => Date.now() - x.t < 86400000).sort((a, b) => b.t - a.t)) {
    if (out.some((o) => near(o, p))) continue;
    const days = new Set(all.filter((x) => near(x, p)).map((x) => new Date(x.t - 8 * 3600000).toDateString()));
    out.push({ ...p, days: days.size });
  }
  return out;
}

// Windy webcams near the coast. Off until the WINDY_KEY secret is saved in Supabase.
async function windy() {
  const key = Deno.env.get("WINDY_KEY");
  if (!key) return { ready: false, list: [] };
  const r = await fetch("https://api.windy.com/webcams/api/v3/webcams?nearby=34.03,-118.68,60&limit=50&include=location,player,urls", { headers: { ...UA, "x-windy-api-key": key }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`windy ${r.status}`);
  const list = ((await r.json()).webcams || []).map((w: Any) => ({ id: String(w.webcamId), n: w.title || "Webcam", la: w.location?.latitude, lo: w.location?.longitude, p: w.player?.day || "", u: w.urls?.detail || "", at: Date.parse(w.lastUpdatedOn) || 0 }))
    .filter((w: Any) => /^\d+$/.test(w.id) && /^https:\/\/[\w.-]*windy\.com\//.test(w.p) && Date.now() - w.at < 86400000);
  return { ready: true, list };
}

const FEEDS: Record<string, { ttl: number; get: () => Promise<unknown> }> = {
  air: { ttl: 14, get: air }, chp: { ttl: 60, get: chp }, cams: { ttl: 180, get: cams }, fire: { ttl: 180, get: fire },
  road: { ttl: 300, get: road }, record: { ttl: 60, get: record },
  hot: { ttl: 900, get: hot }, windy: { ttl: 300, get: windy },
};
type Hit = { at: number; data: unknown };
const good = new Map<string, Hit>(), busy = new Map<string, Promise<Hit>>(), wait = new Map<string, number>();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const q = new URL(req.url).searchParams, site = q.get("site") || "";
  const feed = q.get("feed") || "", isLapse = feed === "lapse" && /^[a-z0-9]{2,40}$/.test(site), name = isLapse ? "lapse:" + site : feed;
  const send = (o: unknown, status: number, age: number) =>
    new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": `public, max-age=${age}` } });
  if (req.method !== "GET" || !(isLapse || Object.hasOwn(FEEDS, name))) return send({ error: "unknown feed" }, 404, 60);
  const { ttl, get } = isLapse ? { ttl: 120, get: () => lapse(site) } : FEEDS[name], now = Date.now(), old = good.get(name);
  if (old && now - old.at < ttl * 1000) return send(old, 200, 10);
  try {
    if ((wait.get(name) || 0) > now) throw new Error("backing off");
    let p = busy.get(name);
    if (!p) {
      p = get().then((data) => { const h = { at: Date.now(), data }; good.set(name, h); return h; }).finally(() => busy.delete(name));
      busy.set(name, p);
    }
    return send(await p, 200, 10);
  } catch (e) {
    if (!(e as Error).message.includes("backing off")) { wait.set(name, now + 60000); console.error(name, (e as Error).message); }
    // Planes move, so an old position is worse than none. The other feeds can be a few minutes old.
    if (name !== "air" && name !== "record" && old && now - old.at < 600000) return send(old, 200, 10);
    return send({ error: "feed unavailable" }, 502, 20);
  }
});
