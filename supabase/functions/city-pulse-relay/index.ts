// City Pulse relay: fetches four fixed public feeds that browsers can't read directly.
// Read-only. Uses no database tables and no secrets.
//   ?feed=air   aircraft over the Santa Monica / Malibu coast (adsb.fi, personal non-commercial use)
//   ?feed=chp   current CHP incidents on this stretch
//   ?feed=cams  which Caltrans camera streams are up
//   ?feed=fire  ALERTCalifornia wildfire cameras on this stretch and when each last sent a frame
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

const CAMS = [100, 101, 102, 103, 104, 105, 200, 201, 202, 203, 204, 229, 230, 231, 232, 233, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 249, 250];
async function cams() {
  const todo = [...CAMS], up: string[] = [];
  let answered = 0;
  const run = async () => {
    for (let c; (c = todo.shift()); ) {
      try {
        const r = await fetch(`https://wzmedia.dot.ca.gov/D7/CCTV-${c}.stream/playlist.m3u8`, { headers: UA, signal: AbortSignal.timeout(6000) });
        await r.body?.cancel();
        answered++;
        if (r.ok) up.push(String(c));
      } catch { /* no answer: counts as down */ }
    }
  };
  await Promise.all(Array.from({ length: 8 }, run));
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

const FEEDS: Record<string, { ttl: number; get: () => Promise<unknown> }> = {
  air: { ttl: 14, get: air }, chp: { ttl: 60, get: chp }, cams: { ttl: 180, get: cams }, fire: { ttl: 180, get: fire },
};
type Hit = { at: number; data: unknown };
const good = new Map<string, Hit>(), busy = new Map<string, Promise<Hit>>(), wait = new Map<string, number>();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const name = new URL(req.url).searchParams.get("feed") || "";
  const send = (o: unknown, status: number, age: number) =>
    new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": `public, max-age=${age}` } });
  if (req.method !== "GET" || !Object.hasOwn(FEEDS, name)) return send({ error: "unknown feed" }, 404, 60);
  const { ttl, get } = FEEDS[name], now = Date.now(), old = good.get(name);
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
    if (name !== "air" && old && now - old.at < 600000) return send(old, 200, 10);
    return send({ error: "feed unavailable" }, 502, 20);
  }
});
