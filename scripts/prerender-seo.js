// Runs AFTER `vite build`. Writes a real static index.html -- correct
// <head> (title/description/canonical/robots/OG), real static body content,
// and static JSON-LD -- for every route the SPA serves, plus a real
// dist/404.html for genuinely unmatched paths. Netlify serves a static file
// for a route in preference to the catch-all redirect (see netlify.toml),
// so crawlers and link previews see correct per-page content immediately,
// before any JS runs -- no request-time function involved, nothing that
// can 500. Real visitors get the identical JS bundle: main.jsx mounts with
// ReactDOM.createRoot(...).render(...) (not hydrateRoot), which unconditionally
// replaces everything under #root on load, so the prerendered body is purely
// a pre-JS snapshot for crawlers -- it can never diverge from what a real
// visitor with JS sees, because JS always overwrites it.
//
// Route data (CITIES, ALL_SERVICES, FOGGY_CITIES, BLOG_POSTS, etc.) is not
// duplicated here -- it's extracted directly from src/App.jsx's own literal
// `const NAME = ...` declarations (see extractConst below) and evaluated,
// so this script can never drift out of sync with the real site data, and
// App.jsx itself never needs to change.
//
// Also regenerates dist/sitemap.xml as the final build step: keeps every
// existing non-/pages/ entry (already includes every route type below --
// verified against public/sitemap.xml, not derived here) and refreshes the
// /pages/* entries from src/data/pages/*.json with today's date, so the
// deployed sitemap always matches what's actually published.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const distDir = path.join(root, "dist");
const pagesDir = path.join(root, "src", "data", "pages");
const templatePath = path.join(distDir, "index.html");
const sitemapPath = path.join(distDir, "sitemap.xml");
const appJsxPath = path.join(root, "src", "App.jsx");
const SITE = "https://commercialglassdoorwindowrepairservice.com";

// Every route is written to disk as <route>/index.html (see writeFile below).
// Netlify's static-asset layer does NOT redirect a bare-path request there on
// its own -- it serves the same file at both paths with 200 OK, confirmed by
// GSC reporting a dozen pages indexed and earning impressions under both
// forms. public/_redirects now carries explicit 301s for the known cases, but
// that list can't cover every route Google might crawl without a slash
// before it's ever requested with one, so every internal reference -- sitemap,
// canonical/og:url, JSON-LD, and every rendered <a href> -- must use the
// trailing-slash form directly, to avoid creating new bare-path discoveries
// that would need their own redirect added. Idempotent and safe on absolute
// URLs, bare paths, "/", and "/#fragment" anchor links (left alone -- same-page,
// not a route).
function withSlash(p) {
  if (!p || p.endsWith("/") || p.includes("#")) return p;
  return `${p}/`;
}

// Mirrors App.jsx's pickRotated/hashString exactly (see that file for why):
// cross-link lists used to always take a list's first N entries, piling
// inbound links onto whichever items sorted first and leaving later ones
// (e.g. Fairfax among Alexandria, Annandale, Arlington...) with none. This
// rotates each caller's starting offset by its own key instead, deterministically.
function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
function pickRotated(list, count, seedKey) {
  if (list.length === 0) return [];
  const n = Math.min(count, list.length);
  const start = hashString(seedKey) % list.length;
  return Array.from({ length: n }, (_, i) => list[(start + i) % list.length]);
}
// Mirrors App.jsx's nearestCities exactly.
function nearestCities(city, allCities, count = 3) {
  const others = allCities.filter(c => c.key !== city.key);
  const sameCounty = others.filter(c => c.county === city.county).sort((a, b) => a.key.localeCompare(b.key));
  const sameState = others.filter(c => c.county !== city.county && c.state === city.state).sort((a, b) => a.key.localeCompare(b.key));
  return [...sameCounty, ...sameState].slice(0, count);
}

if (!existsSync(templatePath)) {
  console.error(`prerender-seo: ${templatePath} not found -- did vite build run first?`);
  process.exit(1);
}

const template = readFileSync(templatePath, "utf8");
const appSource = readFileSync(appJsxPath, "utf8");

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// --- Pull plain-data consts straight out of App.jsx's source -------------
// Finds `const NAME = <expr>;` and returns the exact source text of <expr>,
// by scanning forward tracking string/bracket state to the terminating
// top-level semicolon. Works for any of App.jsx's top-level array/object/
// string literal consts (CITIES, ALL_SERVICES worth of arrays, etc.) without
// needing a JSX-aware parser, since none of these particular declarations
// contain JSX.
function extractConstSource(source, name) {
  const marker = `const ${name} = `;
  const start = source.indexOf(marker);
  if (start === -1) {
    throw new Error(`prerender-seo: could not find "const ${name} =" in App.jsx`);
  }
  let i = start + marker.length;
  let depth = 0;
  let inString = null;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inString = ch; continue; }
    if (ch === "[" || ch === "{" || ch === "(") depth++;
    else if (ch === "]" || ch === "}" || ch === ")") depth--;
    else if (ch === ";" && depth === 0) break;
  }
  if (i >= source.length) {
    throw new Error(`prerender-seo: unterminated "const ${name} =" in App.jsx`);
  }
  return source.slice(start + marker.length, i);
}

const DATA_NAMES = [
  "CITIES", "COMMERCIAL_SERVICES", "RESIDENTIAL_SERVICES", "SHOWER_SERVICES",
  "FOGGY_CITIES", "FOGGY_FAQS", "BLOG_POSTS", "WHY_CHOOSE_FACTS",
  "COMPANY", "COMPANY_SHORT", "PHONE", "PHONE_HREF", "MAX_TITLE_LEN",
  "FAQ_COMMERCIAL_GLASS_DOOR_REPAIR", "FAQ_COMMERCIAL_DOOR", "FAQ_HOMEPAGE",
];
const declarations = DATA_NAMES
  .map(name => `const ${name} = ${extractConstSource(appSource, name)};`)
  .join("\n");
const evalBody = `
  "use strict";
  ${declarations}
  const ALL_SERVICES = [...COMMERCIAL_SERVICES, ...RESIDENTIAL_SERVICES, ...SHOWER_SERVICES];
  return { ${DATA_NAMES.join(", ")}, ALL_SERVICES };
`;
const {
  CITIES, COMMERCIAL_SERVICES, RESIDENTIAL_SERVICES, SHOWER_SERVICES, ALL_SERVICES,
  FOGGY_CITIES, FOGGY_FAQS, BLOG_POSTS, WHY_CHOOSE_FACTS, COMPANY, COMPANY_SHORT,
  PHONE, PHONE_HREF, MAX_TITLE_LEN, FAQ_COMMERCIAL_GLASS_DOOR_REPAIR, FAQ_COMMERCIAL_DOOR, FAQ_HOMEPAGE,
} = new Function(evalBody)();

// Mirrors App.jsx's DOOR_SERVICE_KEYS exactly.
const DOOR_SERVICE_KEYS = new Set([
  "commercial-door", "commercial-glass-door-repair", "door-closers",
  "storefront-door-repair", "commercial-glass-door-replacement", "ada-door-repair",
]);

// --- Title builders, mirroring App.jsx's truncateTitle/generatedPageTitle/
// servicePageTitle/cityPageTitle exactly (see App.jsx for the rationale) ---
function truncateTitle(str, maxLen = MAX_TITLE_LEN) {
  if (str.length <= maxLen) return str;
  const cut = str.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}
function generatedPageTitle(rawTitle) {
  const raw = (rawTitle || "").trim();
  const hasBrand = /commercial glass|window repair/i.test(raw);
  if (hasBrand) return truncateTitle(raw);
  const withSuffix = `${raw} | ${COMPANY_SHORT}`;
  return withSuffix.length <= MAX_TITLE_LEN ? withSuffix : truncateTitle(raw);
}
// Joins segments with " | ", dropping from the end until it fits -- see
// App.jsx's buildSegmentedTitle for the full rationale (truncateTitle's
// mid-string cut was landing between segments, leaving a dangling "|" or
// a brand name cut off after one word on most service/city titles).
function buildSegmentedTitle(segments, maxLen = MAX_TITLE_LEN) {
  for (let i = segments.length; i >= 1; i--) {
    const candidate = segments.slice(0, i).join(" | ");
    if (candidate.length <= maxLen) return candidate;
  }
  return truncateTitle(segments[0], maxLen);
}
function servicePageTitle(svcName) {
  return buildSegmentedTitle([svcName, "Northern VA, DC & MD", COMPANY_SHORT]);
}
function cityPageTitle(cityName, state) {
  return buildSegmentedTitle([`Commercial Glass Repair in ${cityName}, ${state}`, COMPANY_SHORT]);
}

// --- Generated pages (src/data/pages/*.json) + the same cross-link index
// GeneratedPage/ServicePage/CityPage build at runtime (buildGeneratedIndex
// in App.jsx), reproduced here off the same files. ------------------------
const pageFiles = existsSync(pagesDir) ? readdirSync(pagesDir).filter(f => f.endsWith(".json")) : [];
const generatedPages = {};
for (const file of pageFiles) {
  const slug = file.replace(/\.json$/, "");
  const data = JSON.parse(readFileSync(path.join(pagesDir, file), "utf8"));
  if (!data.title || !data.meta_description) continue;
  generatedPages[slug] = data;
}
function buildGeneratedIndex(field) {
  const index = {};
  for (const [slug, entry] of Object.entries(generatedPages)) {
    const value = entry[field];
    if (!value) continue;
    (index[value] ??= []).push({ slug, title: entry.title || slug });
  }
  return index;
}
const generatedByService = buildGeneratedIndex("service");
const generatedByCity = buildGeneratedIndex("city");

