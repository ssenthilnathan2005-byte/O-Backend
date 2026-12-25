"use strict";
// Pure helpers for the Tamil Nadu hospital directory import (no database here).
const crypto = require("crypto");

const DISTRICTS = [
  "Ariyalur", "Chengalpattu", "Chennai", "Coimbatore", "Cuddalore", "Dharmapuri", "Dindigul",
  "Erode", "Kallakurichi", "Kanchipuram", "Kanyakumari", "Karur", "Krishnagiri", "Madurai",
  "Mayiladuthurai", "Nagapattinam", "Namakkal", "Perambalur", "Pudukkottai", "Ramanathapuram",
  "Ranipet", "Salem", "Sivaganga", "Tenkasi", "Thanjavur", "The Nilgiris", "Theni",
  "Thiruvallur", "Thiruvarur", "Thoothukkudi", "Tiruchirappalli", "Tirunelveli", "Tirupattur",
  "Tiruppur", "Tiruvannamalai", "Vellore", "Viluppuram", "Virudhunagar",
];
const ALIASES = {
  tuticorin: "Thoothukkudi", thoothukudi: "Thoothukkudi", trichy: "Tiruchirappalli",
  tiruchy: "Tiruchirappalli", trichirappalli: "Tiruchirappalli", kanniyakumari: "Kanyakumari",
  villupuram: "Viluppuram", nilgiris: "The Nilgiris", tiruvallur: "Thiruvallur",
  tiruvarur: "Thiruvarur", kancheepuram: "Kanchipuram", sivagangai: "Sivaganga",
  tirunelvelikattabomman: "Tirunelveli", tiruvanamalai: "Tiruvannamalai",
};
const key = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const DISTRICT_BY_KEY = new Map(DISTRICTS.map((d) => [key(d), d]));

function normalizeDistrict(raw) {
  const k = key(raw).replace(/district$/, "");
  return DISTRICT_BY_KEY.get(k) || ALIASES[k] || null;
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  const s = String(text).replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      rows.push(row); row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

// Column names differ between downloads, so each field accepts several.
const COLUMNS = {
  name: ["hospitalname", "healthfacilityname", "facilityname", "name"],
  state: ["state", "statename"],
  district: ["district", "districtname"],
  address: ["addressoriginalfirstline", "address", "location"],
  pincode: ["pincode", "pin"],
  phone: ["telephone", "mobilenumber", "landlinenumber", "phone", "contactnumber"],
  ownership: ["hospitalcategory", "ownership", "facilityownership"],
  category: ["hospitalcaretype", "facilitytype", "category"],
  coords: ["locationcoordinates", "coordinates"],
  lat: ["latitude", "lat"],
  lng: ["longitude", "lng", "lon", "long"],
};
const EMPTY = new Set(["", "0", "na", "n/a", "null", "nil", "none", "-", "notavailable"]);
const clean = (v, max = 300) => {
  const t = String(v ?? "").replace(/\s+/g, " ").trim();
  return EMPTY.has(t.toLowerCase().replace(/ /g, "")) ? "" : t.slice(0, max);
};

// Coordinates outside Tamil Nadu are dropped rather than shown in the wrong place.
function validCoords(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= 8 && lat <= 13.7 && lng >= 76 && lng <= 80.5;
}

function makeId(name, pincode, district) {
  const h = crypto.createHash("sha1").update([key(name), key(pincode) || key(district)].join("|")).digest("hex");
  return "dir_" + h.slice(0, 16);
}

function rowsFromCsv(text) {
  const [header, ...data] = parseCsv(text);
  if (!header) throw new Error("The file is empty");
  const heads = header.map(key);
  const idx = {};
  for (const [field, names] of Object.entries(COLUMNS)) {
    idx[field] = names.map((n) => heads.indexOf(n)).filter((i) => i >= 0);
  }
  if (!idx.name.length) throw new Error("No hospital name column. Columns found: " + header.join(", "));
  if (!idx.state.length) throw new Error("No state column. Columns found: " + header.join(", "));

  const byId = new Map();
  const stats = { total: data.length, tamilNadu: 0, duplicates: 0, noDistrict: 0, noCoords: 0 };
  for (const r of data) {
    const get = (f) => { for (const i of idx[f]) { const v = clean(r[i]); if (v) return v; } return ""; };
    if (key(get("state")) !== "tamilnadu") continue;
    const name = get("name");
    if (!name) continue;
    stats.tamilNadu++;
    const district = normalizeDistrict(get("district"));
    const pincode = (get("pincode").match(/\b6\d{5}\b/) || [""])[0];
    let lat = parseFloat(get("lat")), lng = parseFloat(get("lng"));
    const m = get("coords").match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
    if (!validCoords(lat, lng) && m) { lat = parseFloat(m[1]); lng = parseFloat(m[2]); }
    const ok = validCoords(lat, lng);
    const id = makeId(name, pincode, district);
    if (byId.has(id)) { stats.duplicates++; continue; }
    if (!district) stats.noDistrict++;
    if (!ok) stats.noCoords++;
    byId.set(id, {
      id, name, district, pincode,
      address: get("address"), phone: get("phone").slice(0, 60),
      ownership: get("ownership"), category: get("category"),
      lat: ok ? lat : null, lng: ok ? lng : null,
    });
  }
  return { rows: [...byId.values()], stats };
}

module.exports = { DISTRICTS, normalizeDistrict, parseCsv, rowsFromCsv, makeId, validCoords };
