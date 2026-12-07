/* City Pulse — reads data/pulse.json (built by the GitHub Action) and shows it as a map + feed. */
(() => {
  "use strict";

  const DATA_URL = "data/pulse.json";
  const REFRESH_MS = 5 * 60 * 1000;
  const SM_CENTER = [34.0195, -118.4912];
  const PAGE = 60;

  const CATS = {
    police:   { label: "Police",        color: "#5b9bff" },
    permit:   { label: "Permits",       color: "#f2a93b" },
    business: { label: "New businesses", color: "#36c584" },
    liquor:   { label: "Liquor licenses", color: "#e45fa6" },
  };

  // Common California code numbers that show up in police call types.
  const CODES = {
    "187": "Homicide", "207": "Kidnapping", "211": "Robbery", "215": "Carjacking",
    "240": "Assault", "242": "Battery", "245": "Assault w/ deadly weapon", "246": "Shooting at dwelling",
    "273.5": "Domestic violence", "314": "Indecent exposure", "415": "Disturbance",
    "417": "Brandishing weapon", "459": "Burglary", "470": "Forgery", "484": "Theft",
    "487": "Grand theft", "488": "Petty theft", "496": "Stolen property", "503": "Embezzlement",
    "594": "Vandalism", "602": "Trespassing", "647": "Disorderly conduct", "653": "Harassing calls",
    "5150": "Mental health hold", "10851": "Stolen vehicle", "11350": "Narcotics",
    "20001": "Hit and run (injury)", "20002": "Hit and run", "23152": "DUI", "23153": "DUI with injury",
  };

  // ---------- state ----------
  const store = {
    get(k, d) { try { const v = localStorage.getItem("cp:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem("cp:" + k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  const state = {
    data: null,
    on: store.get("on", { police: true, permit: true, business: true, liquor: true }),
    hours: store.get("hours2", 336),
    radius: store.get("radius", 0),
    center: store.get("center", SM_CENTER),
    q: "",
    shown: PAGE,
    activeId: null,
  };

  // ---------- dom ----------
  const $ = (id) => document.getElementById(id);
  const els = {
    meta: $("meta"), chips: $("chips"), windowSel: $("windowSel"), radiusSel: $("radiusSel"),
    search: $("search"), summary: $("summary"), warn: $("warn"), feed: $("feed"),
    refresh: $("refreshBtn"), locate: $("locateBtn"),
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- map ----------
  const map = L.map("map", { zoomControl: false, attributionControl: true }).setView(SM_CENTER, 14);
  L.control.zoom({ position: "topright" }).addTo(map);
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/";
  L.tileLayer(ESRI + "World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 16, maxNativeZoom: 16,
    attribution: "Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors",
  }).addTo(map);
  L.tileLayer(ESRI + "World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 16, maxNativeZoom: 16, pane: "overlayPane",
  }).addTo(map);
  map.setMaxZoom(18);

  const layer = L.layerGroup().addTo(map);
  const markers = new Map();
  const centerMarker = L.marker(state.center, {
    draggable: true,
    icon: L.divIcon({ className: "", html: '<div class="center-pin"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }),
    zIndexOffset: 1000,
  });
  const ring = L.circle(state.center, { radius: 1, color: "#5b9bff", weight: 1, opacity: .6, fillOpacity: .04, interactive: false });
  centerMarker.on("dragend", () => {
    const p = centerMarker.getLatLng();
    state.center = [p.lat, p.lng];
    store.set("center", state.center);
    render();
  });

  // ---------- utils ----------
  function miles(a, b) {
    const R = 3958.8, r = Math.PI / 180;
    const dLat = (b[0] - a[0]) * r, dLng = (b[1] - a[1]) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function ago(iso) {
    if (!iso) return "";
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (s < 60) return "now";
    if (s < 3600) return Math.round(s / 60) + "m";
    if (s < 86400) return Math.round(s / 3600) + "h";
    if (s < 86400 * 14) return Math.round(s / 86400) + "d";
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function fmtTime(iso) {
    if (!iso) return "";
    return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function titleCase(s) {
    s = String(s || "").trim();
    return s === s.toUpperCase() ? s.toLowerCase().replace(/(^|[\s\-\/(])([a-z])/g, (m, a, b) => a + b.toUpperCase()) : s;
  }

  function policeTitle(raw) {
    const s = String(raw || "").trim();
    const m = s.match(/^(\d{3,5}(?:\.\d)?)\b\s*[-–:]?\s*(.*)$/);
    if (m) {
      const label = CODES[m[1]];
      const rest = titleCase(m[2]);
      const same = rest && (label.toLowerCase().includes(rest.toLowerCase()) || rest.toLowerCase().includes(label.toLowerCase()));
      if (label && rest && !same) return `${label} — ${rest}`;
      if (label) return label;
    }
    return titleCase(s) || "Police call";
  }

  function money(n) {
    if (!n) return "";
    return n >= 1e6 ? "$" + (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? "$" + Math.round(n / 1e3) + "K" : "$" + Math.round(n);
  }

  function describe(it) {
    const d = it.d || {};
    const tags = [];
    let title = it.title, sub = it.addr || "";
    const rows = [];

    if (it.cat === "police") {
      title = policeTitle(it.title);
      if (d.disposition) tags.push(["plain", titleCase(d.disposition)]);
      rows.push(["Received", d.date_only ? new Date(it.t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " (no time given)" : fmtTime(it.t)]);
      if (d.cleared) rows.push(["Cleared", fmtTime(d.cleared)]);
      if (d.disposition) rows.push(["Outcome", titleCase(d.disposition)]);
      if (d.beat) rows.push(["Beat", d.beat]);
      rows.push(["Call type", it.title]);
    } else if (it.cat === "permit") {
      tags.push(["", d.stage || "Permit"]);
      if (d.valuation) tags.push(["plain", money(d.valuation)]);
      if (d.units && d.units !== "0") tags.push(["plain", d.units + " units"]);
      if (/demo/i.test(it.title + " " + (d.desc || ""))) tags.push(["", "Demolition"]);
      if (d.desc) sub = (it.addr ? it.addr + " · " : "") + d.desc;
      rows.push([d.stage || "Date", fmtTime(it.t)]);
      if (d.status) rows.push(["Status", titleCase(d.status)]);
      if (d.project) rows.push(["Project", d.project]);
      if (d.valuation) rows.push(["Valuation", money(d.valuation)]);
      if (d.permit) rows.push(["Permit #", d.permit]);
      if (d.desc) rows.push(["Work", d.desc]);
    } else if (it.cat === "business") {
      tags.push(["", "New license"]);
      if (d.type) tags.push(["plain", d.type]);
      rows.push(["First seen", d.first_seen]);
      if (d.type) rows.push(["Type", d.type]);
      if (d.license) rows.push(["License #", d.license]);
    } else if (it.cat === "liquor") {
      tags.push(["", d.stage]);
      if (d.full_bar) tags.push(["", "Full bar"]);
      tags.push(["plain", d.type_desc]);
      rows.push(["Stage", d.stage]);
      rows.push(["License", (d.types || [`${d.type_desc} (${d.type})`]).join(", ")]);
      if (d.stage === "Filing at existing spot") rows.push(["Note", "Already licensed here; often a new owner or a license change"]);
      if (d.owner && d.owner !== title) rows.push(["Owner", d.owner]);
      if (d.status) rows.push(["ABC status", d.status]);
      if (!d.undated) rows.push(["Date", fmtTime(it.t)]);
      if (d.file) rows.push(["ABC file #", d.file]);
    }
    return { title, sub, tags, rows };
  }

  // ---------- filtering ----------
  function visibleItems() {
    if (!state.data) return [];
    const cutoff = Date.now() - state.hours * 3600 * 1000;
    const q = state.q.trim().toLowerCase();
    const out = [];
    for (const it of state.data.items) {
      if (!state.on[it.cat]) continue;
      // New businesses and liquor licenses move slowly, so the time window only applies to calls and permits.
      const slow = it.cat === "business" || it.cat === "liquor";
      if (!slow && Date.parse(it.t) < cutoff) continue;
      const hasPin = it.lat != null && it.lng != null;
      it._dist = hasPin ? miles(state.center, [it.lat, it.lng]) : null;
      if (state.radius > 0 && (!hasPin || it._dist > state.radius)) continue;
      if (q) {
        const hay = (it.title + " " + (it.addr || "") + " " + JSON.stringify(it.d || {})).toLowerCase() + " " + describe(it).title.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(it);
    }
    return out;
  }

  // ---------- render ----------
  function renderChips(items) {
    const counts = {};
    // count with every category switched on so the badges stay meaningful
    const saved = state.on; state.on = { police: true, permit: true, business: true, liquor: true };
    for (const it of visibleItems()) counts[it.cat] = (counts[it.cat] || 0) + 1;
    state.on = saved;
    els.chips.innerHTML = Object.entries(CATS).map(([k, c]) =>
      `<button class="chip" style="--c:${c.color}" data-cat="${k}" aria-pressed="${!!state.on[k]}"><i></i>${c.label}<b>${counts[k] || 0}</b></button>`
    ).join("");
  }

  function renderSummary(items) {
    const n = items.length;
    const where = state.radius > 0 ? `within ${state.radius === 0.25 ? "¼" : state.radius === 0.5 ? "½" : state.radius} mi of the pin` : "in Santa Monica";
    const parts = Object.keys(CATS).filter((k) => state.on[k]).map((k) => {
      const c = items.filter((i) => i.cat === k).length;
      return c ? `${c} ${CATS[k].label.toLowerCase()}` : null;
    }).filter(Boolean);
    els.summary.innerHTML = n
      ? `<strong>${n}</strong> ${n === 1 ? "thing" : "things"} ${where}${parts.length > 1 ? ": " + esc(parts.join(", ")) : ""}.`
      : "";
  }

  function renderWarn() {
    const s = (state.data && state.data.sources) || {};
    const bad = Object.entries(s).filter(([, v]) => !v.ok).map(([k]) => CATS[k] ? CATS[k].label : k);
    const notes = [];
    if (bad.length) notes.push(`Couldn't refresh ${bad.join(", ")} on the last update, so showing the last good data.`);
    if (state.data && state.data.generated_at) {
      const age = (Date.now() - Date.parse(state.data.generated_at)) / 3600000;
      if (age > 3) notes.push(`Data is ${Math.round(age)} hours old. Check the GitHub Action.`);
    }
    els.warn.hidden = !notes.length;
    els.warn.textContent = notes.join(" ");
  }

  function renderMap(items) {
    layer.clearLayers();
    markers.clear();
    for (const it of items) {
      if (it.lat == null || it.lng == null) continue;
      const c = CATS[it.cat].color;
      const recent = Date.now() - Date.parse(it.t) < 3 * 3600 * 1000;
      const m = L.circleMarker([it.lat, it.lng], {
        radius: recent ? 7 : 5.5, color: "#0d1014", weight: 1.5,
        fillColor: c, fillOpacity: recent ? 0.95 : 0.7,
      });
      const d = describe(it);
      m.bindPopup(
        `<div class="pop-cat" style="color:${c}">${esc(CATS[it.cat].label)}</div>` +
        `<div class="pop-title">${esc(d.title)}</div>` +
        `<div class="pop-addr">${esc(it.addr || "")}</div>` +
        `<dl class="pop-dl">${d.rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`,
        { maxWidth: 300 }
      );
      m.on("click", () => highlight(it.id, false));
      m.addTo(layer);
      markers.set(it.id, m);
    }
    if (state.radius > 0) {
      centerMarker.setLatLng(state.center).addTo(map);
      ring.setLatLng(state.center).setRadius(state.radius * 1609.34).addTo(map);
    } else {
      centerMarker.remove();
      ring.remove();
    }
  }

  function renderFeed(items) {
    if (!state.data) { els.feed.innerHTML = `<li class="empty">Loading…</li>`; return; }
    if (!state.data.generated_at) {
      els.feed.innerHTML = `<li class="empty">No data yet. In GitHub, open the Actions tab and run "Update City Pulse data" once, then refresh.</li>`;
      return;
    }
    if (!items.length) {
      els.feed.innerHTML = `<li class="empty">Nothing matches. Try a longer time window or a bigger area.</li>`;
      return;
    }
    const slice = items.slice(0, state.shown);
    els.feed.innerHTML = slice.map((it) => {
      const d = describe(it);
      const pin = it.lat != null;
      const dist = pin && state.radius > 0 ? `<span class="dist">${it._dist.toFixed(2)} mi</span>` : "";
      const when = it.d && it.d.undated ? "pending" : ago(it.t);
      return `<li class="item cat-${it.cat}${pin ? "" : " nomap"}${it.id === state.activeId ? " active" : ""}" data-id="${esc(it.id)}">
        <span class="bar"></span>
        <div class="body">
          <div class="t1">${esc(d.title)}</div>
          <div class="t2">${esc(d.sub)}</div>
          ${d.tags.length ? `<div class="tags">${d.tags.map(([cls, t]) => `<span class="tag ${cls}">${esc(t)}</span>`).join("")}</div>` : ""}
        </div>
        <div class="when">${esc(when)}${dist}</div>
      </li>`;
    }).join("") + (items.length > state.shown ? `<li><button class="more" id="moreBtn">Show more (${items.length - state.shown} left)</button></li>` : "");
  }

  function render() {
    const items = visibleItems();
    renderChips(items);
    renderSummary(items);
    renderWarn();
    renderMap(items);
    renderFeed(items);
  }

  function highlight(id, fly) {
    state.activeId = id;
    els.feed.querySelectorAll(".item.active").forEach((n) => n.classList.remove("active"));
    const row = els.feed.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (row) {
      row.classList.add("active");
      if (!fly) row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    const m = markers.get(id);
    if (m && fly) {
      map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 16), { duration: 0.6 });
      setTimeout(() => m.openPopup(), 650);
    }
  }

  function renderMeta() {
    if (!state.data) return;
    const g = state.data.generated_at;
    if (!g) { els.meta.textContent = "Santa Monica · waiting for first update"; return; }
    const age = g ? (Date.now() - Date.parse(g)) / 60000 : Infinity;
    const label = age < 1 ? "just now" : age < 60 ? `${Math.round(age)} min ago` : ago(g) + " ago";
    els.meta.textContent = `Santa Monica · updated ${label}`;
    document.querySelector(".pulse-dot").classList.toggle("stale", age > 180);
  }

  // ---------- data ----------
  async function load() {
    els.refresh.classList.add("spin");
    try {
      const r = await fetch(DATA_URL + "?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status);
      state.data = await r.json();
      render();
      renderMeta();
    } catch (e) {
      if (!state.data) {
        els.feed.innerHTML = `<li class="empty">No data yet. Run the "Update City Pulse data" GitHub Action once, then refresh.</li>`;
        els.meta.textContent = "Santa Monica · no data yet";
      }
    } finally {
      els.refresh.classList.remove("spin");
    }
  }

  // ---------- events ----------
  els.chips.addEventListener("click", (e) => {
    const b = e.target.closest(".chip");
    if (!b) return;
    state.on[b.dataset.cat] = !state.on[b.dataset.cat];
    store.set("on", state.on);
    state.shown = PAGE;
    render();
  });
  els.windowSel.value = String(state.hours);
  els.windowSel.addEventListener("change", () => {
    state.hours = +els.windowSel.value; store.set("hours2", state.hours); state.shown = PAGE; render();
  });
  els.radiusSel.value = String(state.radius);
  els.radiusSel.addEventListener("change", () => {
    state.radius = +els.radiusSel.value; store.set("radius", state.radius); state.shown = PAGE;
    render();
    if (state.radius > 0) map.fitBounds(ring.getBounds(), { padding: [20, 20] });
  });
  let qTimer;
  els.search.addEventListener("input", () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(() => { state.q = els.search.value; state.shown = PAGE; render(); }, 150);
  });
  els.feed.addEventListener("click", (e) => {
    if (e.target.id === "moreBtn") { state.shown += PAGE; render(); return; }
    const row = e.target.closest(".item");
    if (row) highlight(row.dataset.id, true);
  });
  els.refresh.addEventListener("click", load);
  els.locate.addEventListener("click", () => {
    if (!navigator.geolocation) return;
    els.locate.querySelector("span").textContent = "Locating…";
    navigator.geolocation.getCurrentPosition((pos) => {
      state.center = [pos.coords.latitude, pos.coords.longitude];
      store.set("center", state.center);
      if (!state.radius) { state.radius = 0.5; els.radiusSel.value = "0.5"; store.set("radius", 0.5); }
      els.locate.querySelector("span").textContent = "Near me";
      render();
      map.fitBounds(ring.getBounds(), { padding: [20, 20] });
    }, () => {
      els.locate.querySelector("span").textContent = "Location blocked";
      setTimeout(() => (els.locate.querySelector("span").textContent = "Near me"), 2500);
    }, { enableHighAccuracy: true, timeout: 10000 });
  });

  setInterval(load, REFRESH_MS);
  setInterval(renderMeta, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  render();
  load();
})();