// --- Shared small helpers matching App.jsx's own logic --------------------
function breadcrumbJsonLd(items) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.label,
      item: `${SITE}${withSlash(item.to)}`,
    })),
  };
}
function breadcrumbsHtml(items) {
  const parts = items.map((item, i) =>
    i === items.length - 1
      ? `<span>${esc(item.label)}</span>`
      : `<a href="${esc(withSlash(item.to))}">${esc(item.label)}</a><span> &rsaquo; </span>`
  );
  return `<nav class="breadcrumb" aria-label="Breadcrumb">${parts.join("")}</nav>`;
}
function serviceCategory(svc) {
  if (COMMERCIAL_SERVICES.some(s => s.key === svc.key)) return { label: "Commercial Glass Services", to: "/#commercial-glass-services" };
  if (SHOWER_SERVICES.some(s => s.key === svc.key)) return { label: "Shower Doors", to: "/#residential-shower-services" };
  return { label: "Residential Glass Services", to: "/#residential-shower-services" };
}
function serviceAreaLabel(cityObj) {
  if (!cityObj) return "Serving Northern Virginia, DC & Maryland";
  if (cityObj.state === "DC") return `Serving ${cityObj.name}, DC`;
  if (cityObj.state === "MD") return `Serving ${cityObj.name}, Maryland`;
  return `Serving ${cityObj.name} & Northern Virginia`;
}
function pillsHtml(items, hrefFn, labelFn) {
  return `<div class="pill-list">${items.map(it =>
    `<a href="${esc(withSlash(hrefFn(it)))}" class="pill">${esc(labelFn(it))}</a>`
  ).join("")}</div>`;
}
function linkListHtml(items, hrefFn, labelFn) {
  return `<div class="link-list">${items.map(it =>
    `<a href="${esc(withSlash(hrefFn(it)))}" class="link-list-item">${esc(labelFn(it))}</a>`
  ).join("")}</div>`;
}
function plainListHtml(items) {
  return `<ul>${items.map(text => `<li>${esc(text)}</li>`).join("")}</ul>`;
}
function ctaSectionHtml(heading, body) {
  return `<div class="cta-section"><div class="container"><h2>${esc(heading)}</h2><p>${esc(body)}</p>
    <div class="cta-btns"><a href="${PHONE_HREF}" class="btn-primary">Call ${esc(PHONE)}</a><a href="/contact/" class="btn-secondary">Request Estimate</a></div>
  </div></div>`;
}

// --- Per-route-type body + schema builders --------------------------------
// Each returns { path, title, description, schemas, body }. These mirror
// the real React components' visible text and JSON-LD (ServicePage,
// CityPage, FoggyCityPage, BlogPostPage, GeneratedPage, etc. in App.jsx) --
// same headings, same copy, same schema shape -- just emitted as a plain
// HTML string instead of JSX, and without decorative photos (photos add no
// crawlable information and JS replaces this markup on load regardless).

// Mirrors App.jsx's genericServiceFaq exactly.
function genericServiceFaq(svc) {
  const name = svc.name.toLowerCase();
  return [
    { q: `Do you offer same-day ${name}?`, a: `Same-day service is available for most ${name} requests across Northern Virginia, Washington DC, and Maryland. Call ahead so we can confirm availability.` },
    { q: "Are you licensed and insured?", a: "Yes, we are fully licensed and insured for all commercial and residential work." },
    { q: "Do you offer 24/7 emergency service?", a: "Yes, for urgent glass damage we offer 24/7 emergency board-up to secure the opening until full repair can be completed." },
    { q: "Do you work in Maryland and Washington DC, or just Virginia?", a: "We serve all of Northern Virginia, Washington DC, and Maryland." },
    { q: "How do I get a quote?", a: `Call us at ${PHONE} or request a free estimate online. We provide a free, no-obligation on-site estimate before any work begins.` },
  ];
}

function renderService(svc) {
  const otherServices = pickRotated(ALL_SERVICES.filter(s => s.key !== svc.key), 5, svc.key);
  const featuredLocations = pickRotated(generatedByService[svc.key] || [], 6, svc.key);
  const category = serviceCategory(svc);
  const crumbs = [{ label: "Home", to: "/" }, { label: category.label, to: category.to }, { label: svc.name, to: `/service/${svc.key}` }];
  // Residential services link out to the residential (Foggy City) area pages,
  // not the commercial city hubs -- commercial and shower services keep the
  // commercial city list, since there's no dedicated shower area page.
  const isResidential = category.label === "Residential Glass Services";
  const areaLinks = isResidential ? FOGGY_CITIES : CITIES;
  const areaBasePath = isResidential ? "/foggy-city" : "/city";
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>${esc(svc.name)} in Northern Virginia${isResidential ? "" : ", DC &amp; Maryland"}</h1>
      <p>Professional ${esc(svc.name.toLowerCase())} serving ${isResidential ? "Northern Virginia — Alexandria, Arlington, Fairfax, McLean, and beyond" : "Northern Virginia, Washington DC, and Maryland — Alexandria, Arlington, Fairfax, McLean, Bethesda, and beyond"}. Licensed, insured, and fast.</p>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <h2>About Our ${esc(svc.name)} Service</h2>
      <p>${esc(svc.desc)} Our licensed technicians serve ${isResidential ? "homeowners in Alexandria, Arlington, Fairfax, McLean, and every surrounding community throughout Northern Virginia" : "homeowners and businesses in Alexandria, Arlington, Fairfax, McLean, Bethesda, and Washington DC — and every surrounding community throughout Northern Virginia, DC, and Maryland"}.</p>
      <p>When you call us for ${esc(svc.name.toLowerCase())}, you can expect a fast response, honest pricing, and high-quality workmanship backed by our satisfaction guarantee. We use only premium materials from trusted manufacturers.
      ${svc.key !== "emergency-boardup" ? ` If your glass is damaged outside business hours, our <a href="/service/emergency-boardup/">emergency commercial glass repair and board-up service</a> can secure the opening until replacement glass is ready.` : ""}
      Ready to move forward? <a href="/contact/">Request a free quote</a> and we'll get back to you fast.</p>
      <h2>Why Choose Us?</h2>
      <ul>
        <li>Same-day service available for most requests</li>
        <li>Licensed and fully insured technicians</li>
        <li>Free estimates — no surprise charges</li>
        <li>All commercial and residential brands serviced</li>
        <li>24/7 emergency service for urgent repairs</li>
        <li>Serving all of Northern Virginia${isResidential ? "" : ", Washington DC, and Maryland"}</li>
      </ul>
      ${svc.key === "storefront-glass" ? `
      <h2>Storefront Glass Repair in Washington, DC</h2>
      <p>Washington DC's retail corridors and ground-floor commercial spaces — from downtown office-building storefronts to neighborhood retail strips — depend on intact storefront glass to stay open and secure. We provide storefront glass repair in DC for broken, cracked, or failed storefront glass panels, working within the District's building and historic-preservation requirements where they apply. Same-day service is available for most requests, and our <a href="/city/washington-dc/">Washington DC service area page</a> covers the full range of commercial glass work we handle there.</p>` : ""}
      <h2>Service Areas</h2>
      <p>We provide ${esc(svc.name.toLowerCase())} throughout Northern Virginia${isResidential ? "" : ", Washington DC, and Maryland"}, including:</p>
      ${pillsHtml(areaLinks, c => `${areaBasePath}/${c.key}`, c => c.name)}
      ${featuredLocations.length > 0 ? `
      <h2>${esc(svc.name)} — Featured Locations</h2>
      <p>Read our local guides for ${esc(svc.name.toLowerCase())} in these communities:</p>
      ${linkListHtml(featuredLocations, p => `/pages/${p.slug}`, p => p.title)}` : ""}
      <h2>Frequently Asked Questions</h2>
      ${genericServiceFaq(svc).map(f => `<div style="margin-bottom:16px"><h3 style="font-size:15px;color:#0F4C81;margin-bottom:4px">${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`).join("")}
      <h2>Related Services</h2>
      ${linkListHtml(otherServices, s => `/service/${s.key}`, s => s.name)}
    </div></div></div></section>
    ${ctaSectionHtml(`Need ${svc.name}?`, `Call now for a fast, free estimate. We serve all of Northern Virginia${isResidential ? "" : ", Washington DC, and Maryland"}.`)}
  `;
  return {
    path: `/service/${svc.key}`,
    title: servicePageTitle(svc.name),
    description: `${svc.desc} Licensed, insured, and serving Northern Virginia, Washington DC, and Maryland. Free estimates — call ${PHONE}.`,
    schemas: [
      breadcrumbJsonLd(crumbs),
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: genericServiceFaq(svc).map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
      {
        "@context": "https://schema.org",
        "@type": "Service",
        serviceType: svc.name,
        name: svc.name,
        description: svc.desc,
        provider: { "@type": "LocalBusiness", name: COMPANY, telephone: PHONE, url: SITE },
        areaServed: isResidential ? FOGGY_CITIES.map(c => `${c.name}, VA`) : CITIES.map(c => `${c.name}, ${c.state}`),
        url: `${SITE}${withSlash(`/service/${svc.key}`)}`,
      },
    ],
    body,
  };
}

// Bespoke prerender for the commercial-glass-door-repair conversion rebuild
// -- kept in sync by hand with CommercialGlassDoorRepairPage in App.jsx
// (same sections/FAQ/schema), since this script doesn't render React.
function renderCommercialGlassDoorRepair(svc) {
  const otherServices = pickRotated(ALL_SERVICES.filter(s => s.key !== svc.key), 5, svc.key);
  const featuredLocations = pickRotated(generatedByService[svc.key] || [], 8, svc.key);
  const crumbs = [{ label: "Home", to: "/" }, { label: "Commercial Glass Services", to: "/#commercial-glass-services" }, { label: svc.name, to: `/service/${svc.key}` }];
  const cta = (heading) => ctaSectionHtml(heading, "Call now for a fast, free estimate — same-day service available.");
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>Commercial Glass Door Repair in Northern Virginia, DC &amp; Maryland</h1>
      <p>Cracked, shattered, or fogged commercial glass door? We repair and replace storefront, entry, and interior commercial glass doors across Northern Virginia, Washington DC, and Maryland, with same-day service available and a free on-site estimate before any work begins.</p>
      <p>Need more than just the glass? Our <a href="/service/commercial-door/">commercial door repair</a> page covers hardware, closers, hinges, and full door replacement for every door material.</p>
      <div class="cta-btns"><a href="${PHONE_HREF}" class="btn-primary">Call ${esc(PHONE)}</a><a href="/contact/" class="btn-secondary">Get Free Estimate</a></div>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <h2>Types of Commercial Glass Doors We Repair</h2>
      <p>Commercial properties use several different glass door systems, and each one has its own failure points and repair approach. We work on:</p>
      <ul>
        <li><strong>Aluminum-frame storefront doors</strong> — the most common commercial entry system, with glass set into an aluminum frame and perimeter hardware.</li>
        <li><strong>Frameless / Herculite all-glass doors</strong> — heavy tempered-glass doors with minimal metal framing, common in upscale retail and office lobbies.</li>
        <li><strong>Tempered glass entry doors</strong> — standard safety glass required by code for most commercial entrances.</li>
        <li><strong>Sliding and automatic commercial glass doors</strong> — including track-mounted and automatic-operator systems in higher-traffic entrances.</li>
      </ul>
      <p>Which approach makes sense — repair or full replacement — comes down to the glass type, the age and condition of the frame, and whether the door still meets current code requirements for safety glazing. We walk through those factors with you on-site rather than defaulting to the most expensive option.</p>
      <h2>Common Commercial Glass Door Repairs</h2>
      <p>Most service calls fall into one of a few categories:</p>
      ${plainListHtml(["Shattered or cracked glass panel replacement", "Door closer repair and replacement", "Pivots and continuous (piano) hinges", "Locks, panic bars, and other entry hardware", "Misaligned or dragging doors that won't close or latch properly", "Worn or damaged weatherstripping and seals"])}
      <p>A damaged commercial entry isn't just a cosmetic issue — it's a security gap and a liability risk for employees, customers, and anyone passing by. A door that won't latch, a cracked panel that's a few degrees from failing, or a closer that's stopped working all need attention quickly, which is why we prioritize commercial calls over routine scheduling whenever a door can't be properly secured.</p>
      ${cta("Need commercial glass door repair?")}
      <h2>Emergency Board-Up &amp; Same-Day Glass Replacement</h2>
      <p>A shattered commercial glass door is a security and liability risk the moment it happens. Our <a href="/service/emergency-boardup/">emergency board-up service</a> secures the opening right away, and in most cases we can complete same-day glass replacement once the correct glass is on hand, so your business isn't left exposed overnight.</p>
      <h2>How It Works</h2>
      <ol>
        <li><strong>Call</strong> — reach us at ${esc(PHONE)} and describe the door and the damage.</li>
        <li><strong>On-site estimate</strong> — a technician inspects the door in person and gives you a free, no-obligation estimate before any work starts.</li>
        <li><strong>Repair</strong> — we complete the repair or replacement, test the door, and confirm it's secure and operating correctly before we leave.</li>
      </ol>
      <p>Most commercial glass door repairs are completed in a single visit. If a specific glass size or hardware part needs to be special-ordered, we'll secure the opening in the meantime so the property isn't left exposed while we wait on the part.</p>
      <h2>Why Choose Us?</h2>
      ${plainListHtml(["15+ years of commercial glass and door experience across Northern Virginia, DC, and Maryland", "Licensed and fully insured, so property managers and ownership groups can bring us in with confidence", "Mobile service — our technicians come to your property with the glass and hardware needed for most common jobs", "All commercial door brands and hardware serviced, including aluminum storefront systems and major closer manufacturers", "Same-day service available for most requests, with priority given to doors that can't be secured", "Free, no-obligation on-site estimates — you'll know the cost before any work begins"])}
      <h2>Industries We Serve</h2>
      <p>We repair commercial glass doors for a wide range of property types throughout Northern Virginia, Washington DC, and Maryland — anywhere a glass entrance needs to stay secure and presentable for customers, patients, students, or tenants.</p>
      ${plainListHtml(["Retail — storefront entries where a damaged door directly affects foot traffic and sales", "Restaurants — front-of-house entries that need to look clean and welcoming every service", "Office buildings — lobby and suite-entry doors for single-tenant and multi-tenant properties", "Property managers — ongoing glass and door maintenance across a portfolio of commercial properties", "Medical and dental offices — entries that need to stay secure, accessible, and presentable for patients", "Schools — entry security and glazing that meets facility safety requirements"])}
      ${cta("Ready to schedule a repair?")}
      <h2>Service Areas</h2>
      <p>We provide commercial glass door repair throughout Northern Virginia, Washington DC, and Maryland, including:</p>
      ${pillsHtml(CITIES, c => `/city/${c.key}`, c => c.name)}
      ${featuredLocations.length > 0 ? `
      <h2>Commercial Glass Door Repair — Featured Locations</h2>
      <p>Local guides for commercial glass door repair in these communities:</p>
      ${linkListHtml(featuredLocations, p => `/pages/${p.slug}`, p => p.title)}` : ""}
      <h2>Frequently Asked Questions</h2>
      ${FAQ_COMMERCIAL_GLASS_DOOR_REPAIR.map(f => `<div style="margin-bottom:16px"><h3 style="font-size:15px;color:#0F4C81;margin-bottom:4px">${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`).join("")}
      <h2>Related Services</h2>
      ${linkListHtml(otherServices, s => `/service/${s.key}`, s => s.name)}
    </div></div></div></section>
    ${cta("Need Commercial Glass Door Repair?")}
  `;
  return {
    path: `/service/${svc.key}`,
    title: "Commercial Glass Door Repair | Same-Day Service NoVA, DC & MD | (202) 929-2890",
    description: "Commercial glass door repair across Northern Virginia, Washington DC, and Maryland — storefront, entry, and interior glass doors. Licensed, insured, same-day service. Free estimates.",
    schemas: [
      breadcrumbJsonLd(crumbs),
      {
        "@context": "https://schema.org",
        "@type": "Service",
        serviceType: svc.name,
        name: svc.name,
        description: svc.desc,
        provider: { "@type": "LocalBusiness", name: COMPANY, telephone: PHONE, url: SITE },
        areaServed: CITIES.map(c => `${c.name}, ${c.state}`),
        url: `${SITE}${withSlash(`/service/${svc.key}`)}`,
      },
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: FAQ_COMMERCIAL_GLASS_DOOR_REPAIR.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

// Bespoke prerender for /service/commercial-door/ -- kept in sync by hand
// with CommercialDoorPage in App.jsx (same sections/FAQ/schema).
function renderCommercialDoor(svc) {
  const otherServices = pickRotated(ALL_SERVICES.filter(s => s.key !== svc.key && s.key !== "commercial-glass-door-repair"), 5, svc.key);
  const featuredLocations = pickRotated(generatedByService[svc.key] || [], 8, svc.key);
  const crumbs = [{ label: "Home", to: "/" }, { label: "Commercial Glass Services", to: "/#commercial-glass-services" }, { label: svc.name, to: `/service/${svc.key}` }];
  const cta = (heading) => ctaSectionHtml(heading, "Call now for a fast, free estimate — same-day service available.");
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>Commercial Door Repair &amp; Commercial Glass Door Repair in Northern Virginia, DC &amp; Maryland</h1>
      <p>All-brands commercial door repair — hardware, closers, hinges, pivots, and full door replacement for any door material, including glass, aluminum, steel, and wood — across Northern Virginia, Washington DC, and Maryland.</p>
      <div class="cta-btns"><a href="${PHONE_HREF}" class="btn-primary">Call ${esc(PHONE)}</a><a href="/contact/" class="btn-secondary">Get Free Estimate</a></div>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <h2>Commercial Door Repair</h2>
      <p>Commercial doors take a beating — hundreds of open-close cycles a day, weather exposure, and hardware that wears out long before most building owners expect. We repair and replace commercial doors of every material: glass, aluminum, steel, and wood, for retail, office, and institutional properties throughout Northern Virginia, Washington DC, and Maryland.</p>
      <p>Most commercial door calls involve one or more of the following:</p>
      ${plainListHtml(["Door closers — repair or replacement of all major brands, including LCN, Norton, and Dorma", "Hinges and pivots — including heavy-duty continuous (piano) hinges for high-traffic doors", "Locks and panic bars — entry hardware repair and replacement", "Misaligned or dragging doors — frame and hardware adjustment so the door closes and latches correctly", "Full door replacement — when repair isn't the right call, we replace the entire door and frame"])}
      <h2>Commercial Glass Door Repair</h2>
      <p>A large share of the commercial doors we service are glass — storefront entries, interior partitions, and lobby doors. For glass-specific work, we handle:</p>
      ${plainListHtml(["Storefront glass doors — aluminum-framed entry systems, the most common commercial glass door type", "Herculite / tempered glass doors — frameless all-glass doors used in upscale retail and office lobbies", "Pivots and closers on glass doors specifically, which require different hardware than standard aluminum or steel doors", "Patch fittings — the metal hardware bolted directly into frameless glass doors to hold closers, locks, and handles", "Glass replacement — cracked, shattered, or fogged glass panel replacement in any commercial glass door"])}
      <p>For a deeper look at glass-specific repairs, see our dedicated <a href="/service/commercial-glass-door-repair/">commercial glass door repair</a> page — covering glass types, emergency board-up, and glass-door-specific FAQs in more detail.</p>
      ${cta("Need commercial door repair?")}
      <h2>All Brands, All Materials</h2>
      <p>We service all major commercial door hardware brands and every common door material. Whether your building has aluminum storefront doors, heavy steel doors on a loading entrance, solid wood doors in an office interior, or frameless glass doors in a retail lobby, our technicians carry the parts and expertise to diagnose and fix the problem on the first visit in most cases.</p>
      <h2>Emergency Board-Up</h2>
      <p>A door that's been forced, shattered, or otherwise compromised is a security problem the moment it happens. Our <a href="/service/emergency-boardup/">emergency board-up service</a> secures the opening right away, available 24/7 across Northern Virginia, Washington DC, and Maryland, with same-day glass or door replacement in most cases once the correct materials are on hand.</p>
      <h2>Why Choose Us?</h2>
      ${plainListHtml(["Same-day service available for most requests", "Licensed and fully insured technicians", "Free, no-obligation on-site estimates", "All commercial door brands, hardware, and materials serviced", "24/7 emergency board-up for urgent repairs", "Serving all of Northern Virginia, Washington DC, and Maryland"])}
      ${cta("Ready to schedule a repair?")}
      <h2>Service Areas</h2>
      <p>We provide commercial door repair throughout Northern Virginia, Washington DC, and Maryland, including:</p>
      ${pillsHtml(CITIES, c => `/city/${c.key}`, c => c.name)}
      ${featuredLocations.length > 0 ? `
      <h2>Commercial Door Repair — Featured Locations</h2>
      <p>Local guides for commercial door repair in these communities:</p>
      ${linkListHtml(featuredLocations, p => `/pages/${p.slug}`, p => p.title)}` : ""}
      <h2>Frequently Asked Questions</h2>
      ${FAQ_COMMERCIAL_DOOR.map(f => `<div style="margin-bottom:16px"><h3 style="font-size:15px;color:#0F4C81;margin-bottom:4px">${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`).join("")}
      <h2>Related Services</h2>
      ${linkListHtml([{ key: "commercial-glass-door-repair", name: "Commercial Glass Door Repair" }, ...otherServices], s => `/service/${s.key}`, s => s.name)}
    </div></div></div></section>
    ${cta("Need Commercial Door Repair?")}
  `;
  return {
    path: `/service/${svc.key}`,
    title: "Commercial Door & Glass Door Repair | Northern VA, DC & MD",
    description: "Commercial door repair across Northern Virginia, Washington DC, and Maryland — hardware, closers, hinges, and glass doors, all brands and materials. Same-day service, free estimates.",
    schemas: [
      breadcrumbJsonLd(crumbs),
      {
        "@context": "https://schema.org",
        "@type": "Service",
        serviceType: svc.name,
        name: svc.name,
        description: svc.desc,
        provider: { "@type": "LocalBusiness", name: COMPANY, telephone: PHONE, url: SITE },
        areaServed: CITIES.map(c => `${c.name}, ${c.state}`),
        url: `${SITE}${withSlash(`/service/${svc.key}`)}`,
      },
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: FAQ_COMMERCIAL_DOOR.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

// Mirrors App.jsx's CITY_LOCAL_DETAIL exactly.
const CITY_LOCAL_DETAIL = {
  "alexandria": "Properties along King Street and the Old Town waterfront include historic storefronts subject to Alexandria's Board of Architectural Review guidelines, while newer retail development along Route 1 and in the Carlyle and Eisenhower Avenue areas uses standard modern storefront construction. We match glass and hardware to century-old frames in Old Town, and handle straightforward panel replacement in the city's newer commercial buildings.",
  "arlington": "Rosslyn and Crystal City's high-rise office towers mean elevator-lobby glass partitions and large storefront systems at street level, while Ballston and Clarendon's retail corridors are mostly ground-floor shops in mixed-use residential buildings with steady foot traffic that puts real wear on storefront doors and glass.",
  "fairfax": "The City of Fairfax's government office cluster near the county courthouse, medical offices along Fairfax Boulevard, and the retail centers near Old Town Fairfax all rely on us for commercial glass work, from secure entry doors at government buildings to storefront glass at retail strips.",
  "leesburg": "Leesburg's historic downtown storefronts near the county courthouse fall under Old and Historic District design guidelines, while retail development along the Route 7 and Route 15 corridors outside downtown uses standard modern storefront construction. We handle historic-appropriate glass and hardware downtown, and straightforward replacement elsewhere.",
  "fairfaxcounty": "Office parks and shopping centers along the Route 50 and Route 29 corridors, plus government buildings throughout the county, make up the bulk of our Fairfax County commercial glass work — we cover the full county, not just the incorporated City of Fairfax.",
  "washington-dc": "From K Street corridor office towers to retail storefronts in neighborhoods like Dupont Circle, Georgetown, and Capitol Hill, DC commercial glass work spans modern curtain-wall systems downtown and historic-district-compliant storefront glass in older rowhouse-commercial corridors — we navigate both sets of District requirements.",
};

// Mirrors App.jsx's TOP_CITY_FAQ_KEYS / genericCityFaq exactly.
const TOP_CITY_FAQ_KEYS = new Set(["arlington", "alexandria", "leesburg", "fairfax", "washington-dc"]);
function genericCityFaq(city) {
  return [
    { q: `Do you offer same-day commercial glass repair in ${city.name}, ${city.state}?`, a: `Yes, same-day service is available for most requests in ${city.name}. Call ahead so we can confirm availability.` },
    { q: "Are you licensed and insured?", a: "Yes, we are fully licensed and insured for all commercial and residential work." },
    { q: "Do you offer 24/7 emergency board-up?", a: `Yes, 24/7 emergency board-up is available in ${city.name} to secure a broken storefront or door until full repair can be completed.` },
    { q: "What types of commercial glass do you work with?", a: "Tempered, laminated, and insulated glass, across all major commercial door and storefront systems." },
    { q: "How do I get a quote?", a: `Call us at ${PHONE} or request a free estimate online. We provide a free, no-obligation on-site estimate before any work begins.` },
  ];
}

function renderCity(city) {
  const featuredServices = pickRotated(generatedByCity[city.key] || [], 6, city.key);
  const sameState = CITIES.filter(c => c.key !== city.key && c.state === city.state);
  const nearbyCities = pickRotated(sameState.length >= 4 ? sameState : CITIES.filter(c => c.key !== city.key), 8, city.key);
  const nearest = nearestCities(city, CITIES, 3);
  const crumbs = [{ label: "Home", to: "/" }, { label: "Service Areas", to: "/#service-areas" }, { label: `${city.name}, ${city.state}`, to: `/city/${city.key}` }];
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>Commercial Glass Services in ${esc(city.name)}, ${esc(city.state)}</h1>
      <p>Businesses in ${esc(city.name)} depend on clean, secure storefront glass to attract customers and protect their assets. We provide fast, professional glass repair and installation throughout ${esc(city.name)} and ${esc(city.county)}.</p>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <h2>Commercial Glass Services in ${esc(city.name)}</h2>
      <p>Businesses in ${esc(city.name)} depend on clean, secure storefront glass to attract customers and protect their assets. Our commercial glass services in ${esc(city.name)} include everything from <a href="/service/emergency-boardup/">emergency board-up</a> to full storefront installation.</p>
      ${city.key === "washington-dc" ? `<p>Need <a href="/service/storefront-glass/">storefront glass repair in DC</a> specifically? We work within the District's building and historic-preservation requirements for downtown and neighborhood retail storefronts alike.</p>` : ""}
      ${city.blurb ? `<p>${esc(city.blurb)}</p>` : ""}
      ${CITY_LOCAL_DETAIL[city.key] ? `<p>${esc(CITY_LOCAL_DETAIL[city.key])}</p>` : ""}
      ${nearest.length > 0 ? `<p>Also serving nearby: ${nearest.map(c => `<a href="/city/${c.key}/">${esc(c.name)}, ${esc(c.state)}</a>`).join(", ")}.</p>` : ""}
      ${linkListHtml(COMMERCIAL_SERVICES, s => `/service/${s.key}`, s => s.name)}
      <h2>Also Serving ${esc(city.name)} Homeowners</h2>
      <p>We also do residential glass work in ${esc(city.name)} — see our <a href="/foggy-window/">foggy window repair</a> services or <a href="/service/frameless-shower/">frameless shower doors</a>.</p>
      <h2>Why ${esc(city.name)} Businesses Choose Us</h2>
      <ul>
        <li>Fastest response time in ${esc(city.county)}</li>
        <li>Same-day commercial glass repair available</li>
        <li>24/7 emergency board-up for ${esc(city.name)} businesses</li>
        <li>Licensed, insured, and locally operated</li>
        <li>Free estimates with no obligation</li>
        <li>Hundreds of completed jobs in ${esc(city.name)} and surrounding area</li>
      </ul>
      <p>Ready to get started? <a href="/contact/">Request a free quote</a> for your ${esc(city.name)} property, or call us for 24/7 <a href="/service/emergency-boardup/">emergency glass repair</a>.</p>
      <p>If a storefront or entry door is the issue, our <a href="/service/commercial-door/">commercial glass door repair</a> team serves ${esc(city.name)} businesses with same-day service and free on-site estimates.</p>
      ${featuredServices.length > 0 ? `
      <h2>Featured Services in ${esc(city.name)}</h2>
      <p>Local guides for glass repair services in ${esc(city.name)}:</p>
      ${linkListHtml(featuredServices, p => `/pages/${p.slug}`, p => p.title)}` : ""}
      <h2>Other Service Areas Near ${esc(city.name)}</h2>
      ${pillsHtml(nearbyCities, c => `/city/${c.key}`, c => c.name)}
      ${TOP_CITY_FAQ_KEYS.has(city.key) ? `
      <h2>Frequently Asked Questions</h2>
      ${genericCityFaq(city).map(f => `<div style="margin-bottom:16px"><h3 style="font-size:15px;color:#0F4C81;margin-bottom:4px">${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`).join("")}` : ""}
    </div></div></div></section>
    ${ctaSectionHtml(`Glass Repair in ${city.name}?`, `Call now for a free estimate. We're your local glass repair experts in ${city.name}, ${city.county}.`)}
  `;
  return {
    path: `/city/${city.key}`,
    title: city.seoTitle || cityPageTitle(city.name, city.state),
    description: city.seoDescription || `Commercial glass door & window repair in ${city.name}, ${city.state} — storefront glass, commercial doors, emergency board-up, and more. Licensed, insured, same-day service. Call ${PHONE}.`,
    schemas: [
      breadcrumbJsonLd(crumbs),
      {
        "@context": "https://schema.org",
        "@type": "Service",
        serviceType: "Commercial Glass Repair",
        name: `Commercial Glass Repair in ${city.name}, ${city.state}`,
        areaServed: { "@type": "City", name: `${city.name}, ${city.state}` },
        provider: { "@type": "LocalBusiness", name: COMPANY, telephone: PHONE, url: SITE },
        url: `${SITE}${withSlash(`/city/${city.key}`)}`,
      },
      TOP_CITY_FAQ_KEYS.has(city.key) && {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: genericCityFaq(city).map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

function renderFoggyCity(city) {
  const services = ["Foggy window repair", "Broken window seal replacement", "Condensation between panes fix", "Double pane glass replacement", "Triple pane IGU replacement", "Low-E glass upgrade", "Residential window glass repair", "Insulated glass unit replacement"];
  const crumbs = [{ label: "Home", to: "/" }, { label: "Foggy Window Repair", to: "/foggy-window" }, { label: city.name, to: `/foggy-city/${city.key}` }];
  const otherAreas = pickRotated(FOGGY_CITIES.filter(c => c.key !== city.key), 8, city.key);
  const faq = city.faq || [];
  const faqHtml = faq.length > 0
    ? `<h2>${esc(city.name)} Foggy Window FAQ</h2>` + faq.map(f => `<div style="margin-bottom:16px"><h3 style="font-size:15px;color:#0F4C81;margin-bottom:4px">${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`).join("")
    : "";
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>Foggy Window Repair &amp; Glass Replacement in ${esc(city.name)}, VA</h1>
      <p>Professional foggy window repair and insulated glass unit replacement for homeowners near ${esc(city.landmarks)}. We fix cloudy, hazy, and moisture-damaged windows without replacing the whole window.</p>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <h2>Foggy Window Repair in ${esc(city.name)}</h2>
      <p>If you're seeing foggy, cloudy, or hazy glass in your ${esc(city.name)} home, the problem is almost always a failed window seal — not dirty glass. Homeowners near ${esc(city.landmarks)} call us when they notice condensation or moisture trapped between their window panes.</p>
      <p>The good news: in most cases, you don't need to replace the entire window. We replace only the insulated glass unit (IGU) inside your existing frame — saving ${esc(city.name)} homeowners 60–80% compared to full window replacement.</p>
      <h2>Foggy Window Services in ${esc(city.name)}</h2>
      ${plainListHtml(services)}
      <h2>Why ${esc(city.name)} Homes See This So Often</h2>
      <p>${esc(city.housingNote)}</p>
      <p>The Northern Virginia climate — with its hot humid summers and cold winters — puts significant stress on window seals everywhere in the region. Once the hermetic seal of your insulated glass unit fails, outside humid air enters between the panes and creates that characteristic foggy, cloudy appearance. This is 100% a broken window seal issue, not dirty glass — the condensation can't be cleaned away because it's inside the sealed unit.</p>
      ${city.key === "alexandria" ? `
      <h2>Glass-Only Replacement vs. Full Window Replacement in Alexandria</h2>
      <p>When an Alexandria homeowner searches for window replacement, the window itself is usually fine — it's the sealed glass unit inside the frame that's failed. <strong>Glass-only replacement</strong> means we remove just the foggy insulated glass unit and install a new one in your existing frame, which is faster and less expensive than replacing the whole window, and doesn't disturb existing trim, siding, or (in Old Town's historic district) the exterior appearance your property may be required to preserve.</p>
      <p><strong>Full window replacement</strong> makes more sense when the frame itself is damaged, rotted, or no longer operates properly — not just when the glass is foggy. If your frame is sound, there's usually no reason to replace the entire window just to fix cloudy glass. We inspect the frame on-site and give you a straight recommendation either way, rather than defaulting to the more expensive option.</p>` : ""}
      ${faqHtml}
      <h2>Why ${esc(city.name)} Homeowners Choose Us</h2>
      <ul>
        <li>We replace only the IGU — not the whole window — saving you money</li>
        <li>Same-day service available for ${esc(city.name)} and ${esc(city.county)}</li>
        <li>All window brands — Andersen, Pella, Marvin, Milgard, and more</li>
        <li>Free estimates with honest, upfront pricing</li>
        <li>Licensed and insured technicians</li>
        <li>Low-E and energy-efficient glass upgrade options</li>
      </ul>
      <p>Ready to get started? <a href="/contact/">Request a free quote</a> for your ${esc(city.name)} home.</p>
      <h2>Other Areas Near ${esc(city.name)}</h2>
      ${pillsHtml(otherAreas, c => `/foggy-city/${c.key}`, c => c.name)}
    </div></div></div></section>
    ${ctaSectionHtml(`Foggy Windows in ${city.name}?`, `Call now — free estimates for ${city.name} homeowners. We'll tell you if you need new glass or a full window.`)}
  `;
  return {
    path: `/foggy-city/${city.key}`,
    title: city.seoTitle || `Foggy Window & Glass Repair in ${city.name}, VA`,
    description: city.seoDescription || `Foggy or cloudy windows in ${city.name}, VA? We replace the failed insulated glass unit — no full window replacement needed. Serving ${city.landmarks}. Free estimates.`,
    schemas: [
      breadcrumbJsonLd(crumbs),
      faq.length > 0 && {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: faq.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

function renderBlogPost(post) {
  const crumbs = [{ label: "Home", to: "/" }, { label: "Blog", to: "/blog" }, { label: post.title, to: `/blog/${post.key}` }];
  const relatedServices = (post.related || []).map(key => ALL_SERVICES.find(s => s.key === key)).filter(Boolean);
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>${esc(post.title)}</h1>
      <p>${esc(post.date)} &middot; ${esc(post.cat)}</p>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      ${(post.sections || []).map(s => `<h2>${esc(s.heading)}</h2><p>${esc(s.body)}</p>`).join("\n")}
      <p>Have a question about your specific situation? <a href="/contact/">Request a free quote</a> and we'll walk you through it.</p>
      ${relatedServices.length > 0 ? `<h2>Related Services</h2>${linkListHtml(relatedServices, s => `/service/${s.key}`, s => s.name)}` : ""}
    </div></div></div></section>
    ${ctaSectionHtml("Have a Glass Repair Question?", "Call now for a fast, free estimate. We serve Northern Virginia, Washington DC, and Maryland.")}
  `;
  return {
    path: `/blog/${post.key}`,
    title: `${post.title} | ${COMPANY} Blog`,
    description: post.excerpt,
    schemas: [
      breadcrumbJsonLd(crumbs),
      {
        "@context": "https://schema.org",
        "@type": "BlogPosting",
        headline: post.title,
        description: post.excerpt,
        datePublished: post.date,
        author: { "@type": "Organization", name: COMPANY },
        publisher: { "@type": "Organization", name: COMPANY },
        url: `${SITE}${withSlash(`/blog/${post.key}`)}`,
      },
    ],
    body,
  };
}

function renderBlogIndex() {
  const body = `
    <div class="page-hero"><div class="container">
      <h1>Glass Repair Tips &amp; Resources</h1>
      <p>Helpful guides for Northern Virginia business owners and homeowners about commercial glass, storefront repair, and residential windows.</p>
    </div></div>
    <section class="section"><div class="container">
      ${linkListHtml(BLOG_POSTS, p => `/blog/${p.key}`, p => p.title)}
    </div></section>
  `;
  return {
    path: "/blog",
    title: `Glass Repair Tips & Resources | ${COMPANY} Blog`,
    description: "Helpful guides on commercial glass repair, emergency board-up, storefront glass, and shower doors for Northern Virginia, DC & Maryland business owners and homeowners.",
    schemas: [breadcrumbJsonLd([{ label: "Home", to: "/" }, { label: "Blog", to: "/blog" }])],
    body,
  };
}

function renderGallery() {
  const body = `
    <div class="page-hero"><div class="container">
      <h1>Project Gallery</h1>
      <p>Real work from real Northern Virginia projects — commercial glass, storefronts, emergency board-up, residential windows, and more.</p>
    </div></div>
    <section class="section"><div class="container">
      <p>Browse photos of completed storefront glass, emergency board-up, commercial door, residential window, and shower door projects throughout Northern Virginia, Washington DC, and Maryland.</p>
    </div></section>
    ${ctaSectionHtml("Ready to Start Your Project?", "Call now for a free estimate. We serve all of Northern Virginia.")}
  `;
  return {
    path: "/gallery",
    title: `Project Gallery | ${COMPANY} | ${PHONE}`,
    description: "Real commercial glass, storefront, emergency board-up, and residential window repair projects completed throughout Northern Virginia, Washington DC, and Maryland.",
    schemas: [breadcrumbJsonLd([{ label: "Home", to: "/" }, { label: "Gallery", to: "/gallery" }])],
    body,
  };
}

function renderAbout() {
  const crumbs = [{ label: "Home", to: "/" }, { label: "About Us", to: "/about" }];
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>About ${esc(COMPANY)}</h1>
      <p>Plain facts about who we are, what we do, and where we work.</p>
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <h2>Who We Are</h2>
      <p>${esc(COMPANY)} is a licensed and insured commercial and residential glass and door repair company serving Northern Virginia, Washington DC, and Maryland.</p>
      <h2>What We Do</h2>
      <p>We repair and replace commercial glass doors, storefront glass, commercial door hardware (closers, hinges, pivots, locks, panic bars), emergency board-up, and commercial window glass. On the residential side, we repair foggy and failed-seal double- and triple-pane windows, and install frameless shower doors and shower enclosures.</p>
      <h2>What We Don't Do</h2>
      <p>We don't sell or install new-construction window systems for ground-up builds, and we don't offer general contracting services outside of glass, door, and glazing work.</p>
      <h2>Where We Work</h2>
      <p>We serve commercial and residential properties throughout Northern Virginia, Washington DC, and Maryland, including Alexandria, Arlington, Fairfax, McLean, Tysons, Bethesda, and the surrounding communities listed on our <a href="/#service-areas">service areas</a> page.</p>
      <h2>Licensed &amp; Insured</h2>
      <p>We are licensed and insured for commercial and residential glass and door repair work.</p>
      <h2>Contact</h2>
      <p>Call <a href="${PHONE_HREF}">${esc(PHONE)}</a> or <a href="/contact/">request a free estimate online</a>.</p>
    </div></div></div></section>
    ${ctaSectionHtml("Have a Question?", "Call now or request a free estimate.")}
  `;
  return {
    path: "/about",
    title: `About Us | ${COMPANY}`,
    description: `${COMPANY} provides commercial and residential glass and door repair throughout Northern Virginia, Washington DC, and Maryland. Licensed and insured. Call ${PHONE}.`,
    schemas: [breadcrumbJsonLd(crumbs)],
    body,
  };
}

function renderContact() {
  // Real, working <form> (plain HTML POST to Formspree -- no JS required)
  // so the pre-hydration/no-JS snapshot has an actual lead-capture form, not
  // just phone/email text. React's ContactForm (same Formspree endpoint,
  // same fields) mounts over this and takes over on load for everyone with
  // JS -- this is purely the pre-JS fallback, not a second form in parallel.
  const serviceOptions = ALL_SERVICES.map(s => `<option value="${esc(s.name)}">${esc(s.name)}</option>`).join("");
  const cityOptions = CITIES.map(c => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join("");
  const body = `
    <div class="page-hero"><div class="container">
      <h1>Contact Us</h1>
      <p>Request a free estimate or ask a question. We respond fast — usually within the hour during business hours.</p>
    </div></div>
    <section class="section"><div class="container">
      <p>Phone (call or text): <a href="${PHONE_HREF}">${esc(PHONE)}</a></p>
      <p>Email: commercialglassdmv@gmail.com</p>
      <p>Hours: Mon–Sat 7am–7pm. Emergency service available 24/7.</p>
      <p>Service area: All of Northern Virginia, Washington DC, and Maryland.</p>
      <form action="https://formspree.io/f/mojzknjv" method="POST" class="static-contact-form">
        <div class="form-group"><label>Your Name *</label><input type="text" name="name" required placeholder="John Smith" /></div>
        <div class="form-group"><label>Phone Number *</label><input type="tel" name="phone" required placeholder="(202) 555-0000" /></div>
        <div class="form-group"><label>Email Address</label><input type="email" name="email" placeholder="you@example.com" /></div>
        <div class="form-group"><label>Service Needed</label><select name="service"><option value="">Select a service...</option>${serviceOptions}</select></div>
        <div class="form-group"><label>City / Location</label><select name="city"><option value="">Select your city...</option>${cityOptions}</select></div>
        <div class="form-group"><label>Describe the Issue *</label><textarea name="message" required placeholder="Please describe what needs to be repaired or replaced..."></textarea></div>
        <input type="hidden" name="_next" value="${SITE}/contact/" />
        <button class="form-submit" type="submit">📨 Send My Request</button>
      </form>
    </div></section>
  `;
  return {
    path: "/contact",
    title: `Contact Us | Free Estimate | ${COMPANY} | ${PHONE}`,
    description: "Request a free commercial or residential glass repair estimate in Northern Virginia, Washington DC, or Maryland. We typically respond within an hour during business hours.",
    schemas: [breadcrumbJsonLd([{ label: "Home", to: "/" }, { label: "Contact Us", to: "/contact" }])],
    body,
  };
}

function renderFoggyWindow() {
  const crumbs = [{ label: "Home", to: "/" }, { label: "Foggy Window Repair", to: "/foggy-window" }];
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>Foggy Window Repair &amp; Broken Seal Replacement</h1>
      <p>Cloudy, foggy, or hazy windows are caused by a failed window seal — not dirty glass. We replace only the insulated glass unit (IGU), restoring crystal-clear views and energy efficiency without replacing your entire window.</p>
    </div></div>
    <section class="section"><div class="container">
      <h2>What Causes Foggy Windows?</h2>
      <p>Foggy, cloudy, or hazy windows are caused by failed window seals — not dirty glass. Modern double and triple pane windows contain an insulated glass unit (IGU) filled with argon gas between two or three panes of glass.</p>
      <p>Over time, the seal around the IGU breaks down due to age, temperature cycling, and UV exposure. Once the seal fails, outside air and moisture infiltrates between the panes. This trapped moisture creates condensation — that foggy, wet appearance you see inside the glass.</p>
      <p>The glass itself is typically undamaged. The frame is fine. Only the insulated glass unit needs to be replaced — and that's exactly what we do throughout Northern Virginia.</p>
      <h2>Foggy Window FAQ</h2>
      ${FOGGY_FAQS.map(f => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("\n")}
      <h2>Foggy Window Repair — Service Areas</h2>
      <p>We serve homeowners throughout Northern Virginia. Select your city for local foggy window repair information.</p>
      ${pillsHtml(FOGGY_CITIES, c => `/foggy-city/${c.key}`, c => c.name)}
    </div></section>
    ${ctaSectionHtml("Foggy Windows in Northern Virginia?", "Most foggy windows do NOT need full replacement. Call now for a free estimate.")}
  `;
  return {
    path: "/foggy-window",
    title: `Foggy Window Repair & Broken Seal Replacement | Northern Virginia | ${PHONE}`,
    description: "Foggy, cloudy, or hazy windows? We replace only the failed insulated glass unit (IGU) — no full window replacement needed. Save 60–80%. Free estimates throughout Northern Virginia.",
    schemas: [
      breadcrumbJsonLd(crumbs),
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: FOGGY_FAQS.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

function renderGeneratedPage(slug, entry) {
  const { title, intro, meta_description, sections = [], faq = [], cta, keyword, service, city } = entry;
  const svc = ALL_SERVICES.find(s => s.key === service);
  const isResidentialSvc = RESIDENTIAL_SERVICES.some(s => s.key === service);
  const foggyCityObj = isResidentialSvc ? FOGGY_CITIES.find(c => c.key === city) : null;
  const cityObj = foggyCityObj || CITIES.find(c => c.key === city);
  const cityPath = withSlash(foggyCityObj ? `/foggy-city/${foggyCityObj.key}` : cityObj ? `/city/${cityObj.key}` : null);
  const emergencyService = COMMERCIAL_SERVICES.find(s => s.key === "emergency-boardup");
  const otherLocations = pickRotated((svc ? generatedByService[svc.key] : []).filter(p => p.slug !== slug), 5, slug);
  const crumbs = [
    { label: "Home", to: "/" },
    ...(svc ? [{ label: svc.name, to: `/service/${svc.key}` }] : []),
    ...(cityObj && cityPath ? [{ label: cityObj.name, to: cityPath }] : []),
    { label: title, to: `/pages/${slug}` },
  ];
  const areaLabel = serviceAreaLabel(cityObj);
  const body = `
    <div class="page-hero"><div class="container">
      ${breadcrumbsHtml(crumbs)}
      <h1>${esc(title)}</h1>
      ${entry.updated_at ? `<p class="page-updated-note">Updated: ${esc(entry.updated_at)}</p>` : ""}
      ${intro ? `<p>${esc(intro)}</p>` : ""}
      ${entry.freshness_note ? `<p class="page-freshness-note">${esc(entry.freshness_note)}</p>` : ""}
    </div></div>
    <section class="section"><div class="container"><div class="service-content"><div class="service-body">
      <p>${esc(areaLabel)} — Fast Response, Licensed &amp; Insured, Free Estimates.</p>
      ${sections.map(s => `<h2>${esc(s.heading)}</h2><p>${esc(s.body)}</p>`).join("\n")}
      <h2>Why Choose Us</h2>
      <ul>${WHY_CHOOSE_FACTS.map(f => `<li><strong>${esc(f.title)}:</strong> ${esc(f.desc)}</li>`).join("")}</ul>
      ${faq.length > 0 ? `<h2>Frequently Asked Questions</h2>${faq.map(f => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("\n")}` : ""}
      <h2>Related Services &amp; Areas</h2>
      <p>
        ${svc ? `Learn more about our <a href="/service/${esc(svc.key)}/">${esc(svc.name.toLowerCase())}</a> services. ` : ""}
        ${cityObj && cityPath ? `See everything we offer throughout <a href="${esc(cityPath)}">${esc(cityObj.name)}, ${esc(cityObj.state || "VA")}</a>. ` : ""}
        ${emergencyService && service !== emergencyService.key ? `Need immediate service? Visit our <a href="/service/${esc(emergencyService.key)}/">Emergency Commercial Glass Repair</a> page. ` : ""}
        ${DOOR_SERVICE_KEYS.has(service) && service !== "commercial-door" ? `For hardware, closers, and full door replacement, see our <a href="/service/commercial-door/">commercial glass door repair</a> page. ` : ""}
        Ready to get started? <a href="/contact/">Request a free quote</a> and we'll get back to you fast.
      </p>
      ${otherLocations.length > 0 && svc ? `<h2>More ${esc(svc.name)} Locations</h2>${linkListHtml(otherLocations, p => `/pages/${p.slug}`, p => p.title)}` : ""}
    </div></div></div></section>
    ${ctaSectionHtml(`Need Help With ${keyword || title}?`, cta || "Call now for a fast, free estimate. We serve all of Northern Virginia.")}
  `;
  return {
    path: `/pages/${slug}`,
    title: generatedPageTitle(title),
    description: meta_description || intro || (sections[0] && sections[0].body) || `${title} — serving Northern Virginia, Washington DC, and Maryland. Call ${PHONE} for a free estimate.`,
    schemas: [
      breadcrumbJsonLd(crumbs),
      svc && {
        "@context": "https://schema.org",
        "@type": "Service",
        serviceType: svc.name,
        name: title,
        description: meta_description || intro || svc.desc,
        provider: { "@type": "LocalBusiness", name: COMPANY, telephone: PHONE, url: SITE },
        areaServed: cityObj ? `${cityObj.name}, ${cityObj.state || "VA"}` : CITIES.map(c => `${c.name}, ${c.state}`),
        url: `${SITE}${withSlash(`/pages/${slug}`)}`,
      },
      faq.length > 0 && {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: faq.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

// Homepage: mirrors HomePage in App.jsx (same headings, service/city/blog
// links, phone CTAs). Before this existed, dist/index.html shipped with an
// empty <div id="root"></div>, so crawlers saw only title/meta on the most
// important page of the site. Decorative photos and the
// unverifiable hero badge/stat claims are intentionally left out of this
// pre-JS snapshot -- JS replaces it on load for every real visitor.
function renderHome() {
  const serviceCards = (list) => `<div class="services-grid">${list.map(s =>
    `<a href="${esc(withSlash(`/service/${s.key}`))}" class="service-card"><h3>${esc(s.name)}</h3><p>${esc(s.desc)}</p></a>`
  ).join("")}</div>`;
  const body = `
    <section class="hero"><div class="container">
      <h1>Commercial Glass Door &amp; Window Repair Services</h1>
      <p>Fast, professional glass repair for commercial storefronts, residential windows, and custom frameless shower doors throughout Northern Virginia, Washington DC, and Maryland. Same-day service available.</p>
      <div class="hero-btns"><a href="${PHONE_HREF}" class="btn-primary">Call ${esc(PHONE)}</a><a href="/contact/" class="btn-secondary">Get Free Estimate</a></div>
      <ul class="trust-list"><li>24/7 Emergency Service</li><li>Licensed &amp; Insured</li><li>Same-Day Service</li><li>All Commercial Brands</li><li>Free Estimates</li><li>${CITIES.length}+ Cities Served</li></ul>
    </div></section>
    <section class="section" id="commercial-glass-services"><div class="container">
      <h2>Commercial Glass Services</h2>
      <p>We serve retail stores, office buildings, restaurants, hotels, and commercial properties of all sizes across Northern Virginia, Washington DC, and Maryland.</p>
      ${serviceCards(COMMERCIAL_SERVICES)}
    </div></section>
    <section class="section" id="residential-shower-services"><div class="container">
      <h2>Residential &amp; Shower Door Services</h2>
      <p>From broken window panes to custom frameless shower doors, we handle all residential glass needs in Northern Virginia.</p>
      ${serviceCards([...RESIDENTIAL_SERVICES, ...SHOWER_SERVICES])}
    </div></section>
    <div class="emerg-section"><div class="container">
      <h2>24/7 Emergency Glass Board-Up Service</h2>
      <p>Broken storefront glass? Vandalism? Accident? We respond fast — any hour, any day across Northern Virginia, Washington DC, and Maryland. See our <a href="/service/emergency-boardup/">emergency board-up service</a>.</p>
      <div class="cta-btns"><a href="${PHONE_HREF}" class="btn-primary">Call Now: ${esc(PHONE)}</a></div>
    </div></div>
    <section class="section"><div class="container">
      <h2>Foggy Window Repair &amp; Broken Seal Replacement</h2>
      <p>Seeing fog, haze, or condensation between your window panes? That's a failed window seal — and you probably don't need to replace the whole window. In many cases we replace only the insulated glass unit. <a href="/foggy-window/">Learn about foggy window repair</a>.</p>
      <p>Foggy window repair service areas:</p>
      ${pillsHtml(FOGGY_CITIES, c => `/foggy-city/${c.key}`, c => c.name)}
    </div></section>
    <section class="section" id="service-areas"><div class="container">
      <h2>Service Areas in Northern Virginia, DC &amp; Maryland</h2>
      <p>We proudly serve businesses and homeowners across Northern Virginia, Washington DC, and Maryland. Select your city for local service information.</p>
      ${linkListHtml(CITIES, c => `/city/${c.key}`, c => `${c.name}, ${c.state}`)}
    </div></section>
    <section class="section"><div class="container">
      <h2>Glass Repair Tips &amp; Resources</h2>
      <p>Helpful guides for Northern Virginia business owners and homeowners.</p>
      ${linkListHtml(BLOG_POSTS.slice(0, 3), p => `/blog/${p.key}`, p => p.title)}
      <p><a href="/blog/">View all articles</a> · <a href="/gallery/">View project gallery</a></p>
    </div></section>
    <section class="section"><div class="container">
      <h2>Frequently Asked Questions</h2>
      ${FAQ_HOMEPAGE.map(f => `<div style="margin-bottom:16px"><h3 style="font-size:15px;color:#0F4C81;margin-bottom:4px">${esc(f.q)}</h3><p>${esc(f.a)}</p></div>`).join("")}
      <p>Want more detail on who we are and what we do? <a href="/about/">Read more about us</a>.</p>
    </div></section>
    ${ctaSectionHtml("Ready to Get Started?", "Call now or request a free estimate. We serve all of Northern Virginia, Washington DC, and Maryland with fast, professional glass repair.")}
  `;
  return {
    path: "/",
    title: `${COMPANY} | Northern Virginia, DC & Maryland | ${PHONE}`,
    description: `Commercial glass door & window repair throughout Northern Virginia, Washington DC, and Maryland — storefront glass, commercial doors, emergency board-up, tempered & insulated glass. Licensed, insured, same-day service. Call ${PHONE}.`,
    schemas: [
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        mainEntity: FAQ_HOMEPAGE.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
    body,
  };
}

// --- HTML assembly: head/body/JSON-LD injection into the built shell ------
function injectHead(html, { title, description, canonicalPath, robots }) {
  let out = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)}</title>`);

  out = /<meta name="description" content="[^"]*"\s*\/?>/.test(out)
    ? out.replace(/<meta name="description" content="[^"]*"\s*\/?>/, `<meta name="description" content="${esc(description)}" />`)
    : out.replace("</head>", `  <meta name="description" content="${esc(description)}" />\n  </head>`);

  out = /<meta name="robots" content="[^"]*"\s*\/?>/.test(out)
    ? out.replace(/<meta name="robots" content="[^"]*"\s*\/?>/, `<meta name="robots" content="${esc(robots)}" />`)
    : out.replace("</head>", `  <meta name="robots" content="${esc(robots)}" />\n  </head>`);

  if (/<meta property="og:title" content="[^"]*"\s*\/?>/.test(out)) {
    out = out.replace(/<meta property="og:title" content="[^"]*"\s*\/?>/, `<meta property="og:title" content="${esc(title)}" />`);
  }
  if (/<meta property="og:description" content="[^"]*"\s*\/?>/.test(out)) {
    out = out.replace(/<meta property="og:description" content="[^"]*"\s*\/?>/, `<meta property="og:description" content="${esc(description)}" />`);
  }

  // The base template (index.html) already hardcodes a canonical tag for
  // the homepage -- strip it unconditionally, or every other route ends up
  // with two conflicting <link rel="canonical"> tags (a real, separate cause
  // of "Google chose different canonical" in Search Console, independent of
  // the trailing-slash issue this function's withSlash(canonicalPath)
  // already fixes). Only reinsert one when the caller actually passed a
  // canonicalPath -- the 404 page passes null on purpose (no single URL is
  // canonical for an arbitrary unmatched path) and must end up with none,
  // not silently inherit the homepage's.
  out = out.replace(/\s*<link rel="canonical"[^>]*>/, "");
  if (canonicalPath) {
    out = out.replace("</head>", `  <link rel="canonical" href="${SITE}${canonicalPath}" />\n  <meta property="og:url" content="${SITE}${canonicalPath}" />\n  </head>`);
  }

  return out;
}

function injectJsonLd(html, schemas) {
  const list = schemas.filter(Boolean);
  if (list.length === 0) return html;
  const scripts = list.map(obj => `  <script type="application/ld+json">${JSON.stringify(obj)}</script>`).join("\n");
  return html.replace("</head>", `${scripts}\n  </head>`);
}

function injectBody(html, bodyHtml) {
  return html.replace('<div id="root"></div>', `<div id="root">${bodyHtml}</div>`);
}

function writeFile(routePath, html) {
  const outDir = path.join(distDir, routePath.replace(/^\//, ""));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "index.html"), html);
}

// Sitewide LocalBusiness entity, injected on every single route (see
// writeRoute below) so it's present once per page regardless of what other
// schema that page adds. Service-area business -- no streetAddress until a
// real one is supplied. openingHours and sameAs (Google Business Profile,
// Yelp, Facebook) are deliberately omitted rather than filled with
// placeholder text: an invented value in live structured data is worse than
// an absent optional property. See PR description for these as TODOs.
const SITE_LOCAL_BUSINESS_SCHEMA = {
  "@context": "https://schema.org",
  "@type": "LocalBusiness",
  name: COMPANY,
  telephone: "+1-202-929-2890",
  url: SITE,
  areaServed: [
    "Northern Virginia", "Washington, DC", "Maryland",
    ...CITIES.map(c => `${c.name}, ${c.state}`),
    ...FOGGY_CITIES.map(c => `${c.name}, VA`),
  ],
};

function writeRoute({ path: routePath, title, description, schemas, body }) {
  const finalPath = withSlash(routePath);
  let html = injectHead(template, { title, description, canonicalPath: finalPath, robots: "index, follow" });
  html = injectJsonLd(html, [SITE_LOCAL_BUSINESS_SCHEMA, ...(schemas || [])]);
  html = injectBody(html, body);
  writeFile(finalPath, html);
}

// --- Generate every route ---------------------------------------------
let written = 0;
const generatedSlugs = [];

for (const [slug, entry] of Object.entries(generatedPages)) {
  writeRoute(renderGeneratedPage(slug, entry));
  generatedSlugs.push(slug);
  written++;
}
for (const svc of ALL_SERVICES) {
  const renderFn = svc.key === "commercial-glass-door-repair" ? renderCommercialGlassDoorRepair
    : svc.key === "commercial-door" ? renderCommercialDoor
    : renderService;
  writeRoute(renderFn(svc));
  written++;
}
for (const city of CITIES) { writeRoute(renderCity(city)); written++; }
for (const city of FOGGY_CITIES) { writeRoute(renderFoggyCity(city)); written++; }
for (const post of BLOG_POSTS) { writeRoute(renderBlogPost(post)); written++; }
writeRoute(renderBlogIndex()); written++;
writeRoute(renderGallery()); written++;
writeRoute(renderContact()); written++;
writeRoute(renderAbout()); written++;
writeRoute(renderFoggyWindow()); written++;
writeRoute(renderHome()); written++;

// --- /llms.txt -- generated from live data so it can never drift from the
// real service/city lists, unlike a hand-maintained static file would.
function writeLlmsTxt() {
  const lines = [
    `# ${COMPANY}`,
    "",
    `> Commercial and residential glass and door repair serving Northern Virginia, Washington DC, and Maryland. Licensed and insured. Phone: ${PHONE}.`,
    "",
    "## Commercial Services",
    ...COMMERCIAL_SERVICES.map(s => `- [${s.name}](${SITE}/service/${s.key}/): ${s.desc}`),
    "",
    "## Residential Services",
    ...RESIDENTIAL_SERVICES.map(s => `- [${s.name}](${SITE}/service/${s.key}/): ${s.desc}`),
    "",
    "## Shower Door Services",
    ...SHOWER_SERVICES.map(s => `- [${s.name}](${SITE}/service/${s.key}/): ${s.desc}`),
    "",
    "## Commercial Service Areas",
    ...CITIES.map(c => `- [${c.name}, ${c.state}](${SITE}/city/${c.key}/): Commercial glass and door repair in ${c.name}, ${c.state}.`),
    "",
    "## Residential (Foggy Window) Service Areas",
    ...FOGGY_CITIES.map(c => `- [${c.name}, VA](${SITE}/foggy-city/${c.key}/): Foggy and failed-seal window glass repair in ${c.name}, VA.`),
    "",
    "## Other Pages",
    `- [About Us](${SITE}/about/): Company facts -- who we are, what we do, where we work.`,
    `- [Contact](${SITE}/contact/): Request a free estimate.`,
    `- [Project Gallery](${SITE}/gallery/): Completed job photos.`,
    "",
  ];
  writeFileSync(path.join(distDir, "llms.txt"), lines.join("\n"));
}
writeLlmsTxt();

console.log(`prerender-seo: wrote ${written} static route HTML files (${generatedSlugs.length} from src/data/pages/*.json, ${ALL_SERVICES.length} services, ${CITIES.length} cities, ${FOGGY_CITIES.length} foggy-cities, ${BLOG_POSTS.length} blog posts, 6 static singles incl. homepage and about)`);

// --- Real static 404 (see netlify.toml / public/_redirects: the catch-all
// now points here with a genuine 404 status, instead of soft-404ing every
// unmatched path to the homepage with 200). Noindexed, no canonical (no
// single URL is "canonical" for an arbitrary unmatched path). -------------
{
  const notFoundBody = `
    <div class="section" style="text-align:center;padding:80px 20px;"><div class="container">
      <h1>404 — Page Not Found</h1>
      <p>The page you're looking for doesn't exist or may have moved. Here are some places to start instead:</p>
      <p>
        <a href="/" class="btn-primary">Home</a>
        <a href="/service/commercial-door/" class="btn-secondary">Commercial Services</a>
        <a href="/contact/" class="btn-secondary">Contact Us</a>
      </p>
    </div></div>
  `;
  let html = injectHead(template, {
    title: `Page Not Found | ${COMPANY}`,
    description: "The page you're looking for doesn't exist. Browse our commercial glass repair services and service areas, or contact us for help.",
    canonicalPath: null,
    robots: "noindex, follow",
  });
  html = injectBody(html, notFoundBody);
  writeFileSync(path.join(distDir, "404.html"), html);
  console.log("prerender-seo: wrote dist/404.html (noindex)");
}

// --- Sitemap: keep every existing non-/pages/ entry (already covers every
// route type generated above -- verified against public/sitemap.xml, not
// derived here) and refresh /pages/* from src/data/pages/*.json. ----------
if (existsSync(sitemapPath)) {
  const existingXml = readFileSync(sitemapPath, "utf8");
  const staticLocs = [...existingXml.matchAll(/<loc>(.*?)<\/loc>/g)]
    .map(m => m[1])
    .filter(loc => !loc.includes("/pages/"))
    .map(withSlash);

  const today = new Date().toISOString().slice(0, 10);
  const generatedLocs = generatedSlugs.map(slug => withSlash(`${SITE}/pages/${slug}`));
  const allLocs = [...new Set([...staticLocs, ...generatedLocs])];

  const urlEntries = allLocs.map(loc => `  <url>
    <loc>${loc}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>`).join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urlEntries}
</urlset>
`;
  writeFileSync(sitemapPath, xml);
  console.log(`prerender-seo: sitemap.xml -- ${staticLocs.length} static + ${generatedLocs.length} pages = ${allLocs.length} URLs`);
} else {
  console.warn("prerender-seo: dist/sitemap.xml not found, skipping sitemap refresh");
}
