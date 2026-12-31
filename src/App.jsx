import { useState, useEffect } from "react";
import { Routes, Route, Link as RouterLink, useNavigate, useParams, useLocation } from "react-router-dom";

// Every route is prerendered to <route>/index.html (see scripts/prerender-seo.js),
// and this file's own canonical tag always declares the trailing-slash form.
// Netlify does NOT redirect the bare path there on its own -- it just serves
// the same index.html at both paths with 200 OK (confirmed: GSC had both
// forms indexed and reporting impressions separately for a dozen pages; see
// public/_redirects for the explicit 301s added for the known cases). A
// client-side nav to the bare path would still leave the address bar and
// useSEO's canonical tag disagreeing with each other even with those
// redirects in place, so every internal link goes through this thin wrapper
// instead of react-router's Link directly -- one place normalizes every
// `to`, present and future, rather than relying on every call site to
// remember the trailing slash. Idempotent and safe on an already-slashed
// path, "/", and a same-page "/#fragment" anchor link (left alone).
function withSlash(p) {
  if (!p || p.endsWith("/") || p.includes("#")) return p;
  return `${p}/`;
}

// Cross-link lists (related services, featured locations, nearby cities) used
// to always take a list's first N entries, so whichever items sorted first
// (alphabetically, by insertion order) accumulated most of the sitewide
// inbound links while later entries -- e.g. Fairfax among Alexandria,
// Annandale, Arlington... -- got none. pickRotated instead starts each
// caller's slice at a position derived from its own key, so link equity
// spreads across the whole list. Deterministic (same inputs -> same output
// every build) so this stays reproducible between prerender-seo.js and here.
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

// "Nearest" cities, proxied by county (no lat/long data exists to compute
// real distance): same-county cities first, same-state cities filling any
// remaining slots, both sorted by key for a stable, deterministic order.
function nearestCities(city, allCities, count = 3) {
  const others = allCities.filter(c => c.key !== city.key);
  const sameCounty = others.filter(c => c.county === city.county).sort((a, b) => a.key.localeCompare(b.key));
  const sameState = others.filter(c => c.county !== city.county && c.state === city.state).sort((a, b) => a.key.localeCompare(b.key));
  return [...sameCounty, ...sameState].slice(0, count);
}
function Link({ to, ...rest }) {
  return <RouterLink to={typeof to === "string" ? withSlash(to) : to} {...rest} />;
}

// Each SEO pipeline page is its own file (src/data/pages/<slug>.json), so
// publishing a page is always a single-file create-or-update — no
// read-modify-write merge logic needed anywhere, in Make or here.
const pageModules = import.meta.glob("./data/pages/*.json", { eager: true });
const generatedPages = Object.fromEntries(
  Object.entries(pageModules).map(([path, mod]) => [
    path.match(/([^/]+)\.json$/)[1],
    mod.default || mod,
  ])
);

// Cross-link index: groups every generated page by its `service` / `city`
// key so ServicePage/CityPage can link out to relevant SEO pages, and
// GeneratedPage can link back, with zero manual wiring per page. A page
// only participates once its JSON carries a `service` and/or `city` value
// matching a real key in COMMERCIAL_SERVICES/RESIDENTIAL_SERVICES/CITIES
// below — anything else (typo, missing field) is silently excluded rather
// than producing a broken link.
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

const SITE = "https://commercialglassdoorwindowrepairservice.com";

function setMetaTag(attr, key, content) {
  if (!content) return;
  let tag = document.querySelector(`meta[${attr}="${key}"]`);
  if (!tag) {
    tag = document.createElement("meta");
    tag.setAttribute(attr, key);
    document.head.appendChild(tag);
  }
  tag.setAttribute("content", content);
}

// Sets per-route <title>, meta description, canonical link, and OG tags.
// Every route calls this (including Home) so tags left behind by the
// previous route never linger — there's no SSR here, so this is the only
// place these tags get updated between client-side navigations.
function useSEO({ title, description, path, noindex = false }) {
  useEffect(() => {
    if (title) document.title = title;
    setMetaTag("name", "description", description);
    setMetaTag("name", "robots", noindex ? "noindex, follow" : "index, follow");
    setMetaTag("property", "og:title", title);
    setMetaTag("property", "og:description", description);
    setMetaTag("property", "og:url", path ? `${SITE}${withSlash(path)}` : undefined);

    let canonical = document.querySelector('link[rel="canonical"]');
    if (!canonical) {
      canonical = document.createElement("link");
      canonical.setAttribute("rel", "canonical");
      document.head.appendChild(canonical);
    }
    canonical.setAttribute("href", `${SITE}${withSlash(path || "/")}`);
  }, [title, description, path, noindex]);
}

// Injects one or more JSON-LD <script> tags for the current route and
// removes them on unmount/change so schema never leaks between pages.
function useJsonLd(schemas) {
  useEffect(() => {
    const list = (Array.isArray(schemas) ? schemas : [schemas]).filter(Boolean);
    const els = list.map(obj => {
      const el = document.createElement("script");
      el.type = "application/ld+json";
      el.text = JSON.stringify(obj);
      document.head.appendChild(el);
      return el;
    });
    return () => els.forEach(el => el.remove());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(schemas)]);
}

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

// Real, crawlable breadcrumb trail. `items` is [{label, to}], in order,
// including the current page itself (rendered as plain text, not a link).
// Flat node list (not nested spans) to match the existing .breadcrumb CSS,
// which styles direct child spans as separators.
function Breadcrumbs({ items }) {
  const nodes = [];
  items.forEach((item, i) => {
    if (i === items.length - 1) {
      nodes.push(item.label);
    } else {
      nodes.push(<Link key={item.to} to={item.to} style={{ color: "rgba(255,255,255,0.7)" }}>{item.label}</Link>);
      nodes.push(<span key={`${item.to}-sep`}> › </span>);
    }
  });
  return <nav className="breadcrumb" aria-label="Breadcrumb">{nodes}</nav>;
}

// Convert an internal page object ({ type, key }) to a real URL path.
function pageToPath(page) {
  switch (page.type) {
    case "home": return "/";
    case "service": return withSlash(`/service/${page.key}`);
    case "city": return withSlash(`/city/${page.key}`);
    case "foggy-window": return "/foggy-window/";
    case "foggy-city": return withSlash(`/foggy-city/${page.key}`);
    case "gallery": return "/gallery/";
    case "blog": return "/blog/";
    case "contact": return "/contact/";
    case "about": return "/about/";
    case "generated": return withSlash(`/pages/${page.key}`);
    default: return "/";
  }
}

// Derive a minimal page-type object from the current URL, used for nav
// active-state highlighting (Header/Footer only read currentPage.type).
// Trailing-slash-tolerant: every real route is the slash form (see
// withSlash above), but this also runs on whatever the browser's address
// bar happens to hold (e.g. a stale bookmark), so both forms must match.
function pathToPageType(pathname) {
  const p = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  if (p === "/") return { type: "home" };
  if (p.startsWith("/service/")) return { type: "service" };
  if (p.startsWith("/city/")) return { type: "city" };
  if (p === "/foggy-window") return { type: "foggy-window" };
  if (p.startsWith("/foggy-city/")) return { type: "foggy-city" };
  if (p === "/gallery") return { type: "gallery" };
  if (p === "/blog" || p.startsWith("/blog/")) return { type: "blog" };
  if (p === "/contact") return { type: "contact" };
  if (p === "/about") return { type: "about" };
  if (p.startsWith("/pages/")) return { type: "generated" };
  return { type: "home" };
}

const P = {
  hero1: "/images/hero1.jpg",
  hero2: "/images/hero2.jpg",
  hero3: "/images/hero3.jpg",
  sf1: "/images/sf1.jpg",
  sf2: "/images/sf2.jpg",
  sf3: "/images/sf3.jpg",
  sf4: "/images/sf4.jpg",
  sf5: "/images/sf5.jpg",
  sf6: "/images/sf6.jpg",
  sf7: "/images/sf7.jpg",
  sf8: "/images/sf8.jpg",
  sf9: "/images/sf9.jpg",
  sf10: "/images/sf10.jpg",
  em1: "/images/em1.jpg",
  em2: "/images/em2.jpg",
  em3: "/images/em3.jpg",
  em4: "/images/em4.jpg",
  em5: "/images/em5.jpg",
  em6: "/images/em6.jpg",
  em7: "/images/em7.jpg",
  em8: "/images/em8.jpg",
  dr1: "/images/dr1.jpg",
  dr2: "/images/dr2.jpg",
  dr3: "/images/dr3.jpg",
  dr4: "/images/dr4.jpg",
  dr5: "/images/dr5.jpg",
  dr6: "/images/dr6.jpg",
  dr7: "/images/dr7.jpg",
  dr8: "/images/dr8.jpg",
  res1: "/images/res1.jpg",
  res2: "/images/res2.jpg",
  res3: "/images/res3.jpg",
  res4: "/images/res4.jpg",
  res5: "/images/res5.jpg",
  res6: "/images/res6.jpg",
  res7: "/images/res7.jpg",
  res8: "/images/res8.jpg",
  res9: "/images/res9.jpg",
  res10: "/images/res10.jpg",
  res11: "/images/res11.jpg",
  res12: "/images/res12.jpg",
  act1: "/images/act1.jpg",
  act2: "/images/act2.jpg",
  act3: "/images/act3.jpg",
  act4: "/images/act4.jpg",
  act5: "/images/act5.jpg",
  act6: "/images/act6.jpg",
  act7: "/images/act7.jpg",
  act8: "/images/act8.jpg",
  sh_hero1: "/images/sh_hero1.jpg",
  sh_hero2: "/images/sh_hero2.jpg",
  sh_hero3: "/images/sh_hero3.jpg",
  sh_encl1: "/images/sh_encl1.jpg",
  sh_encl2: "/images/sh_encl2.jpg",
  sh_encl3: "/images/sh_encl3.jpg",
  sh_repair1: "/images/sh_repair1.jpg",
  sh_repair2: "/images/sh_repair2.jpg",
  sh_repair3: "/images/sh_repair3.jpg",
  sh_gal1: "/images/sh_gal1.jpg",
  sh_gal2: "/images/sh_gal2.jpg",
  sh_gal3: "/images/sh_gal3.jpg",
  // Real completed-job photos (not the generic rotating pool above), added
  // for the commercial-glass-door-repair conversion rebuild.
  real_door_entrance1: "/images/real-commercial-door-entrance-bronze-1.jpg",
  real_door_entrance2: "/images/real-commercial-door-entrance-bronze-2.jpg",
  real_door_storefront1: "/images/real-commercial-door-storefront-repair-1.jpg",
  real_door_closer_bracket1: "/images/real-door-closer-bracket-1.jpg",
  real_door_closer_install1: "/images/real-door-closer-install-1.jpg",
  real_door_closer_install2: "/images/real-door-closer-install-2.jpg",
  real_door_closer_lcn1: "/images/real-door-closer-lcn-1.jpg",
  real_service_van1: "/images/real-service-van-1.jpg",
  real_glass_wall1: "/images/real-glass-wall-partition-1.jpg",
  real_glass_wall2: "/images/real-glass-wall-partition-2.jpg",
  // Additional real completed-job photos submitted by the owner (Dec 2026 batch).
  real_taco_shop1: "/images/real-storefront-glass-door-taco-shop-1.jpg",
  real_storefront_progress1: "/images/real-storefront-door-repair-in-progress-1.jpg",
  real_door_finished1: "/images/real-commercial-glass-door-install-finished-1.jpg",
  real_storefront_retail1: "/images/real-commercial-storefront-glass-door-retail-1.jpg",
  real_door_repair_progress2: "/images/real-commercial-door-repair-in-progress-1.jpg",
  real_door_dc_office1: "/images/real-commercial-glass-door-dc-office-1.jpg",
  real_foggy_glass1: "/images/real-foggy-glass-door-panic-bar-1.jpg",
  real_door_retail2: "/images/real-commercial-glass-door-retail-2.jpg",
  real_window_retail1: "/images/real-commercial-storefront-window-retail-1.jpg",
  real_res_front_door1: "/images/real-residential-front-door-glass-1.jpg",
  real_res_patio_door1: "/images/real-residential-patio-door-install-1.jpg",
  real_res_front_door2: "/images/real-residential-front-door-glass-2.jpg",
  real_res_patio_door2: "/images/real-residential-patio-door-install-2.jpg",
  real_res_window_repair1: "/images/real-residential-window-repair-in-progress-1.jpg",
  real_door_retail3: "/images/real-commercial-glass-door-retail-3.jpg",
  real_door_dealership1: "/images/real-commercial-storefront-glass-door-dealership-1.jpg",
  real_door_retail4: "/images/real-commercial-glass-door-retail-4.jpg",
  real_door_hardware1: "/images/real-door-hardware-hinge-detail-1.jpg",
  real_door_office_lobby1: "/images/real-commercial-glass-door-office-lobby-1.jpg",
  real_door_studio1: "/images/real-commercial-storefront-glass-door-studio-1.jpg",
};

// Every photo in public/images/ has a matching .webp (same basename) baked
// at build time -- Photo serves it via <picture>/<source> so browsers that
// support WebP get the smaller file and everyone else falls back to the
// original .jpg, no JS or content negotiation required.
function webpOf(src) {
  return src.replace(/\.(jpe?g|png)$/i, ".webp");
}
function Photo({ src, alt, style, className, ...rest }) {
  return (
    <picture>
      <source srcSet={webpOf(src)} type="image/webp" />
      <img src={src} alt={alt} style={style} className={className} loading="lazy" {...rest} />
    </picture>
  );
}



const PHONE = "(202) 929-2890";
const PHONE_HREF = "tel:+12029292890";
const COMPANY = "Commercial Glass Door & Window Repair Services";
const COMPANY_SHORT = "Commercial Glass Door & Window Repair";
const TAGLINE = "NORTHERN VIRGINIA'S GLASS EXPERTS";

// Google truncates displayed titles at roughly this many characters -- every
// title builder below enforces this so nothing gets cut off mid-word or
// mid-phrase in search results.
const MAX_TITLE_LEN = 60;

// Truncates at the last word boundary at or before maxLen, never mid-word.
function truncateTitle(str, maxLen = MAX_TITLE_LEN) {
  if (str.length <= maxLen) return str;
  const cut = str.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

// Builds the <title> for a pipeline-generated /pages/<slug> page. The AI-
// written title is often already 70-80+ chars and sometimes already contains
// the brand name, so this never blindly appends a brand suffix on top of
// one that's already there -- it only adds one when there's room and the
// title doesn't already read as branded, then always enforces MAX_TITLE_LEN.
function generatedPageTitle(rawTitle) {
  const raw = (rawTitle || "").trim();
  const hasBrand = /commercial glass|window repair/i.test(raw);
  if (hasBrand) return truncateTitle(raw);
  const withSuffix = `${raw} | ${COMPANY_SHORT}`;
  return withSuffix.length <= MAX_TITLE_LEN ? withSuffix : truncateTitle(raw);
}

// Joins title segments with " | ", dropping segments from the END one at a
// time until what's left fits MAX_TITLE_LEN. truncateTitle's own mid-string
// cut was landing between two segments on most service/city titles (e.g.
// "Commercial Door Repair | Northern VA, DC & MD | Commercial" -- the brand
// cut off after one word, or dropped entirely leaving a dangling "|"). This
// only ever truncates the single most important (first) segment, and only
// if even that alone doesn't fit.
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

const COLORS = {
  primary: "#0F4C81",
  accent: "#1E88E5",
  red: "#C0392B",
  gold: "#FFD700",
  dark: "#1a2332",
  light: "#F7F9FC",
};

// Extra local-detail paragraph for the handful of city pages with the
// highest search volume, on top of each city's normal one-line `blurb` --
// real named business districts/corridors, not generic filler, and never
// used on a city without one (no fabricated names for lower-traffic cities).
const CITY_LOCAL_DETAIL = {
  "alexandria": "Properties along King Street and the Old Town waterfront include historic storefronts subject to Alexandria's Board of Architectural Review guidelines, while newer retail development along Route 1 and in the Carlyle and Eisenhower Avenue areas uses standard modern storefront construction. We match glass and hardware to century-old frames in Old Town, and handle straightforward panel replacement in the city's newer commercial buildings.",
  "arlington": "Rosslyn and Crystal City's high-rise office towers mean elevator-lobby glass partitions and large storefront systems at street level, while Ballston and Clarendon's retail corridors are mostly ground-floor shops in mixed-use residential buildings with steady foot traffic that puts real wear on storefront doors and glass.",
  "fairfax": "The City of Fairfax's government office cluster near the county courthouse, medical offices along Fairfax Boulevard, and the retail centers near Old Town Fairfax all rely on us for commercial glass work, from secure entry doors at government buildings to storefront glass at retail strips.",
  "leesburg": "Leesburg's historic downtown storefronts near the county courthouse fall under Old and Historic District design guidelines, while retail development along the Route 7 and Route 15 corridors outside downtown uses standard modern storefront construction. We handle historic-appropriate glass and hardware downtown, and straightforward replacement elsewhere.",
  "fairfaxcounty": "Office parks and shopping centers along the Route 50 and Route 29 corridors, plus government buildings throughout the county, make up the bulk of our Fairfax County commercial glass work — we cover the full county, not just the incorporated City of Fairfax.",
  "washington-dc": "From K Street corridor office towers to retail storefronts in neighborhoods like Dupont Circle, Georgetown, and Capitol Hill, DC commercial glass work spans modern curtain-wall systems downtown and historic-district-compliant storefront glass in older rowhouse-commercial corridors — we navigate both sets of District requirements.",
};

const CITIES = [
  { key: "alexandria", name: "Alexandria", county: "Alexandria City", zip: "22301", state: "VA", blurb: "From the historic storefronts of Old Town to the retail corridors along Route 1, Alexandria's mix of century-old buildings and modern retail space means glass repairs often have to work around both historic-district rules and busy foot traffic.", seoTitle: "Commercial Glass & Storefront Repair in Alexandria, VA", seoDescription: "Commercial and storefront glass repair in Alexandria, VA. Same-day service, licensed and insured glass installers. Free estimates — call (202) 929-2890." },
  { key: "arlington", name: "Arlington", county: "Arlington County", zip: "22201", state: "VA", blurb: "Arlington's dense commercial corridors — Rosslyn, Ballston, Clarendon, and Crystal City — are packed with office towers and street-level retail, where storefront glass and office glass partitions see heavy daily use.", seoTitle: "Commercial Glass Repair & Replacement in Arlington, VA", seoDescription: "Commercial glass repair and replacement in Arlington, VA. Same-day service, licensed and insured, all brands serviced. Free estimates — call (202) 929-2890." },
  { key: "fairfax", name: "Fairfax", county: "Fairfax County", zip: "22030", state: "VA", blurb: "As the seat of Fairfax County, the City of Fairfax has a busy mix of government offices, medical buildings, and retail centers that all depend on secure, presentable commercial glass." },
  { key: "mclean", name: "McLean", county: "Fairfax County", zip: "22101", state: "VA", blurb: "McLean's corporate office parks and upscale retail along Chain Bridge Road call for clean, precise commercial glass work — from office glass partitions to storefront replacement." },
  { key: "tysons", name: "Tysons", county: "Fairfax County", zip: "22102", state: "VA", blurb: "Tysons is one of Northern Virginia's largest commercial hubs — high-rise offices, two major malls, and dense retail mean fast turnaround on storefront and commercial glass repairs matters here more than almost anywhere else in the region." },
  { key: "reston", name: "Reston", county: "Fairfax County", zip: "20190", state: "VA", blurb: "Reston Town Center and the surrounding office and retail districts along the Dulles Toll Road are a major hub for commercial glass, storefront, and office glass work." },
  { key: "herndon", name: "Herndon", county: "Fairfax County", zip: "20170", state: "VA", blurb: "Herndon's historic downtown and nearby office corridors near Dulles Airport both rely on us for commercial storefront and window repair." },
  { key: "ashburn", name: "Ashburn", county: "Loudoun County", zip: "20147", state: "VA", blurb: "Ashburn's data centers, office parks, and fast-growing retail centers along the Loudoun County tech corridor keep our commercial glass and storefront teams busy." },
  { key: "leesburg", name: "Leesburg", county: "Loudoun County", zip: "20175", state: "VA", blurb: "Leesburg's historic downtown storefronts and newer retail development outside the historic district both require glass work that fits the building — old or new.", seoTitle: "Commercial Glass Repair & Installers in Leesburg, VA", seoDescription: "Commercial glass repair and installation in Leesburg, VA. Same-day service, fully licensed and insured. Free estimates — call (202) 929-2890 today." },
  { key: "chantilly", name: "Chantilly", county: "Fairfax County", zip: "20151", state: "VA", blurb: "Chantilly's mix of office parks, warehouses, and retail near Dulles Airport depend on us for commercial door and storefront glass repair." },
  { key: "springfield", name: "Springfield", county: "Fairfax County", zip: "22150", state: "VA", blurb: "Springfield's retail centers and office buildings near the Capital Beltway interchange keep commercial glass and storefront doors in constant use." },
  { key: "burke", name: "Burke", county: "Fairfax County", zip: "22015", state: "VA", blurb: "Burke's neighborhood retail centers and professional offices rely on us for both commercial and residential glass repair." },
  { key: "vienna", name: "Vienna", county: "Fairfax County", zip: "22180", state: "VA", blurb: "Vienna's Maple Avenue business district and surrounding office parks call us for commercial storefront and door glass repair." },
  { key: "annandale", name: "Annandale", county: "Fairfax County", zip: "22003", state: "VA", blurb: "Annandale's busy commercial strip along Little River Turnpike is home to a wide mix of retail and restaurant storefronts we service regularly." },
  { key: "fallschurch", name: "Falls Church", county: "Falls Church City", zip: "22041", state: "VA", blurb: "Falls Church's compact downtown and surrounding commercial corridors mean fast, minimally disruptive storefront glass repair matters to local business owners." },
  { key: "loudoun", name: "Loudoun County", county: "Loudoun County", zip: "20176", state: "VA", blurb: "Loudoun County's rapid commercial growth — from Ashburn's data center corridor to Leesburg's retail centers — keeps our commercial glass teams active across the county." },
  { key: "fairfaxcounty", name: "Fairfax County", county: "Fairfax County", zip: "22035", state: "VA", blurb: "As Virginia's most populous county, Fairfax County's office parks, shopping centers, and government buildings make up a large share of our commercial glass repair work." },
  { key: "centreville", name: "Centreville", county: "Fairfax County", zip: "20120", state: "VA", blurb: "Centreville's retail centers along Route 29 and Braddock Road depend on us for storefront and commercial door glass repair." },
  { key: "washington-dc", name: "Washington", county: "the District of Columbia", zip: "20001", state: "DC", blurb: "From downtown DC office buildings to retail storefronts near Dupont Circle, Georgetown, and Capitol Hill, commercial glass in the District has to meet strict building and historic-preservation requirements — we work within them." },
  { key: "bethesda", name: "Bethesda", county: "Montgomery County", zip: "20814", state: "MD", blurb: "Bethesda's dense downtown of office towers, restaurants, and retail along Wisconsin and Woodmont Avenues keeps storefront and commercial glass repair in steady demand." },
  { key: "silver-spring", name: "Silver Spring", county: "Montgomery County", zip: "20910", state: "MD", blurb: "Silver Spring's revitalized downtown retail district and surrounding office buildings rely on us for commercial storefront and glass door repair." },
  { key: "rockville", name: "Rockville", county: "Montgomery County", zip: "20850", state: "MD", blurb: "As the county seat of Montgomery County, Rockville's mix of government buildings, office parks, and Rockville Town Square retail depend on prompt commercial glass service." },
  { key: "gaithersburg", name: "Gaithersburg", county: "Montgomery County", zip: "20877", state: "MD", blurb: "Gaithersburg's biotech and office corridors along I-270, along with its retail centers, make up a growing share of our Maryland commercial glass work." },
];

const COMMERCIAL_SERVICES = [
  { key: "storefront-glass", name: "Commercial Glass Repair", desc: "Fast commercial glass repair and replacement for broken or damaged storefront glass throughout Northern Virginia, Washington DC, and Maryland." },
  { key: "commercial-door", name: "Commercial Door Repair", desc: "All-brands commercial door repair — hardware, closers, hinges, pivots, and full door replacement for any door material, including glass, aluminum, steel, and wood." },
  { key: "commercial-glass-door-repair", name: "Commercial Glass Door Repair", desc: "Repair and replacement of cracked, shattered, or fogged commercial glass door panels — tempered, laminated, and insulated glass — across all commercial door types and brands." },
  { key: "emergency-boardup", name: "Emergency Board-Up", desc: "24/7 emergency glass board-up service for broken storefronts, vandalism, and accidents." },
  { key: "aluminum-storefront", name: "Aluminum Storefront Doors", desc: "Installation and repair of aluminum storefront door systems for retail and commercial properties." },
  { key: "door-closers", name: "Commercial Door Closers", desc: "Repair and replacement of all commercial door closer brands — LCN, Norton, Dorma, and more." },
  { key: "continuous-hinges", name: "Continuous Hinges", desc: "Installation of piano/continuous hinges for high-traffic commercial doors requiring heavy-duty hardware." },
  { key: "glass-walls", name: "Commercial Glass Walls", desc: "Full-height commercial glass wall systems for offices, lobbies, and retail environments." },
  { key: "storefront-door-repair", name: "Storefront Door Repair", desc: "Same-day repair of misaligned hardware, damaged frames, or broken storefront door systems — closers, pivots, and alignment — across Northern Virginia." },
  { key: "commercial-window-replacement", name: "Commercial Window Glass Replacement", desc: "Full-pane commercial window glass replacement for office buildings, retail properties, and multi-tenant commercial spaces." },
  { key: "office-glass", name: "Office Glass & Partition Repair", desc: "Repair and replacement of interior office glass partitions, glass doors, and conference room glazing." },
  { key: "tempered-glass", name: "Tempered Glass Repair & Replacement", desc: "Code-compliant tempered safety glass replacement for storefronts, doors, and commercial glazing that requires impact-resistant glass." },
  { key: "laminated-safety-glass", name: "Laminated Safety Glass Replacement", desc: "Laminated safety glass replacement for storefronts and commercial openings where impact resistance and sound control matter." },
  { key: "commercial-insulated-glass", name: "Commercial Insulated Glass Replacement", desc: "Replacement of failed or damaged insulated glass units (IGUs) in commercial storefronts, curtain walls, and office buildings." },
  { key: "glass-railing", name: "Glass Railing Installation", desc: "Installation and repair of glass railing and guardrail systems for balconies, stairways, and commercial interiors throughout Northern Virginia, Washington DC, and Maryland." },
  { key: "curtain-wall-repair", name: "Glass Curtain Wall Repair", desc: "Repair and maintenance of commercial glass curtain wall systems for office towers and large commercial facades throughout Northern Virginia, Washington DC, and Maryland." },
  { key: "ada-door-repair", name: "ADA Door Repair", desc: "Repair and adjustment of ADA-compliant commercial door hardware — automatic operators, lowered thresholds, and accessible clearances — throughout Northern Virginia, Washington DC, and Maryland." },
  { key: "panic-bar-repair", name: "Panic Bar Repair", desc: "Repair and replacement of panic bar and exit device hardware on commercial doors, keeping emergency egress code-compliant throughout Northern Virginia, Washington DC, and Maryland." },
  { key: "skylight-replacement", name: "Skylight Replacement", desc: "Replacement of cracked, leaking, or fogged commercial skylights throughout Northern Virginia, Washington DC, and Maryland." },
];

const RESIDENTIAL_SERVICES = [
  { key: "window-repair", name: "Window Glass Repair", desc: "Single-pane and double-pane residential window glass repair and replacement for homes across NoVA." },
  { key: "window-replacement", name: "Window Replacement", desc: "Full window unit replacement with energy-efficient glass options for homes in Northern Virginia." },
  { key: "foggy-window-repair", name: "Foggy Window Repair", desc: "Fix cloudy, foggy, or hazy windows caused by failed seals. We replace only the insulated glass unit — saving you hundreds vs full window replacement." },
  { key: "broken-seal-repair", name: "Broken Window Seal Repair", desc: "Repair and replace failed window seals causing condensation, moisture, and cloudiness between panes." },
  { key: "igd-replacement", name: "Insulated Glass Unit Replacement", desc: "Replace only the IGU (glass unit) without replacing the full window frame. Same-day service available." },
  { key: "double-pane-replacement", name: "Double Pane Glass Replacement", desc: "Replace failed double pane glass in any window brand. Restore clarity and energy efficiency." },
  { key: "triple-pane-replacement", name: "Triple Pane Glass Replacement", desc: "Expert triple pane window glass replacement for maximum energy efficiency throughout Northern Virginia." },
  { key: "low-e-glass", name: "Low-E Glass Replacement", desc: "Replace old glass with energy-efficient Low-E glass that reduces heat transfer and UV damage." },
  { key: "screen-repair", name: "Window Screen Repair", desc: "Fast, affordable window screen repair and replacement for residential and commercial properties." },
  { key: "arch-windows", name: "Arch Window Replacement", desc: "Custom-cut glass for arch, circle, and specialty-shaped windows in Northern Virginia homes." },
];

// Each entry's `landmarks`/`housingNote`/`faq` are genuinely unique per city
// (real neighborhoods, real local housing-stock history, city-specific
// questions) -- not a shared template with the city name swapped in. See
// FoggyCityPage / renderFoggyCity for how these render.
const FOGGY_CITIES = [
  { key: "alexandria", name: "Alexandria", county: "Alexandria City", zip: "22301",
    landmarks: "Old Town, Del Ray, and the West End",
    housingNote: "Old Town's historic rowhouses often have older replacement windows installed to meet the historic district's appearance standards, while Del Ray and the West End have more mid-century single-family homes and newer condo buildings near Potomac Yard — each with its own typical window age.",
    faq: [
      { q: "Do historic-district rules in Old Town affect glass replacement?", a: "Replacing just the glass unit inside your existing frame typically doesn't trigger Old Town's exterior-appearance review the way a full window replacement can, since the frame and sash stay the same. We can talk through your specific property if you're unsure." },
      { q: "Do you work in Del Ray and the West End too?", a: "Yes — Old Town, Del Ray, and the West End are all regular service areas for us in Alexandria." },
      { q: "My condo near Potomac Yard has foggy windows — is that different from a single-family home?", a: "The glass and seal issue is the same, but condo and HOA buildings sometimes have rules about who handles window glass. We can work with your building management if needed." },
    ] },
  { key: "arlington", name: "Arlington", county: "Arlington County", zip: "22201",
    landmarks: "the high-rise corridors near Rosslyn, Ballston, and Clarendon, and the older residential neighborhoods like Lyon Village and Westover",
    housingNote: "Arlington has two very different window situations: condo and high-rise units near Rosslyn, Ballston, and Clarendon with large sealed glass units, and single-family homes in neighborhoods like Lyon Village and Westover that date largely to the 1940s-60s post-war building boom, many already on a second or third generation of replacement windows.",
    faq: [
      { q: "I'm in a condo near Rosslyn or Ballston — can you still help?", a: "Yes, we service condo and high-rise units throughout Arlington's Metro corridor, though some buildings require coordination with building management for exterior-facing glass work." },
      { q: "My house in Lyon Village or Westover already has replacement windows — why is it foggy again?", a: "A lot of Arlington's post-war neighborhoods got a first round of replacement windows years ago, and those seals have the same lifespan as original ones. A second glass-only replacement is usually still cheaper than full window replacement." },
      { q: "Do you serve all of Arlington or just the Metro corridor?", a: "All of Arlington County, from the high-rise corridor to the residential neighborhoods further out." },
    ] },
  { key: "fairfax", name: "Fairfax", county: "Fairfax County", zip: "22030",
    landmarks: "Old Town Fairfax, Fairfax Circle, and the neighborhoods around George Mason University",
    housingNote: "Homes near Old Town Fairfax and Fairfax Circle tend to be older, while the area around George Mason University has a mix of starter homes from the area's mid-century growth and newer infill construction — the older stock is the segment we see failed seals in most often.",
    faq: [
      { q: "Do you service homes near George Mason University?", a: "Yes, including the neighborhoods around GMU and throughout the City of Fairfax." },
      { q: "Is Fairfax City different from Fairfax County for your service area?", a: "No — we cover both the independent City of Fairfax and the surrounding Fairfax County area." },
      { q: "How do I know if it's my whole house or just one window?", a: "Seal failure happens window-by-window, not all at once — if your home's windows were all installed the same year, it's common to see one or two fail first and the rest follow over the next several years." },
    ] },
  { key: "springfield", name: "Springfield", county: "Fairfax County", zip: "22150",
    landmarks: "West Springfield and the neighborhoods near the Capital Beltway's Springfield interchange",
    housingNote: "Much of residential Springfield, including West Springfield, was built out during the 1960s-80s suburban expansion along the Beltway — split-level and colonial-style homes from that era are a common source of the foggy-window calls we get here.",
    faq: [
      { q: "Is split-level window replacement different from other home styles?", a: "Not for the glass itself — split-levels just mean more distinct window sizes per house than a typical single-story layout, which we account for when measuring." },
      { q: "Do you serve West Springfield specifically?", a: "Yes, West Springfield is one of our regular service areas." },
      { q: "My house is from the 1970s — is that too old for a glass-only fix?", a: "Not at all. As long as the frame itself is sound (not rotted or warped), age doesn't rule out a glass-only replacement — it's actually the most common situation we see." },
    ] },
  { key: "burke", name: "Burke", county: "Fairfax County", zip: "22015",
    landmarks: "Burke Centre and the area around Burke Lake Park",
    housingNote: "Burke Centre, one of the area's well-known planned communities built mostly in the 1970s-80s, accounts for a large share of Burke's housing stock — a lot of original windows from that build-out are now well past typical seal life.",
    faq: [
      { q: "Does Burke Centre have specific HOA rules about window glass?", a: "Some Burke Centre sections have HOA guidelines on window appearance — replacing just the glass unit in your existing frame typically doesn't change the exterior look, but we're happy to discuss your specific situation." },
      { q: "Do you service homes near Burke Lake Park?", a: "Yes, that's a regular service area for us." },
      { q: "Is foggy glass more common in Burke than nearby areas?", a: "It's roughly in line with other 1970s-80s Fairfax County communities — a lot of Burke Centre's original windows are reaching the same age at the same time, so it can feel more noticeable neighborhood-wide." },
    ] },
  { key: "annandale", name: "Annandale", county: "Fairfax County", zip: "22003",
    landmarks: "the Little River Turnpike corridor and Annandale's established residential neighborhoods",
    housingNote: "Annandale's housing stock is largely ramblers and split-levels from the 1950s-60s suburban boom, concentrated in neighborhoods off Little River Turnpike — among the oldest original-window housing stock in this part of Fairfax County.",
    faq: [
      { q: "My rambler has its original windows from the 1950s or 60s — can you still replace just the glass?", a: "In most cases, yes — as long as the original frame is structurally sound, we can fit a new insulated glass unit into it rather than replacing the whole window." },
      { q: "Do you serve all of Annandale or just certain neighborhoods?", a: "All of Annandale, including the neighborhoods along and around Little River Turnpike." },
      { q: "Is older original glass different to work with than a newer replacement window?", a: "Sometimes the frame dimensions are less standard on original 1950s-60s windows, so we measure carefully rather than assuming a stock size — but the glass replacement process itself is the same." },
    ] },
  { key: "fallschurch", name: "Falls Church", county: "Falls Church City", zip: "22041",
    landmarks: "West Falls Church, East Falls Church, and the neighborhoods along the W&OD Trail",
    housingNote: "As one of the smallest independent cities in Virginia, Falls Church has a tight, mostly older residential core — many homes near the W&OD Trail and the East/West Falls Church areas date to the mid-20th century, with windows that have typically already been through one replacement cycle.",
    faq: [
      { q: "Is Falls Church City different from the surrounding 'Falls Church' area in Fairfax County?", a: "We serve both — the independent City of Falls Church and the broader Falls Church-area neighborhoods in Fairfax County." },
      { q: "Do you work near the W&OD Trail?", a: "Yes, homes along and near the W&OD Trail in Falls Church are a regular service area for us." },
      { q: "My house already had replacement windows installed once — why is it foggy again already?", a: "If that replacement happened more than 15-20 years ago, the seal is simply reaching the end of its typical life — this is common in Falls Church's older replacement-window stock." },
    ] },
  { key: "mclean", name: "McLean", county: "Fairfax County", zip: "22101",
    landmarks: "the Chain Bridge Road corridor and McLean's established residential neighborhoods",
    housingNote: "McLean has one of the widest ranges of window age in Northern Virginia — long-established neighborhoods with original or first-generation replacement windows sit alongside newer custom-built and rebuilt homes, so we see everything from decades-old original glass to recently installed units already showing early seal issues.",
    faq: [
      { q: "My home is a custom build — do you handle non-standard window sizes?", a: "Yes, custom and oversized window glass is common work for us in McLean; we measure each opening individually rather than assuming a standard size." },
      { q: "Can newer windows fail too, or is this only an older-home issue?", a: "Seal failure can happen within the first decade on some units, especially lower-quality replacement glass, so it's not exclusively an older-home problem — though it's more common past the 15-20 year mark." },
      { q: "Do you serve all of McLean including the areas near Chain Bridge Road?", a: "Yes, all of McLean's residential neighborhoods." },
    ] },
  { key: "vienna", name: "Vienna", county: "Fairfax County", zip: "22180",
    seoTitle: "Window Replacement & Repair in Vienna, VA | Free Estimate",
    seoDescription: "Window replacement and repair in Vienna, VA. Foggy double-pane glass can often be fixed without replacing the window. Free estimates. Call (202) 929-2890.",
    landmarks: "the Maple Avenue area, Vienna's historic district, and the neighborhoods along the W&OD Trail",
    housingNote: "Vienna mixes an historic in-town core near Maple Avenue — where homes can be considerably older — with surrounding mid-to-late-20th-century subdivisions, so the typical seal-failure age we see varies quite a bit block to block.",
    faq: [
      { q: "Does Vienna's historic district have rules about window replacement?", a: "Glass-only replacement inside your existing frame generally doesn't change the exterior appearance the way a full window swap can, which is usually the main concern in historic-adjacent areas — we can discuss your specific property." },
      { q: "Do you service homes along the W&OD Trail in Vienna?", a: "Yes, that's a regular service area for us." },
      { q: "How is Vienna different from nearby Oakton or Fairfax for this kind of repair?", a: "The repair itself is the same everywhere — what differs is typical housing age, and Vienna's in-town core tends to be older than some of the surrounding newer subdivisions." },
    ] },
  { key: "reston", name: "Reston", county: "Fairfax County", zip: "20190",
    landmarks: "Lake Anne Plaza, Reston Town Center, and the South Lakes area",
    housingNote: "Reston was one of the first planned communities in the country, built starting in 1964 around Lake Anne — a lot of homes in and around the original Lake Anne village, as well as South Lakes, now have windows well past 40-50 years old if they haven't already been replaced once, making Reston one of the areas where we see the oldest original window stock in Northern Virginia.",
    faq: [
      { q: "My home is near Lake Anne — is it likely to still have very old original windows?", a: "It's common. Lake Anne was Reston's original 1960s village center, and a meaningful share of the housing from that era either still has aging original glass or a first-generation replacement that's itself now decades old." },
      { q: "Does Reston Association have rules about window appearance?", a: "Some Reston Association covenants address exterior appearance — glass-only replacement in your existing frame typically keeps the same look, but we're happy to talk through your specific cluster or neighborhood's guidelines." },
      { q: "Do you service South Lakes and Reston Town Center area homes too?", a: "Yes, all of Reston." },
    ] },
  { key: "herndon", name: "Herndon", county: "Fairfax County", zip: "20170",
    seoTitle: "Window Repair in Herndon, VA | Same-Day Glass Fixes",
    seoDescription: "Window repair in Herndon, VA — fix foggy, cloudy glass without replacing the whole window. Licensed, insured, same-day estimates. Call (202) 929-2890.",
    landmarks: "historic downtown Herndon and the neighborhoods along the W&OD Trail",
    housingNote: "Downtown Herndon's historic core has some of the area's older homes, while the surrounding neighborhoods built up through the late 20th century as Dulles-area growth expanded — both segments are reaching typical seal-failure age, just for different reasons.",
    faq: [
      { q: "Do you service homes in historic downtown Herndon?", a: "Yes, downtown Herndon and the surrounding neighborhoods are a regular service area." },
      { q: "Is proximity to Dulles Airport a factor in window wear?", a: "Not something we've seen evidence of — seal failure is driven by age and temperature cycling, not airport proximity or noise." },
      { q: "How fast can you get someone out in Herndon?", a: "Same-day service is often available — call and we'll give you a specific estimate for your location." },
    ] },
  { key: "chantilly", name: "Chantilly", county: "Fairfax County", zip: "20151",
    seoTitle: "Window Repair in Chantilly, VA | Same-Day Glass Fix",
    seoDescription: "Window repair in Chantilly, VA — fix foggy, cloudy glass without replacing the whole window. Licensed, insured, same-day estimates. Call (202) 929-2890.",
    landmarks: "the area near the Smithsonian's Udvar-Hazy Center and Dulles Airport",
    housingNote: "Chantilly's residential neighborhoods largely built up in the 1980s-90s alongside the area's growth near Dulles Airport — original windows from that build-out are now squarely in the typical seal-failure window.",
    faq: [
      { q: "Is Chantilly's housing mostly from a specific era?", a: "Yes, a large share dates to the 1980s-90s, which means a lot of original windows are reaching the same age around the same time." },
      { q: "Do you serve areas near the Udvar-Hazy Center?", a: "Yes, that general area is within our regular Chantilly service area." },
      { q: "Does airport-adjacent construction mean different window types?", a: "Not typically for standard residential construction — most Chantilly homes have conventional double-pane insulated glass units like the rest of the region." },
    ] },
  { key: "centreville", name: "Centreville", county: "Fairfax County", zip: "20120",
    landmarks: "the Route 29 corridor, Braddock Road, and the Centreville Historic District",
    housingNote: "Most of residential Centreville was built during the rapid 1980s-90s growth along Route 29, putting a large share of original windows at or past the typical 20-30 year seal-failure mark, while the small historic district near Braddock Road has its own older, mixed window stock.",
    faq: [
      { q: "Is Centreville's historic district different from the newer subdivisions for this kind of work?", a: "The historic district has older, more varied window sizes we measure individually; the newer subdivisions built in the 80s-90s tend to have more standardized builder-grade windows now reaching seal-failure age." },
      { q: "Do you serve areas along Route 29 and Braddock Road?", a: "Yes, both are within our regular Centreville service area." },
      { q: "My neighbors are also seeing foggy windows around the same time — is that normal?", a: "Very common — if a neighborhood was built out in the same few years, as most of 1980s-90s Centreville was, original windows tend to hit seal-failure age around the same time across the block." },
    ] },
  { key: "ashburn", name: "Ashburn", county: "Loudoun County", zip: "20147",
    seoTitle: "Window Repair in Ashburn, VA | Same-Day Glass Fixes",
    seoDescription: "Window repair in Ashburn, VA — fix foggy, cloudy glass without replacing the whole window. Licensed, insured, same-day estimates. Call (202) 929-2890.",
    landmarks: "Broadlands, Brambleton, and the Loudoun County tech corridor sometimes called 'Data Center Alley'",
    housingNote: "Ashburn's residential growth — including planned communities like Broadlands and Brambleton — happened mostly from the mid-1990s through the 2010s as Loudoun's tech corridor expanded, so most of the windows we service here are newer builder-grade units rather than the much older original glass common in closer-in Fairfax County neighborhoods.",
    faq: [
      { q: "My house in Ashburn is relatively new — can windows really be failing already?", a: "Yes, especially if the original builder-grade glass was a lower-tier option; seal failure can start within the first 10-15 years on some units, not just after 20-30." },
      { q: "Do you service Broadlands and Brambleton specifically?", a: "Yes, both are regular service areas for us in Ashburn." },
      { q: "Does Ashburn's HOA structure affect window replacement?", a: "Many Ashburn communities have HOA guidelines on exterior appearance; glass-only replacement in your existing frame typically preserves the approved look, but we can discuss your specific community if needed." },
    ] },
  { key: "leesburg", name: "Leesburg", county: "Loudoun County", zip: "20175",
    seoTitle: "Window Repair in Leesburg, VA | Same-Day Glass Fix",
    seoDescription: "Window repair in Leesburg, VA — fix foggy, cloudy glass without replacing the whole window. Licensed, insured, same-day estimates. Call (202) 929-2890.",
    landmarks: "historic downtown Leesburg and the newer residential development surrounding it",
    housingNote: "Like Manassas, Leesburg has two distinct housing stories — an historic downtown core with older homes, often already on a first or second generation of replacement windows, ringed by newer subdivisions built from the 1990s onward as Loudoun County grew.",
    faq: [
      { q: "Does historic downtown Leesburg have rules about window appearance?", a: "Some historic-district guidelines address exterior window appearance; replacing just the glass unit in your existing frame typically keeps the approved look, but we can review your specific property." },
      { q: "Is newer Leesburg construction less likely to have foggy windows?", a: "Less likely than the historic core, but not immune — builder-grade glass installed in the 1990s-2000s is now old enough to start showing seal failure too." },
      { q: "Do you serve all of Leesburg or just the historic downtown?", a: "All of Leesburg, both the historic core and the surrounding newer neighborhoods." },
    ] },
  { key: "sterling", name: "Sterling", county: "Loudoun County", zip: "20164",
    seoTitle: "Window Repair in Sterling, VA | Same-Day Glass Fix",
    seoDescription: "Window repair in Sterling, VA — fix foggy, cloudy glass without replacing the whole window. Licensed, insured, same-day estimates. Call (202) 929-2890.",
    landmarks: "the Cascades, Countryside, and Potomac Falls communities, and the area near Dulles Town Center",
    housingNote: "Sterling homes near Cascades and Countryside were largely built in the 1980s-90s as Loudoun County's tech corridor grew up around Dulles — a lot of original double-pane seals from that build-out are now at or past typical failure age, including many townhomes near Dulles Town Center with original builder-grade glass.",
    faq: [
      { q: "Is foggy glass common in Sterling specifically, or is my house unusual?", a: "It's extremely common here — Sterling's housing boom years (mostly late 1980s through the 1990s) mean a large share of the area's original windows are now at or past typical seal-failure age at the same time." },
      { q: "Do you work on homes near Dulles Town Center, Cascades, or Countryside?", a: "Yes, these are some of our most-serviced Sterling neighborhoods." },
      { q: "Will airport noise or vibration near Dulles make this worse?", a: "Not something we've seen evidence of — seal failure is driven by age and temperature cycling, not proximity to the airport." },
    ] },
  { key: "manassas", name: "Manassas", county: "Prince William County", zip: "20110",
    landmarks: "Old Town Manassas near the Manassas Museum, and the Signal Hill and Yorkshire neighborhoods",
    housingNote: "Manassas has two very different housing stories that end up with the same foggy-window problem: near Old Town Manassas and the Manassas Museum, many homes are decades older with windows already replaced at least once, while newer developments around Signal Hill, Yorkshire, and Wellington have original builder windows from the 1990s-2000s hitting the same age wall.",
    faq: [
      { q: "I'm near Old Town Manassas and my windows were already replaced once — why are they foggy again?", a: "Replacement windows from the 1990s-2000s have the same type of sealed glass unit as original windows, and that seal has the same lifespan regardless of when it was installed. A second glass-only replacement is still usually cheaper than full window replacement." },
      { q: "Do you service Signal Hill and Yorkshire?", a: "Yes — these are common service areas for us in Manassas." },
      { q: "Does the Manassas National Battlefield area have different window styles I should know about?", a: "Not materially for glass repair — historic-adjacent homes sometimes have custom window sizes, which we account for when measuring." },
    ] },
];

// Sitewide LocalBusiness entity, injected once at the App root (see useJsonLd
// call in App()) so it's on every route regardless of what other schema that
// route adds. Service-area business -- no streetAddress until a real one is
// supplied. openingHours and sameAs (Google Business Profile, Yelp, Facebook)
// are deliberately omitted rather than filled with placeholder text: an
// invented value in live structured data is worse than an absent optional
// property. See PR description for these as TODOs.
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

const FOGGY_FAQS = [
  {
    q: "Why do windows become foggy?",
    a: "Foggy windows are caused by a failed window seal. Modern double and triple pane windows have an insulated glass unit (IGU) filled with argon or krypton gas between the panes. When the seal around the IGU breaks down — due to age, temperature cycling, or moisture — outside air and humidity gets inside the unit. This causes condensation, cloudiness, and that characteristic foggy appearance between the panes. The glass itself is usually fine; it's the seal that has failed."
  },
  {
    q: "Can a broken window seal be repaired?",
    a: "The seal itself cannot be repaired — once it fails, the integrity of the insulated glass unit is compromised. However, you do NOT need to replace the entire window. In most cases, we can replace only the insulated glass unit (IGU) — the glass portion — while keeping your existing window frame. This saves homeowners hundreds or even thousands of dollars compared to full window replacement."
  },
  {
    q: "Do I need a new window or just new glass?",
    a: "Most homeowners with foggy windows only need new glass, not a new window. If your window frame is in good condition — no rotting, warping, or broken hardware — we can simply replace the insulated glass unit inside the existing frame. This is faster, less disruptive, and significantly less expensive. We'll inspect your windows and give you an honest recommendation."
  },
  {
    q: "How much does foggy glass replacement cost?",
    a: "Replacing an insulated glass unit (IGU) in Northern Virginia typically costs $150–$400 per window depending on size, glass type, and accessibility. This is dramatically less expensive than full window replacement, which can run $500–$1,500+ per window installed. Most foggy window repair jobs can be completed in a single visit with same-day service available."
  },
  {
    q: "What causes condensation between window panes?",
    a: "Condensation between window panes is caused by seal failure. When the hermetic seal around the insulated glass unit breaks, outside humid air enters the space between the glass panes. When temperatures change, that moisture condenses on the interior glass surfaces, creating the foggy, wet appearance. This is 100% a seal failure issue — it cannot be cleaned away because the moisture is inside the sealed unit."
  },
  {
    q: "How long does insulated glass replacement take?",
    a: "Most IGU replacements take 1–2 hours per window once the new glass arrives. We measure your windows during an initial visit, order custom-cut insulated glass units, and return to install them — typically within 3–7 business days. For common standard sizes, we may have glass in stock for same-day service."
  },
  {
    q: "Is replacing the glass cheaper than replacing the whole window?",
    a: "Yes — significantly. Replacing just the insulated glass unit can cost 60–80% less than full window replacement. A typical IGU replacement runs $150–$400, while a full window replacement (frame, glass, installation) often costs $500–$1,500 per window. As long as your frames are structurally sound, glass-only replacement is almost always the smarter choice."
  },
  {
    q: "Does new glass improve energy efficiency?",
    a: "Absolutely. When we replace your foggy IGU, we install new double or triple pane glass filled with argon gas and optionally upgraded to Low-E glass coating. Low-E glass reflects heat and UV rays, reducing your heating and cooling costs. Many homeowners notice measurable improvement in their energy bills after replacing failed foggy windows with new insulated glass units."
  },
];

const SHOWER_SERVICES = [
  { key: "frameless-shower", name: "Frameless Shower Doors", desc: "Custom frameless shower door design, fabrication, and installation for Northern Virginia bathrooms." },
  { key: "shower-enclosures", name: "Shower Enclosures", desc: "Semi-frameless and framed shower enclosure installation and repair." },
  { key: "shower-door-repair", name: "Shower Door Repair", desc: "Repair of broken hinges, handles, seals, and tracks on existing shower door systems." },
];

const ALL_SERVICES = [...COMMERCIAL_SERVICES, ...RESIDENTIAL_SERVICES, ...SHOWER_SERVICES];

const BLOG_POSTS = [
  {
    key: "how-to-choose", title: "How to Choose a Commercial Glass Repair Company in Northern Virginia", date: "May 15, 2025", cat: "Tips",
    excerpt: "Five things to check before you hire a commercial glass repair company — licensing, response time, materials, and how estimates should actually work.",
    related: ["storefront-glass", "emergency-boardup"],
    sections: [
      { heading: "Start With Licensing and Insurance", body: "Any contractor working on your storefront should be able to show proof of liability insurance and, where required, a state contractor license without hesitation. This matters more for glass work than most trades — a botched storefront installation can leave a building exposed to weather, theft, or code violations until it's redone. If a company is reluctant to provide documentation, treat that as a red flag, not an oversight." },
      { heading: "Response Time Matters More Than Price Alone", body: "For a commercial property, a broken storefront isn't just an inconvenience — it's a security and liability problem. Ask any prospective glass repair company directly: how fast can you get someone on-site for an emergency, and how fast for a routine repair? A company that can't give you a straight answer probably can't give you a fast one either." },
      { heading: "Ask What Brands and Glass Types They Actually Work With", body: "Commercial door hardware isn't one-size-fits-all — closers, pivots, and continuous hinges come from a handful of major manufacturers, and not every glass company stocks parts for all of them. The same goes for glass itself: tempered, laminated, and insulated glass units each have different lead times and installation requirements. A company that can speak specifically about what your building needs, rather than giving generic answers, is usually the more experienced one." },
      { heading: "Get a Written, Itemized Estimate", body: "A verbal ballpark isn't the same as a written estimate that breaks out materials, labor, and any rush or after-hours fees. Written estimates protect both sides and make it easy to compare quotes apples-to-apples if you're getting more than one." },
    ],
  },
  {
    key: "emergency-boardup-guide", title: "What to Do After Storefront Break-In: Emergency Board-Up Guide", date: "April 28, 2025", cat: "Emergency",
    excerpt: "The right order of operations after a break-in or storefront damage — secure the opening first, document for insurance, then schedule permanent glass replacement.",
    related: ["emergency-boardup", "storefront-glass"],
    sections: [
      { heading: "Secure the Property First", body: "Before anything else, the broken opening needs to be covered — that's what board-up service is for. It's a temporary, weathertight barrier (typically plywood, sometimes with security features) that protects the interior from weather, theft, and further damage until permanent glass can be fabricated and installed. This should happen within hours, not days, especially overnight or over a weekend." },
      { heading: "Document the Damage Before Cleanup", body: "Photograph the broken glass, the point of entry, and any interior damage before anything is cleaned up or boarded over, if it's safe to do so. This documentation is what your insurance adjuster will want to see, and it's much harder to reconstruct after the fact." },
      { heading: "What a Professional Board-Up Service Actually Does", body: "A proper board-up isn't just nailing plywood over a hole. It should be measured and fitted to the specific opening, secured in a way that can't easily be pried off, and installed without causing additional damage to the frame — since that frame usually needs to hold the permanent replacement glass later." },
      { heading: "Scheduling the Permanent Repair", body: "Once the property is secure, the next step is measuring for permanent replacement glass — tempered or laminated safety glass, depending on the opening and local code. Custom-cut commercial glass typically takes a few days to arrive, which is exactly why board-up exists as a bridge, not a fix." },
    ],
  },
  {
    key: "frameless-shower-cost", title: "How Much Does a Frameless Shower Door Cost in Virginia?", date: "April 10, 2025", cat: "Pricing",
    excerpt: "What actually drives frameless shower door pricing — glass thickness, hardware finish, custom sizing, and how framed and semi-frameless options compare.",
    related: ["frameless-shower", "shower-enclosures"],
    sections: [
      { heading: "Frameless, Semi-Frameless, or Framed", body: "The biggest cost driver is which style you choose. Framed doors are the least expensive since they use thinner glass supported by an aluminum frame. Semi-frameless splits the difference. Fully frameless doors use thick tempered glass (typically 3/8\" to 1/2\") with minimal hardware to hold everything in place, which is both more expensive in materials and more demanding to install correctly." },
      { heading: "Glass Thickness and Hardware Finish", body: "Thicker glass costs more, and it's not optional for frameless doors — the glass itself has to provide the structural rigidity that a frame would otherwise supply. Hardware finish (chrome, brushed nickel, matte black, brass) also affects price, along with whether you're choosing standard hinges and handles or a more custom hardware package." },
      { heading: "Custom Sizing Adds Cost — But It's Usually Necessary", body: "Very few showers are perfectly standard dimensions, especially in older homes. Frameless glass is typically custom-measured and cut for your specific opening rather than ordered off a shelf, which is part of why it costs more than a prefabricated framed unit — but it's also why it fits and seals properly." },
      { heading: "Getting an Accurate Quote", body: "Because so much depends on your specific bathroom — shower size, tile condition, whether it's a new installation or a replacement — the most reliable way to get a real number is an in-person measurement and quote rather than a phone estimate." },
    ],
  },
  {
    key: "storefront-glass-types", title: "Tempered vs Laminated Glass: What's Right for Your Storefront?", date: "March 22, 2025", cat: "Education",
    excerpt: "Tempered and laminated glass fail differently and serve different purposes in a storefront — here's how to think about which one your opening needs.",
    related: ["tempered-glass", "laminated-safety-glass", "storefront-glass"],
    sections: [
      { heading: "How Tempered Glass Works", body: "Tempered glass is heat-treated to be roughly four times stronger than standard annealed glass. When it does break, it shatters into small, relatively blunt pieces rather than sharp shards — which is why building codes require it in most storefront and low-height glazing applications. It's the standard choice for straightforward storefront replacement." },
      { heading: "How Laminated Glass Works", body: "Laminated glass is two (or more) layers of glass bonded around an interlayer, usually PVB. When it breaks, the pieces tend to stay adhered to the interlayer instead of falling out — which is why it's often chosen for security-sensitive storefronts, sound-control applications, or openings where you want the glass to stay in place even if it's compromised." },
      { heading: "Code Requirements Aren't Optional", body: "Most jurisdictions require safety glazing — tempered or laminated — in doors, sidelites, and glass within a certain height of the floor. Which specific type is required depends on the application and local code, so this is worth confirming with your contractor or local building department rather than assuming." },
      { heading: "Which One Fits Your Storefront", body: "For a standard storefront replacement with no unusual security or noise concerns, tempered glass is typically the more cost-effective, faster-to-source choice. If you're dealing with a high-crime area, a street-level opening you want more break-resistant, or a noise-sensitive space, laminated glass is worth the conversation." },
    ],
  },
  {
    key: "maintain-commercial-doors", title: "5 Ways to Extend the Life of Your Commercial Glass Doors", date: "March 5, 2025", cat: "Maintenance",
    excerpt: "Commercial door closers, hinges, and tracks wear out from daily traffic — a few basic maintenance habits catch small problems before they become full replacements.",
    related: ["door-closers", "commercial-door", "continuous-hinges"],
    sections: [
      { heading: "1. Keep Door Closers Adjusted", body: "A door closer that slams, doesn't fully latch, or swings too fast isn't just annoying — it's putting repeated stress on the glass and frame with every open-and-close cycle. Closers can usually be re-adjusted rather than replaced if caught early." },
      { heading: "2. Check Hinges and Pivots Regularly", body: "High-traffic commercial doors put a lot of load on hinges or continuous (piano) hinges. Listen for squeaking, watch for a door that's started to sag or drag on the threshold, and address it before the misalignment starts stressing the glass itself." },
      { heading: "3. Clean Tracks and Hardware", body: "Grit and debris in door tracks and hardware accelerate wear on rollers, closers, and locking mechanisms. Regular cleaning is inexpensive insurance against hardware failures." },
      { heading: "4. Don't Ignore Small Chips or Cracks", body: "A small chip near the edge of a tempered glass panel can, in some cases, be the starting point for a spontaneous break later, especially with temperature swings. Small damage is far cheaper to address — or monitor properly — than a full panel replacement after it's spread." },
      { heading: "5. Schedule a Preventive Inspection", body: "For businesses with heavy foot traffic, an annual check of door hardware, seals, and glass condition catches problems while they're still minor repairs instead of emergency replacements." },
    ],
  },
  {
    key: "nova-glass-laws", title: "Virginia Commercial Building Glass Code: What Business Owners Need to Know", date: "Feb 18, 2025", cat: "Legal",
    excerpt: "A plain-language overview of why commercial glazing code exists and what to ask your contractor — not a substitute for checking with your local building department.",
    related: ["tempered-glass", "laminated-safety-glass"],
    sections: [
      { heading: "Why Glazing Code Exists", body: "Building codes regulate what type of glass can go where in a commercial building — mainly to prevent injuries from broken glass in doors, low windows, and other high-contact areas. These requirements generally trace back to nationally adopted model codes, applied and enforced locally, which is why specifics can vary by jurisdiction." },
      { heading: "Where Safety Glazing Is Typically Required", body: "In general, glass in and near doors, glass close to the floor, and glass in other 'hazardous locations' as defined by code needs to be safety glazing — tempered or laminated — rather than standard annealed glass. The exact thresholds and definitions are set by the code edition your locality has adopted." },
      { heading: "This Isn't Legal Advice — Verify Locally", body: "Code requirements and how they're enforced can differ between jurisdictions and change over time. This article is a general, plain-language overview, not a substitute for confirming requirements with your local building department or a licensed contractor for your specific project." },
      { heading: "Working With a Contractor Who Handles This Correctly", body: "A glass repair company that regularly does commercial work should be able to tell you, for your specific opening, whether safety glazing is required and can pull permits when needed. That's worth asking about directly before work begins, not after." },
    ],
  },
];

const css = `
  *{box-sizing:border-box;margin:0;padding:0;}
  html,body{overflow-x:hidden;width:100%;max-width:100%;}
  body{font-family:'Barlow',sans-serif;background:#fff;color:#2D3748;}
  a{text-decoration:none;cursor:pointer;color:inherit;}

  /* TOP BAR */
  .topbar{background:#0F4C81;color:#fff;font-size:11px;font-weight:600;display:flex;justify-content:center;align-items:center;padding:5px 16px;text-align:center;gap:12px;flex-wrap:wrap;}
  .topbar span{display:flex;align-items:center;gap:4px;}
  .emergency-bar{background:#C0392B;color:#fff;text-align:center;padding:9px 16px;font-size:13px;font-weight:700;line-height:1.5;}
  .emergency-bar a{color:#FFD700;text-decoration:underline;white-space:nowrap;}

  /* HEADER */
  .header{background:#fff;border-bottom:2px solid #e8ecf0;position:sticky;top:0;z-index:1000;box-shadow:0 2px 12px rgba(0,0,0,0.08);}
  .header-inner{max-width:1200px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;padding:10px 16px;gap:10px;}
  .logo{display:flex;flex-direction:column;line-height:1.1;cursor:pointer;min-width:0;flex:1;}
  .logo-main{font-family:'Barlow Condensed',sans-serif;font-size:18px;font-weight:800;color:#0F4C81;text-transform:uppercase;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%;}
  .logo-sub{font-size:9px;font-weight:700;color:#C0392B;letter-spacing:1px;text-transform:uppercase;}

  /* DESKTOP NAV */
  .nav-desktop{display:flex;align-items:center;gap:2px;}
  .nav-item{font-size:13px;font-weight:600;color:#2D3748;padding:7px 10px;border-radius:4px;cursor:pointer;transition:all 0.2s;white-space:nowrap;}
  .nav-item:hover,.nav-item.active{background:#0F4C81;color:#fff;}
  .nav-dropdown{position:relative;}
  .nav-dropdown:hover .dropdown-menu{display:block;}
  .dropdown-menu{display:none;position:absolute;top:100%;left:0;background:#fff;border:1px solid #e0e0e0;border-radius:6px;box-shadow:0 8px 30px rgba(0,0,0,0.15);min-width:240px;z-index:2000;padding:8px 0;}
  .dropdown-section{padding:6px 16px 2px;font-size:10px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:1px;}
  .dropdown-item{display:block;padding:8px 16px;font-size:13px;color:#333;font-weight:500;cursor:pointer;transition:background 0.15s;}
  .dropdown-item:hover{background:#F0F7FF;color:#0F4C81;}
  .header-phone{text-align:right;flex-shrink:0;}
  .header-phone a{font-family:'Barlow Condensed',sans-serif;font-size:20px;font-weight:800;color:#0F4C81;display:block;white-space:nowrap;}
  .header-phone span{font-size:10px;color:#666;font-weight:600;}

  /* MOBILE HAMBURGER */
  .hamburger{display:none;flex-direction:column;gap:5px;cursor:pointer;padding:6px;background:none;border:none;flex-shrink:0;}
  .hamburger span{display:block;width:22px;height:2px;background:#0F4C81;border-radius:2px;}
  .mob-call-btn{display:none;background:#C0392B;color:#fff;font-family:'Barlow Condensed',sans-serif;font-size:13px;font-weight:800;padding:8px 12px;border-radius:4px;white-space:nowrap;border:none;cursor:pointer;flex-shrink:0;text-decoration:none;}

  /* MOBILE FULL-SCREEN MENU */
  .mob-menu{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:#fff;z-index:9999;overflow-y:auto;}
  .mob-menu.open{display:block;}
  .mob-menu-hdr{display:flex;justify-content:space-between;align-items:center;padding:14px 16px;background:#0F4C81;color:#fff;}
  .mob-menu-logo{font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:800;text-transform:uppercase;}
  .mob-close{background:none;border:none;color:#fff;font-size:28px;cursor:pointer;line-height:1;padding:0;}
  .mob-cta{background:#C0392B;padding:16px;text-align:center;}
  .mob-cta a{font-family:'Barlow Condensed',sans-serif;font-size:26px;font-weight:900;color:#FFD700;display:block;}
  .mob-cta span{font-size:12px;color:rgba(255,255,255,0.8);}
  .mob-sec{padding:14px 16px;}
  .mob-sec-title{font-size:10px;font-weight:700;color:#aaa;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:8px;padding-bottom:5px;border-bottom:1px solid #eee;}
  .mob-lnk{display:flex;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid #f2f2f2;font-size:15px;font-weight:600;color:#222;cursor:pointer;}
  .mob-sub{display:block;padding:9px 10px;font-size:13px;color:#444;cursor:pointer;border-bottom:1px solid #f8f8f8;}
  .mob-sub:hover{background:#f0f7ff;color:#0F4C81;}
  .mob-divider{height:7px;background:#f5f5f5;}

  /* STICKY CALL BAR - mobile only */
  .sticky-call{display:none;position:fixed;bottom:0;left:0;right:0;z-index:998;background:#0F4C81;color:#fff;text-align:center;padding:13px 16px;font-family:'Barlow Condensed',sans-serif;font-size:19px;font-weight:900;box-shadow:0 -3px 16px rgba(0,0,0,0.25);}
  .sticky-call a{color:#FFD700;}
  .sticky-call-split{display:none;align-items:stretch;gap:10px;padding:10px 12px;text-align:center;}
  .sticky-call-split a{flex:1;color:#fff;background:rgba(255,255,255,0.12);border-radius:6px;padding:8px 6px;font-size:16px;}
  .sticky-call-split a:first-child{background:#FFD700;color:#0F4C81;}

  /* HERO */
  .hero{background:linear-gradient(135deg,#0F4C81 0%,#1a3a5c 60%,#0a2a45 100%);color:#fff;padding:70px 20px;position:relative;overflow:hidden;}
  .hero::before{content:'';position:absolute;top:0;right:0;width:40%;height:100%;background:rgba(255,255,255,0.03);clip-path:polygon(20% 0,100% 0,100% 100%,0% 100%);}
  .hero-badge{display:inline-flex;align-items:center;gap:6px;background:rgba(255,215,0,0.15);border:1px solid rgba(255,215,0,0.4);color:#FFD700;font-size:11px;font-weight:700;letter-spacing:1.5px;padding:6px 14px;border-radius:20px;margin-bottom:20px;text-transform:uppercase;}
  .hero h1{font-family:'Barlow Condensed',sans-serif;font-size:clamp(36px,6vw,64px);font-weight:900;line-height:1.05;text-transform:uppercase;margin-bottom:20px;}
  .hero h1 span{color:#FFD700;}
  .hero p{font-size:16px;line-height:1.7;color:rgba(255,255,255,0.85);max-width:580px;margin-bottom:30px;}
  .hero-btns{display:flex;gap:14px;flex-wrap:wrap;}
  .btn-primary{background:#FFD700;color:#0F4C81;font-family:'Barlow Condensed',sans-serif;font-size:16px;font-weight:800;text-transform:uppercase;padding:14px 28px;border-radius:4px;cursor:pointer;display:inline-flex;align-items:center;gap:8px;border:none;transition:all 0.2s;}
  .btn-primary:hover{background:#FFC200;transform:translateY(-1px);box-shadow:0 6px 20px rgba(255,215,0,0.4);}
  .btn-secondary{background:transparent;color:#fff;border:2px solid rgba(255,255,255,0.5);font-family:'Barlow Condensed',sans-serif;font-size:16px;font-weight:700;text-transform:uppercase;padding:12px 26px;border-radius:4px;cursor:pointer;display:inline-flex;align-items:center;gap:8px;transition:all 0.2s;}
  .btn-secondary:hover{border-color:#fff;background:rgba(255,255,255,0.1);}
  .hero-stats{display:flex;gap:30px;margin-top:40px;padding-top:30px;border-top:1px solid rgba(255,255,255,0.15);flex-wrap:wrap;}
  .hero-stat{display:flex;flex-direction:column;}
  .hero-stat strong{font-family:'Barlow Condensed',sans-serif;font-size:32px;font-weight:900;color:#FFD700;line-height:1;}
  .hero-stat span{font-size:12px;color:rgba(255,255,255,0.7);font-weight:600;margin-top:2px;}

  /* TRUST BAR */
  .trust-bar{background:#1a2332;color:#fff;padding:16px 20px;}
  .trust-inner{max-width:1200px;margin:0 auto;display:flex;justify-content:space-around;align-items:center;flex-wrap:wrap;gap:12px;}
  .trust-item{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;}
  .trust-item span:first-child{font-size:18px;}

  /* SECTIONS */
  .section{padding:60px 20px;}
  .section-alt{background:#F7F9FC;}
  .container{max-width:1200px;margin:0 auto;}
  .section-title{font-family:'Barlow Condensed',sans-serif;font-size:clamp(26px,4vw,38px);font-weight:900;color:#0F4C81;text-transform:uppercase;margin-bottom:8px;}
  .section-sub{font-size:15px;color:#666;margin-bottom:36px;max-width:600px;line-height:1.6;}

  /* SERVICES GRID */
  .services-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:20px;}
  .service-card{background:#fff;border:1px solid #e8ecf0;border-radius:8px;padding:24px;cursor:pointer;transition:all 0.2s;position:relative;overflow:hidden;}
  .service-card::before{content:'';position:absolute;top:0;left:0;width:3px;height:100%;background:#0F4C81;}
  .service-card:hover{box-shadow:0 8px 30px rgba(15,76,129,0.15);transform:translateY(-3px);border-color:#1E88E5;}
  .service-card:hover::before{background:#FFD700;}
  .service-icon{font-size:28px;margin-bottom:12px;}
  .service-card h3{font-family:'Barlow Condensed',sans-serif;font-size:18px;font-weight:800;color:#0F4C81;text-transform:uppercase;margin-bottom:8px;}
  .service-card p{font-size:13px;color:#666;line-height:1.6;}
  .service-card-link{display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:700;color:#1E88E5;margin-top:12px;text-transform:uppercase;letter-spacing:0.5px;}

  /* PHOTO GRID */
  .photo-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;}
  .photo-grid-hero{display:grid;grid-template-columns:2fr 1fr 1fr;grid-template-rows:200px 200px;gap:12px;}
  .photo-box{border-radius:8px;overflow:hidden;position:relative;background:#1E3A5F;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px;}
  .photo-box.tall{grid-row:span 2;}
  .photo-box.red-bg{background:#7a1515;}
  .photo-box.green-bg{background:#1a4a2a;}
  .photo-box span{font-size:10px;color:rgba(255,255,255,0.7);text-align:center;padding:8px;line-height:1.3;}
  .photo-box .cam{font-size:32px;opacity:0.5;}

  /* AREAS GRID */
  .areas-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;}
  .area-card{background:#fff;border:1px solid #dde4ed;border-radius:6px;padding:14px 16px;cursor:pointer;transition:all 0.2s;display:flex;flex-direction:column;gap:3px;}
  .area-card:hover{background:#0F4C81;color:#fff;border-color:#0F4C81;transform:translateY(-1px);}
  .area-card h4{font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:800;text-transform:uppercase;}
  .area-card span{font-size:11px;color:#888;}
  .area-card:hover span{color:rgba(255,255,255,0.7);}

  /* BLOG */
  .blog-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:24px;}
  .blog-card{background:#fff;border:1px solid #e8ecf0;border-radius:8px;overflow:hidden;cursor:pointer;transition:all 0.2s;}
  .blog-card:hover{box-shadow:0 8px 24px rgba(0,0,0,0.1);transform:translateY(-2px);}
  .blog-img{height:160px;background:#1E3A5F;display:flex;align-items:center;justify-content:center;font-size:40px;}
  .blog-content{padding:20px;}
  .blog-cat{font-size:10px;font-weight:700;color:#1E88E5;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px;}
  .blog-card h3{font-family:'Barlow Condensed',sans-serif;font-size:18px;font-weight:800;color:#0F4C81;line-height:1.2;margin-bottom:8px;}
  .blog-date{font-size:11px;color:#999;}

  /* CTA */
  .cta-section{background:linear-gradient(135deg,#0F4C81,#1a3a5c);color:#fff;padding:60px 20px;text-align:center;}
  .cta-section h2{font-family:'Barlow Condensed',sans-serif;font-size:clamp(28px,4vw,44px);font-weight:900;text-transform:uppercase;margin-bottom:12px;}
  .cta-section p{color:rgba(255,255,255,0.8);font-size:15px;margin-bottom:28px;}
  .cta-btns{display:flex;gap:16px;justify-content:center;flex-wrap:wrap;}

  /* PAGE HERO */
  .page-hero{background:linear-gradient(135deg,#0F4C81,#1a3a5c);color:#fff;padding:50px 20px;}
  .breadcrumb{font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:12px;}
  .breadcrumb span{color:rgba(255,255,255,0.4);margin:0 6px;}
  .breadcrumb a:hover{color:#fff;text-decoration:underline;}
  .page-hero h1{font-family:'Barlow Condensed',sans-serif;font-size:clamp(28px,5vw,48px);font-weight:900;text-transform:uppercase;margin-bottom:12px;}
  .page-hero p{color:rgba(255,255,255,0.85);font-size:15px;max-width:600px;line-height:1.6;}

  /* SERVICE PAGE */
  .service-content{display:grid;grid-template-columns:1fr 340px;gap:40px;align-items:start;}
  .service-body h2{font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:800;color:#0F4C81;text-transform:uppercase;margin:24px 0 10px;}
  .service-body p{font-size:14px;line-height:1.8;color:#444;margin-bottom:16px;}
  .service-body ul{margin:0 0 16px 20px;}
  .service-body li{font-size:14px;line-height:1.8;color:#444;}
  .sidebar{position:sticky;top:80px;}
  .sidebar-card{background:#0F4C81;color:#fff;border-radius:8px;padding:24px;margin-bottom:16px;}
  .sidebar-card h3{font-family:'Barlow Condensed',sans-serif;font-size:20px;font-weight:800;text-transform:uppercase;margin-bottom:12px;}
  .sidebar-card .ph-big{font-family:'Barlow Condensed',sans-serif;font-size:28px;font-weight:900;color:#FFD700;display:block;margin-bottom:4px;}
  .sidebar-list{list-style:none;display:flex;flex-direction:column;gap:6px;}
  .sidebar-list li{font-size:13px;display:flex;align-items:center;gap:6px;}
  .sidebar-list li::before{content:'✓';color:#FFD700;font-weight:700;}

  /* GENERATED SEO PAGE TEMPLATE — hero image, glance strip, why-choose cards, FAQ cards, mid CTA */
  .gen-hero-image{width:100%;height:280px;overflow:hidden;background:#1E3A5F;}
  .gen-hero-image img{width:100%;height:100%;object-fit:cover;display:block;}
  .glance-strip{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:28px;}
  .glance-card{background:#F0F7FF;border:1px solid #c5dff8;border-radius:8px;padding:12px 10px;text-align:center;font-size:12px;font-weight:700;color:#0F4C81;display:flex;flex-direction:column;align-items:center;gap:4px;line-height:1.3;}
  .glance-card span{font-size:20px;}
  .why-choose-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:16px 0 28px;}
  .why-choose-card{background:#fff;border:1px solid #e8ecf0;border-radius:8px;padding:18px;}
  .why-choose-icon{font-size:26px;display:block;margin-bottom:8px;}
  .why-choose-card h3{font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:800;color:#0F4C81;text-transform:uppercase;margin-bottom:6px;}
  .why-choose-card p{font-size:13px;line-height:1.6;color:#444;margin:0;}
  .faq-list{display:flex;flex-direction:column;gap:10px;margin-bottom:16px;}
  .faq-card{background:#fff;border:1px solid #e8ecf0;border-radius:8px;padding:16px 18px;}
  .faq-card h3{font-size:15px;font-weight:800;color:#0F4C81;margin-bottom:6px;}
  .faq-card p{font-size:14px;line-height:1.7;color:#444;margin:0;}
  .mid-cta{background:linear-gradient(135deg,#0F4C81,#1a3a5c);border-radius:8px;padding:18px 20px;margin:24px 0;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;}
  .mid-cta span{color:#fff;font-size:14px;font-weight:700;}
  .mid-cta a{background:#FFD700;color:#0F4C81;font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:800;text-transform:uppercase;padding:10px 20px;border-radius:4px;white-space:nowrap;}
  .cities-list{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;}
  .cities-list a{background:rgba(255,255,255,0.15);color:#fff;font-size:11px;padding:4px 10px;border-radius:20px;cursor:pointer;transition:background 0.2s;}
  .cities-list a:hover{background:rgba(255,255,255,0.3);}

  /* CITY PAGE */
  .city-services{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;}
  .city-service-item{background:#fff;border:1px solid #e0e8f0;border-radius:6px;padding:16px;cursor:pointer;transition:all 0.2s;}
  .city-service-item:hover{border-color:#0F4C81;background:#F0F7FF;}
  .city-service-item h4{font-family:'Barlow Condensed',sans-serif;font-size:15px;font-weight:800;color:#0F4C81;text-transform:uppercase;margin-bottom:4px;}
  .city-service-item p{font-size:12px;color:#666;line-height:1.5;}

  /* GALLERY */
  .gallery-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:24px;}
  .gtab{padding:8px 18px;border:2px solid #dde4ed;border-radius:4px;font-size:13px;font-weight:700;cursor:pointer;background:#fff;transition:all 0.2s;}
  .gtab.active,.gtab:hover{background:#0F4C81;color:#fff;border-color:#0F4C81;}
  .gallery-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;}
  .gallery-item{aspect-ratio:4/3;background:#1E3A5F;border-radius:6px;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;cursor:pointer;transition:all 0.2s;}
  .gallery-item:hover{transform:scale(1.02);box-shadow:0 8px 24px rgba(0,0,0,0.2);}
  .gallery-item span{font-size:10px;color:rgba(255,255,255,0.6);text-align:center;padding:4px 8px;}

  /* CONTACT */
  .contact-grid{display:grid;grid-template-columns:1fr 1fr;gap:40px;align-items:start;}
  .contact-info h3{font-family:'Barlow Condensed',sans-serif;font-size:22px;font-weight:800;color:#0F4C81;text-transform:uppercase;margin-bottom:16px;}
  .contact-row{display:flex;align-items:flex-start;gap:12px;margin-bottom:16px;}
  .contact-icon{font-size:20px;margin-top:2px;}
  .contact-label{font-size:11px;font-weight:700;color:#888;text-transform:uppercase;letter-spacing:0.5px;}
  .contact-val{font-size:15px;font-weight:600;color:#333;margin-top:2px;}
  .contact-form{background:#F7F9FC;border-radius:8px;padding:28px;}
  .contact-form h3{font-family:'Barlow Condensed',sans-serif;font-size:22px;font-weight:800;color:#0F4C81;text-transform:uppercase;margin-bottom:20px;}
  .form-group{margin-bottom:16px;}
  .form-group label{display:block;font-size:12px;font-weight:700;color:#555;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:6px;}
  .form-group input,.form-group select,.form-group textarea{width:100%;padding:10px 14px;border:1px solid #dde4ed;border-radius:4px;font-size:14px;font-family:'Barlow',sans-serif;background:#fff;transition:border 0.2s;}
  .form-group input:focus,.form-group select:focus,.form-group textarea:focus{outline:none;border-color:#1E88E5;}
  .form-group textarea{height:100px;resize:vertical;}
  .form-submit{width:100%;background:#C0392B;color:#fff;border:none;padding:14px;font-family:'Barlow Condensed',sans-serif;font-size:18px;font-weight:800;text-transform:uppercase;border-radius:4px;cursor:pointer;letter-spacing:0.5px;transition:background 0.2s;}
  .form-submit:hover{background:#a93226;}

  /* FOOTER */
  .footer{background:#1a2332;color:#fff;padding:50px 20px 24px;}
  .footer-grid{display:grid;grid-template-columns:1.5fr 1fr 1fr 1fr;gap:32px;margin-bottom:36px;}
  .footer-logo{font-family:'Barlow Condensed',sans-serif;font-size:20px;font-weight:800;color:#fff;text-transform:uppercase;margin-bottom:12px;}
  .footer-about{font-size:13px;color:rgba(255,255,255,0.6);line-height:1.7;margin-bottom:16px;}
  .footer-phone{font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:800;color:#FFD700;}
  .footer-col h4{font-family:'Barlow Condensed',sans-serif;font-size:14px;font-weight:800;text-transform:uppercase;letter-spacing:1px;color:#FFD700;margin-bottom:14px;}
  .footer-col a{display:block;font-size:12px;color:rgba(255,255,255,0.6);margin-bottom:7px;cursor:pointer;transition:color 0.2s;}
  .footer-col a:hover{color:#fff;}
  .footer-bot{border-top:1px solid rgba(255,255,255,0.1);padding-top:20px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;}
  .footer-bot span{font-size:11px;color:rgba(255,255,255,0.4);}

  /* EMERGENCY BANNER */
  .emerg-section{background:#C0392B;color:#fff;padding:40px 20px;text-align:center;}
  .emerg-section h2{font-family:'Barlow Condensed',sans-serif;font-size:clamp(24px,4vw,38px);font-weight:900;text-transform:uppercase;margin-bottom:8px;}
  .emerg-section p{font-size:14px;color:rgba(255,255,255,0.85);margin-bottom:20px;}


  /* ===== MOBILE ===== */
  @media(max-width:768px){
    .nav-desktop{display:none!important;}
    .header-phone{display:none!important;}
    .topbar{font-size:10px;padding:4px 12px;}
    .hamburger{display:flex!important;}
    .mob-call-btn{display:block!important;}
    .sticky-call{display:block!important;}
    .sticky-call.sticky-call-split{display:flex!important;}
    main{padding-bottom:58px;}

    .header-inner{padding:8px 10px;}
    .logo-main{font-size:12px;white-space:normal;line-height:1.2;}
    .logo-sub{font-size:7px;letter-spacing:0.5px;}
    .logo{max-width:calc(100vw - 140px);}

    .hero{padding:28px 14px 36px;}
    .hero h1{font-size:clamp(26px,8vw,40px);}
    .hero p{font-size:13px;}
    .hero-btns{flex-direction:column;gap:10px;}
    .btn-primary,.btn-secondary{width:100%;justify-content:center;font-size:15px;padding:13px 16px;}
    .hero-stats{gap:14px;}
    .hero-stat strong{font-size:22px;}

    .section{padding:32px 14px;}
    .cta-section{padding:36px 14px;}
    .page-hero{padding:30px 14px;}

    .photo-grid-hero{grid-template-columns:1fr 1fr;grid-template-rows:auto;}
    .photo-box.tall{grid-column:span 2;grid-row:span 1;min-height:140px;}
    .photo-box{min-height:110px;}

    .services-grid{grid-template-columns:1fr!important;}
    .areas-grid{grid-template-columns:repeat(2,1fr);}
    .blog-grid{grid-template-columns:1fr!important;}
    .gallery-grid{grid-template-columns:repeat(2,1fr);}
    .gallery-tabs{gap:4px;}
    .gtab{font-size:11px;padding:6px 10px;}

    .service-content{grid-template-columns:1fr!important;}
    .sidebar{position:static!important;order:2;}
    .service-body{order:1;}

    .contact-grid{grid-template-columns:1fr!important;}
    .contact-form{padding:18px;}

    .city-services{grid-template-columns:1fr!important;}

    .footer-grid{grid-template-columns:1fr 1fr!important;gap:18px;}
    .footer-bot{flex-direction:column;text-align:center;gap:6px;}

    .trust-inner{gap:8px;}
    .trust-item{font-size:11px;}
    .cta-btns{flex-direction:column;align-items:stretch;}
    .cta-btns .btn-primary,.cta-btns .btn-secondary{justify-content:center;}
    .foggy-highlight-grid{grid-template-columns:1fr!important;}
    .foggy-highlight-cols{grid-template-columns:1fr!important;}
    .foggy-city-chips{flex-wrap:wrap;}
    .process-grid{grid-template-columns:1fr!important;}
    .faq-q{font-size:13px!important;}
    .hero::before{display:none;}

    .gen-hero-image{height:170px;}
    .glance-strip{grid-template-columns:repeat(2,1fr);gap:8px;}
    .why-choose-grid{grid-template-columns:1fr;gap:10px;}
    .service-body h2{font-size:20px;margin:20px 0 8px;}
    .service-body p{font-size:14px;line-height:1.75;}
    .mid-cta{flex-direction:column;align-items:stretch;text-align:center;padding:16px;}
    .mid-cta a{width:100%;text-align:center;}
  }
  @media(max-width:400px){
    .logo-main{font-size:12px;}
    .footer-grid{grid-template-columns:1fr!important;}
    .areas-grid{grid-template-columns:1fr 1fr;}
  }
`;

function PhotoBox({ label, className = "", style = {}, src = null }) {
  if (src) {
    return (
      <div className={`photo-box ${className}`} style={{ minHeight: 160, padding: 0, overflow: "hidden", ...style }}>
        <Photo src={src} alt={label} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
      </div>
    );
  }
  return (
    <div className={`photo-box ${className}`} style={{ minHeight: 160, ...style }}>
      <span style={{ fontSize: 32, opacity: 0.5 }}>📷</span>
      <span style={{ fontSize: 10, color: "rgba(255,255,255,0.7)", textAlign: "center", padding: 8, lineHeight: 1.3 }}>{label}</span>
    </div>
  );
}

function Header({ setPage, currentPage }) {
  const [menuOpen, setMenuOpen] = useState(false);
  // Link's `to=` prop already performs navigation; nav() just closes the
  // mobile menu on click (kept name/signature so existing call sites work).
  const nav = () => setMenuOpen(false);

  return (
    <>
      <div className="topbar">
        <span>🕐 Mon–Sat: 7am–7pm | Emergency: 24/7</span>
        <span>📍 Serving Northern Virginia, Washington DC &amp; Maryland</span>
      </div>
      <div className="emergency-bar">
        🚨 24/7 Emergency Board-Up — Call Now: <a href={PHONE_HREF}>{PHONE}</a>
      </div>
      <header className="header">
        <div className="header-inner">
          <Link to="/" className="logo" onClick={() => nav({ type: "home" })}>
            <span className="logo-main">{COMPANY}</span>
            <span className="logo-sub">{TAGLINE}</span>
          </Link>

          {/* DESKTOP NAV */}
          <nav className="nav-desktop">
            <Link to="/" className={`nav-item ${currentPage.type === "home" ? "active" : ""}`} onClick={() => nav({ type: "home" })}>Home</Link>
            <div className="nav-dropdown">
              <span className={`nav-item ${currentPage.type === "service" ? "active" : ""}`}>Services ▾</span>
              <div className="dropdown-menu">
                <div className="dropdown-section">Commercial</div>
                {COMMERCIAL_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`} className="dropdown-item" onClick={() => nav({ type: "service", key: s.key })}>🏢 {s.name}</Link>)}
                <div className="dropdown-section">Residential</div>
                {RESIDENTIAL_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`} className="dropdown-item" onClick={() => nav({ type: "service", key: s.key })}>🏠 {s.name}</Link>)}
                <div className="dropdown-section">Shower Doors</div>
                {SHOWER_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`} className="dropdown-item" onClick={() => nav({ type: "service", key: s.key })}>🚿 {s.name}</Link>)}
                <div className="dropdown-section">Foggy Windows</div>
                <Link to="/foggy-window" className="dropdown-item" style={{ fontWeight: 700, color: "#0F4C81" }} onClick={() => nav({ type: "foggy-window" })}>🌫️ Foggy Window / Broken Seal Repair</Link>
              </div>
            </div>
            <div className="nav-dropdown">
              <span className={`nav-item ${currentPage.type === "foggy-window" || currentPage.type === "foggy-city" ? "active" : ""}`} style={{ color: currentPage.type === "foggy-window" || currentPage.type === "foggy-city" ? undefined : "#0F4C81", fontWeight: 700 }}>🌫️ Foggy Windows ▾</span>
              <div className="dropdown-menu" style={{ minWidth: 260 }}>
                <div className="dropdown-section">Foggy Window Services</div>
                <Link to="/foggy-window" className="dropdown-item" style={{ fontWeight: 700, color: "#0F4C81" }} onClick={() => nav({ type: "foggy-window" })}>🌫️ All Foggy Window Repair</Link>
                <Link to="/service/foggy-window-repair" className="dropdown-item" onClick={() => nav({ type: "service", key: "foggy-window-repair" })}>💧 Foggy Window Repair</Link>
                <Link to="/service/broken-seal-repair" className="dropdown-item" onClick={() => nav({ type: "service", key: "broken-seal-repair" })}>🔧 Broken Seal Repair</Link>
                <Link to="/service/igd-replacement" className="dropdown-item" onClick={() => nav({ type: "service", key: "igd-replacement" })}>🪟 IGU Replacement</Link>
                <Link to="/service/double-pane-replacement" className="dropdown-item" onClick={() => nav({ type: "service", key: "double-pane-replacement" })}>⚡ Double Pane Replacement</Link>
                <Link to="/service/low-e-glass" className="dropdown-item" onClick={() => nav({ type: "service", key: "low-e-glass" })}>🌟 Low-E Glass Upgrade</Link>
                <div className="dropdown-section">Foggy Window — By City</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", padding: "0 8px" }}>
                  {FOGGY_CITIES.map(c => <Link key={c.key} to={`/foggy-city/${c.key}`} className="dropdown-item" onClick={() => nav({ type: "foggy-city", key: c.key })}>{c.name}</Link>)}
                </div>
              </div>
            </div>
            <Link to="/gallery" className={`nav-item ${currentPage.type === "gallery" ? "active" : ""}`} onClick={() => nav({ type: "gallery" })}>Gallery</Link>
            <div className="nav-dropdown">
              <span className={`nav-item ${currentPage.type === "city" ? "active" : ""}`}>Areas ▾</span>
              <div className="dropdown-menu" style={{ minWidth: 280 }}>
                <div className="dropdown-section">Service Areas</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", padding: "0 8px" }}>
                  {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`} className="dropdown-item" onClick={() => nav({ type: "city", key: c.key })}>{c.name}</Link>)}
                </div>
              </div>
            </div>
            <Link to="/blog" className={`nav-item ${currentPage.type === "blog" ? "active" : ""}`} onClick={() => nav({ type: "blog" })}>Blog</Link>
            <Link to="/contact" className={`nav-item ${currentPage.type === "contact" ? "active" : ""}`} onClick={() => nav({ type: "contact" })}>Contact</Link>
          </nav>

          <div className="header-phone">
            <a href={PHONE_HREF}>{PHONE}</a>
            <span>Free Estimates • Fast Response</span>
          </div>

          {/* MOBILE CONTROLS */}
          <a href={PHONE_HREF} className="mob-call-btn">📞 Call Now</a>
          <button className="hamburger" onClick={() => setMenuOpen(true)} aria-label="Open menu">
            <span /><span /><span />
          </button>
        </div>
      </header>

      {/* MOBILE SLIDE-DOWN MENU */}
      <div className={`mob-menu ${menuOpen ? "open" : ""}`}>
        <div className="mob-menu-hdr">
          <span className="mob-menu-logo">Commercial Glass NoVA</span>
          <button className="mob-close" onClick={() => setMenuOpen(false)}>✕</button>
        </div>
        <div className="mob-cta">
          <a href={PHONE_HREF}>{PHONE}</a>
          <span>Free Estimates • 24/7 Emergency</span>
        </div>
        <div className="mob-sec">
          <div className="mob-sec-title">Navigation</div>
          <Link to="/" className="mob-lnk" onClick={() => nav({ type: "home" })}>🏠 Home <span style={{color:"#ccc"}}>›</span></Link>
          <Link to="/gallery" className="mob-lnk" onClick={() => nav({ type: "gallery" })}>📷 Project Gallery <span style={{color:"#ccc"}}>›</span></Link>
          <Link to="/blog" className="mob-lnk" onClick={() => nav({ type: "blog" })}>📰 Blog <span style={{color:"#ccc"}}>›</span></Link>
          <Link to="/contact" className="mob-lnk" onClick={() => nav({ type: "contact" })}>📨 Contact / Free Estimate <span style={{color:"#ccc"}}>›</span></Link>
        </div>
        <div className="mob-divider" />
        <div className="mob-sec">
          <div className="mob-sec-title">Commercial Services</div>
          {COMMERCIAL_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`} className="mob-sub" onClick={() => nav({ type: "service", key: s.key })}>🏢 {s.name}</Link>)}
        </div>
        <div className="mob-divider" />
        <div className="mob-sec">
          <div className="mob-sec-title">Residential &amp; Shower</div>
          {RESIDENTIAL_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`} className="mob-sub" onClick={() => nav({ type: "service", key: s.key })}>🏠 {s.name}</Link>)}
          {SHOWER_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`} className="mob-sub" onClick={() => nav({ type: "service", key: s.key })}>🚿 {s.name}</Link>)}
        </div>
        <div className="mob-divider" />
        <div className="mob-sec">
          <div className="mob-sec-title">🌫️ Foggy Window Repair</div>
          <Link to="/foggy-window" className="mob-sub" style={{ fontWeight: 700, color: "#0F4C81" }} onClick={() => nav({ type: "foggy-window" })}>🌫️ All Foggy Window Services</Link>
          {FOGGY_CITIES.map(c => <Link key={c.key} to={`/foggy-city/${c.key}`} className="mob-sub" onClick={() => nav({ type: "foggy-city", key: c.key })}>📍 {c.name} Foggy Windows</Link>)}
        </div>
        <div className="mob-divider" />
        <div className="mob-sec">
          <div className="mob-sec-title">Service Areas</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 2 }}>
            {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`} className="mob-sub" onClick={() => nav({ type: "city", key: c.key })}>📍 {c.name}</Link>)}
          </div>
        </div>
        <div style={{ height: 48 }} />
      </div>

      {/* STICKY CALL BAR - mobile only */}
      <div className="sticky-call sticky-call-split">
        <a href={PHONE_HREF}>📞 Call {PHONE}</a>
        <Link to="/contact">Free Estimate</Link>
      </div>
    </>
  );
}

function Footer({ setPage }) {
  return (
    <footer className="footer">
      <div className="container">
        <div className="footer-grid">
          <div>
            <div className="footer-logo">{COMPANY}</div>
            <p className="footer-about">Northern Virginia, Washington DC & Maryland's trusted commercial and residential glass repair company. Serving Alexandria, Arlington, Fairfax, Bethesda, DC, and all surrounding areas with fast, professional service.</p>
            <a href={PHONE_HREF} className="footer-phone">{PHONE}</a>
            <p style={{ fontSize: 12, marginTop: 8, color: "rgba(255,255,255,0.5)" }}>📧 commercialglassdmv@gmail.com<br />📍 Serving Northern Virginia, Washington DC &amp; Maryland</p>
            <Link to="/about" style={{ display: "inline-block", marginTop: 8, color: "#FFD700" }}>About Us</Link>
          </div>
          <div className="footer-col">
            <h4>Commercial</h4>
            {COMMERCIAL_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`}>{s.name}</Link>)}
          </div>
          <div className="footer-col">
            <h4>Residential</h4>
            {RESIDENTIAL_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`}>{s.name}</Link>)}
            <h4 style={{ marginTop: 16 }}>Shower Doors</h4>
            {SHOWER_SERVICES.map(s => <Link key={s.key} to={`/service/${s.key}`}>{s.name}</Link>)}
          </div>
          <div className="footer-col" id="service-areas">
            <h4>Service Areas</h4>
            {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`}>{c.name}</Link>)}
            <Link to="/gallery" style={{ marginTop: 8, color: "#FFD700" }}>📷 Project Gallery</Link>
            <h4 style={{ marginTop: 14, color: "#FFD700" }}>🌫️ Foggy Windows</h4>
            <Link to="/foggy-window" style={{ color: "#FFD700" }}>Foggy Window Repair</Link>
            {FOGGY_CITIES.slice(0, 8).map(c => <Link key={c.key} to={`/foggy-city/${c.key}`}>{c.name} Foggy Windows</Link>)}
          </div>
        </div>
        <div className="footer-bot">
          <span>© 2025–2026 Commercial Glass Door &amp; Window Repair Services. All rights reserved.</span>
          <span>Northern Virginia Glass Repair Experts | Licensed &amp; Insured</span>
        </div>
      </div>
    </footer>
  );
}

// Homepage FAQ -- also drives the homepage's FAQPage schema. Pricing
// questions are deliberately left out rather than answered with invented
// numbers (see PR description TODOs).
const FAQ_HOMEPAGE = [
  {
    q: "Do you repair commercial glass doors the same day?",
    a: "Same-day service is available for most requests across Northern Virginia, Washington DC, and Maryland. Call ahead so we can confirm availability and bring the right glass and hardware.",
  },
  {
    q: "Can you replace just the glass in a storefront door?",
    a: "In most cases, yes. We replace only the damaged glass panel rather than the entire door unless the frame or hardware is also compromised.",
  },
  {
    q: "Do you offer 24/7 emergency board-up in DC?",
    a: "Yes. Our emergency board-up service is available 24/7 in Washington DC, as well as Northern Virginia and Maryland, to secure a broken storefront or door until full repair can be completed.",
  },
  {
    q: "Do you work in Maryland?",
    a: "Yes, we serve commercial and residential customers throughout Maryland in addition to Northern Virginia and Washington DC.",
  },
  {
    q: "Can foggy double-pane glass be fixed without replacing the window?",
    a: "Often, yes. Foggy glass is usually a failed seal in the insulated glass unit, not a problem with the window frame — in many cases we can replace just the glass unit instead of the entire window.",
  },
  {
    q: "How do I get a quote?",
    a: `Call us at ${PHONE} or request a free estimate online. We provide a free, no-obligation on-site estimate before any work begins.`,
  },
];

function HomePage({ setPage }) {
  useSEO({
    title: "Commercial Glass Door & Window Repair Services | Northern Virginia, DC & Maryland | (202) 929-2890",
    description: "Commercial glass door & window repair throughout Northern Virginia, Washington DC, and Maryland — storefront glass, commercial doors, emergency board-up, tempered & insulated glass. Licensed, insured, same-day service. Call (202) 929-2890.",
    path: "/",
  });
  useJsonLd([
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: FAQ_HOMEPAGE.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ]);

  return (
    <>
      {/* HERO */}
      <section className="hero">
        <div className="container">
          <div className="hero-badge">⭐ Northern Virginia's #1 Glass Repair Company</div>
          <h1>Commercial Glass Door &amp; <span>Window Repair</span> Services</h1>
          <p>Fast, professional glass repair for commercial storefronts, residential windows, and custom frameless shower doors throughout Northern Virginia, Washington DC, and Maryland. Same-day service available.</p>
          <div className="hero-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 Call (202) 929-2890</a>
            <Link to="/contact" className="btn-secondary">Get Free Estimate →</Link>
          </div>
          <div className="hero-stats">
            <div className="hero-stat"><strong>24/7</strong><span>Emergency Service</span></div>
            <div className="hero-stat"><strong>{CITIES.length}+</strong><span>Cities Served</span></div>
            <div className="hero-stat"><strong>1,200+</strong><span>Jobs Completed</span></div>
            <div className="hero-stat"><strong>Same Day</strong><span>Service Available</span></div>
          </div>
        </div>
      </section>

      {/* TRUST BAR */}
      <div className="trust-bar">
        <div className="trust-inner">
          <div className="trust-item"><span>✅</span><span>Licensed &amp; Insured</span></div>
          <div className="trust-item"><span>⚡</span><span>Same-Day Service</span></div>
          <div className="trust-item"><span>🔧</span><span>All Commercial Brands</span></div>
          <div className="trust-item"><span>📍</span><span>Northern Virginia Local</span></div>
          <div className="trust-item"><span>🆓</span><span>Free Estimates</span></div>
        </div>
      </div>

      {/* PHOTO GRID */}
      <section className="section section-alt">
        <div className="container">
          <div className="section-title">Real Jobs. Real Results.</div>
          <div className="section-sub">Photos from our actual projects across Northern Virginia — storefronts, commercial doors, residential windows, and more.</div>
          <div className="photo-grid-hero">
            <PhotoBox label="Completed storefront glass wall installation" className="tall" style={{ minHeight: "100%" }} src={P.hero1} />
            <PhotoBox label="Full-height commercial glass wall exterior view" src={P.hero2} />
            <PhotoBox label="Emergency board-up — shattered storefront" className="red-bg" src={P.em1} />
            <PhotoBox label="Stainless steel commercial door" src={P.sf8} />
            <PhotoBox label="Technician installing glass at Target" src={P.act1} />
          </div>
          <div style={{ textAlign: "center", marginTop: 20 }}>
            <Link to="/gallery" className="btn-primary" style={{ background: "#0F4C81", color: "#fff" }}>📷 View Full Gallery</Link>
          </div>
        </div>
      </section>

      {/* COMMERCIAL SERVICES */}
      <section className="section" id="commercial-glass-services">
        <div className="container">
          <div className="section-title">Commercial Glass Services</div>
          <div className="section-sub">We serve retail stores, office buildings, restaurants, hotels, and commercial properties of all sizes across Northern Virginia, Washington DC, and Maryland.</div>
          <div className="services-grid">
            {COMMERCIAL_SERVICES.map(s => (
              <Link key={s.key} to={`/service/${s.key}`} className="service-card">
                <div className="service-icon">🏢</div>
                <h3>{s.name}</h3>
                <p>{s.desc}</p>
                <span className="service-card-link">Learn More →</span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* RESIDENTIAL & SHOWER */}
      <section className="section section-alt" id="residential-shower-services">
        <div className="container">
          <div className="section-title">Residential &amp; Shower Door Services</div>
          <div className="section-sub">From broken window panes to custom frameless shower doors, we handle all residential glass needs in Northern Virginia.</div>
          <div className="services-grid">
            {[...RESIDENTIAL_SERVICES, ...SHOWER_SERVICES].map(s => (
              <Link key={s.key} to={`/service/${s.key}`} className="service-card">
                <div className="service-icon">{["frameless-shower","shower-enclosures","shower-door-repair"].includes(s.key) ? "🚿" : "🏠"}</div>
                <h3>{s.name}</h3>
                <p>{s.desc}</p>
                <span className="service-card-link">Learn More →</span>
              </Link>
            ))}
          </div>

          {/* SHOWER DOOR PHOTO SHOWCASE */}
          <div style={{ marginTop: 40, paddingTop: 32, borderTop: "2px solid #e0e8f0" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
              <div>
                <div className="section-title" style={{ marginBottom: 4 }}>🚿 Custom Shower Door Gallery</div>
                <p style={{ fontSize: 14, color: "#666" }}>Recent shower door installations by our team across Northern Virginia</p>
              </div>
              <Link to="/gallery" className="btn-primary" style={{ background: "#0F4C81", color: "#fff", fontSize: 13, padding: "10px 20px" }}>View All Projects</Link>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 12 }}>
              {[
                { src: P.sh_hero1, alt: "Custom frameless shower — marble tile" },
                { src: P.sh_hero2, alt: "Frameless door — gold hardware" },
                { src: P.sh_encl1, alt: "Corner shower — rain showerhead" },
                { src: P.sh_repair1, alt: "Frameless door — Carrara marble" },
                { src: P.sh_gal1, alt: "Sliding door — modern bathroom" },
                { src: P.sh_encl2, alt: "Frameless corner — subway tile" },
              ].map((photo, i) => (
                <Link key={i} to="/gallery"
                  style={{ aspectRatio: "4/3", borderRadius: 8, overflow: "hidden", cursor: "pointer", boxShadow: "0 2px 12px rgba(0,0,0,0.1)", transition: "transform 0.2s, box-shadow 0.2s", display: "block" }}
                  onMouseEnter={e => { e.currentTarget.style.transform="scale(1.03)"; e.currentTarget.style.boxShadow="0 8px 24px rgba(0,0,0,0.2)"; }}
                  onMouseLeave={e => { e.currentTarget.style.transform="scale(1)"; e.currentTarget.style.boxShadow="0 2px 12px rgba(0,0,0,0.1)"; }}>
                  <Photo src={photo.src} alt={photo.alt} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                </Link>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* EMERGENCY */}
      <div className="emerg-section">
        <div className="container">
          <h2>🚨 24/7 Emergency Glass Board-Up Service</h2>
          <p>Broken storefront glass? Vandalism? Accident? We respond fast — any hour, any day across Northern Virginia.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 Call Now: {PHONE}</a>
          </div>
        </div>
      </div>

      {/* FOGGY WINDOW HIGHLIGHT */}
      <section className="section" style={{ background: "#EBF5FB", borderTop: "4px solid #1E88E5" }}>
        <div className="container">
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 40, alignItems: "center" }}>
            <div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#1E88E5", color: "#fff", fontSize: 11, fontWeight: 700, letterSpacing: "1px", padding: "4px 12px", borderRadius: 20, marginBottom: 12, textTransform: "uppercase" }}>🌫️ Residential Service</div>
              <div className="section-title">Foggy Window Repair &amp; Broken Seal Replacement</div>
              <p style={{ fontSize: 15, lineHeight: 1.7, color: "#444", marginBottom: 16 }}>
                Seeing fog, haze, or condensation <strong>between your window panes</strong>? That's a failed window seal — and you probably don't need to replace the whole window.
              </p>
              <div style={{ background: "#FFD700", borderRadius: 8, padding: "14px 18px", marginBottom: 20 }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 17, fontWeight: 900, color: "#0F4C81", textTransform: "uppercase", marginBottom: 4 }}>💰 Save Hundreds — IGU Replacement Only</div>
                <p style={{ fontSize: 13, color: "#0F4C81", lineHeight: 1.6, fontWeight: 600 }}>Most foggy windows do NOT need full window replacement. In many cases we can replace only the insulated glass unit, saving homeowners hundreds or even thousands of dollars.</p>
              </div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <Link to="/foggy-window" className="btn-primary" style={{ background: "#0F4C81", color: "#fff" }}>🌫️ Learn About Foggy Window Repair</Link>
                <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              {[
                { icon: "🌫️", label: "Foggy Window Repair" },
                { icon: "🔧", label: "Broken Seal Repair" },
                { icon: "💧", label: "Condensation Between Panes" },
                { icon: "🪟", label: "Double Pane Replacement" },
                { icon: "🏠", label: "Triple Pane IGU" },
                { icon: "⚡", label: "Low-E Glass Upgrade" },
                { icon: "🔍", label: "All Window Brands" },
                { icon: "📍", label: "17 Cities Served" },
              ].map(item => (
                <Link key={item.label} to="/foggy-window" style={{ background: "#fff", border: "1px solid #c5dff8", borderRadius: 8, padding: "14px", cursor: "pointer", transition: "all 0.2s", display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 22 }}>{item.icon}</span>
                  <span style={{ fontSize: 12, fontWeight: 700, color: "#0F4C81" }}>{item.label}</span>
                </Link>
              ))}
            </div>
          </div>
          {/* CITY LINKS */}
          <div style={{ marginTop: 28, paddingTop: 20, borderTop: "1px solid #c5dff8" }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "#666", textTransform: "uppercase", letterSpacing: 1, marginBottom: 10 }}>Foggy Window Repair — All Service Areas:</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {FOGGY_CITIES.map(c => (
                <Link key={c.key} to={`/foggy-city/${c.key}`} style={{ background: "#fff", border: "1px solid #1E88E5", color: "#0F4C81", padding: "5px 14px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
                  {c.name}
                </Link>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* SERVICE AREAS */}
      <section className="section" id="service-areas">
        <div className="container">
          <div className="section-title">Service Areas in Northern Virginia, DC &amp; Maryland</div>
          <div className="section-sub">We proudly serve businesses and homeowners across Northern Virginia, Washington DC, and Maryland. Click your city for local service information.</div>
          <div className="areas-grid">
            {CITIES.map(c => (
              <Link key={c.key} to={`/city/${c.key}`} className="area-card">
                <h4>{c.name}</h4>
                <span>{c.county}</span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* BLOG PREVIEW */}
      <section className="section">
        <div className="container">
          <div className="section-title">Glass Repair Tips &amp; Resources</div>
          <div className="section-sub">Helpful guides for Northern Virginia business owners and homeowners.</div>
          <div className="blog-grid">
            {BLOG_POSTS.slice(0, 3).map(p => (
              <Link key={p.key} to="/blog" className="blog-card">
                <div className="blog-img" style={{padding:0,overflow:"hidden",height:200}}>
                  <Photo src={blogImage(p.key)} alt={p.title} style={{width:"100%",height:"100%",objectFit:"cover",display:"block"}} />
                </div>
                <div className="blog-content">
                  <div className="blog-cat">{p.cat}</div>
                  <h3>{p.title}</h3>
                  <div className="blog-date">{p.date}</div>
                </div>
              </Link>
            ))}
          </div>
          <div style={{ textAlign: "center", marginTop: 28 }}>
            <Link to="/blog" className="btn-primary" style={{ background: "#0F4C81", color: "#fff" }}>View All Articles</Link>
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section className="section">
        <div className="container">
          <h2 style={{ textAlign: "center" }}>Frequently Asked Questions</h2>
          <div style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 800, margin: "20px auto 0" }}>
            {FAQ_HOMEPAGE.map((f, i) => (
              <details key={i} style={{ border: "1px solid #e0e8f0", borderRadius: 6, padding: "12px 16px" }}>
                <summary style={{ fontWeight: 700, cursor: "pointer" }}>{f.q}</summary>
                <p style={{ marginTop: 8, fontSize: 14 }}>{f.a}</p>
              </details>
            ))}
          </div>
          <p style={{ textAlign: "center", marginTop: 16 }}>Want more detail on who we are and what we do? <Link to="/about">Read more about us</Link>.</p>
        </div>
      </section>

      {/* FINAL CTA */}
      <div className="cta-section">
        <div className="container">
          <h2>Ready to Get Started?</h2>
          <p>Call now or request a free estimate. We serve all of Northern Virginia with fast, professional glass repair.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Free Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

function serviceCategory(svc) {
  if (COMMERCIAL_SERVICES.some(s => s.key === svc.key)) return { label: "Commercial Glass Services", to: "/#commercial-glass-services" };
  if (SHOWER_SERVICES.some(s => s.key === svc.key)) return { label: "Shower Doors", to: "/#residential-shower-services" };
  return { label: "Residential Glass Services", to: "/#residential-shower-services" };
}

// Top-5 city pages (by GSC views) get a visible FAQ + FAQPage schema.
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

// Generic FAQ for the shared ServicePage template (used by every commercial/
// residential service except the two with their own bespoke page/FAQ —
// commercial-door and commercial-glass-door-repair). Personalized just
// enough with the service name to not read as obviously copy-pasted.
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

function ServicePage({ svc, setPage }) {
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

  useSEO({
    title: servicePageTitle(svc.name),
    description: `${svc.desc} Licensed, insured, and serving Northern Virginia, Washington DC, and Maryland. Free estimates — call ${PHONE}.`,
    path: `/service/${svc.key}`,
  });
  useJsonLd([
    breadcrumbJsonLd(crumbs),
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
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: genericServiceFaq(svc).map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ]);

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>{svc.name} in Northern Virginia{!isResidential && ", DC & Maryland"}</h1>
          <p>Professional {svc.name.toLowerCase()} serving {isResidential ? "Northern Virginia — Alexandria, Arlington, Fairfax, McLean, and beyond" : "Northern Virginia, Washington DC, and Maryland — Alexandria, Arlington, Fairfax, McLean, Bethesda, and beyond"}. Licensed, insured, and fast.</p>
        </div>
      </div>
      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 28 }}>
                <PhotoBox label={`${svc.name} — job photo 1`} style={{ minHeight: 200, borderRadius: 8 }}
                  src={svc.key === "frameless-shower" ? P.sh_hero1 : svc.key === "shower-enclosures" ? P.sh_encl1 : svc.key === "shower-door-repair" ? P.sh_repair1 : P.sf1} />
                <PhotoBox label={`${svc.name} — job photo 2`} style={{ minHeight: 200, borderRadius: 8 }}
                  src={svc.key === "frameless-shower" ? P.sh_hero2 : svc.key === "shower-enclosures" ? P.sh_encl2 : svc.key === "shower-door-repair" ? P.sh_repair2 : P.sf2} />
                {(svc.key === "frameless-shower" || svc.key === "shower-enclosures" || svc.key === "shower-door-repair") && (
                  <>
                    <PhotoBox label={`${svc.name} — job photo 3`} style={{ minHeight: 200, borderRadius: 8 }}
                      src={svc.key === "frameless-shower" ? P.sh_hero3 : svc.key === "shower-enclosures" ? P.sh_encl3 : P.sh_repair3} />
                    <PhotoBox label={`${svc.name} — job photo 4`} style={{ minHeight: 200, borderRadius: 8 }}
                      src={svc.key === "frameless-shower" ? P.sh_gal1 : svc.key === "shower-enclosures" ? P.sh_gal2 : P.sh_gal3} />
                    <PhotoBox label={`${svc.name} — job photo 5`} style={{ minHeight: 200, borderRadius: 8 }}
                      src={svc.key === "frameless-shower" ? P.sh_gal1 : svc.key === "shower-enclosures" ? P.sh_gal2 : P.sh_gal3} />
                  </>
                )}
              </div>

              <h2>About Our {svc.name} Service</h2>
              <p>{svc.desc} Our licensed technicians serve homeowners and businesses in Alexandria, Arlington, Fairfax, McLean, Bethesda, and Washington DC — and every surrounding community throughout Northern Virginia, DC, and Maryland.</p>
              <p>When you call us for {svc.name.toLowerCase()}, you can expect a fast response, honest pricing, and high-quality workmanship backed by our satisfaction guarantee. We use only premium materials from trusted manufacturers.
                {" "}{svc.key !== "emergency-boardup" && <>If your glass is damaged outside business hours, our <Link to="/service/emergency-boardup">emergency commercial glass repair and board-up service</Link> can secure the opening until replacement glass is ready.</>}
                {" "}Ready to move forward? <Link to="/contact">Request a free quote</Link> and we'll get back to you fast.</p>

              <h2>Why Choose Us?</h2>
              <ul>
                <li>Same-day service available for most requests</li>
                <li>Licensed and fully insured technicians</li>
                <li>Free estimates — no surprise charges</li>
                <li>All commercial and residential brands serviced</li>
                <li>24/7 emergency service for urgent repairs</li>
                <li>Serving all of Northern Virginia, Washington DC, and Maryland</li>
              </ul>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 10, margin: "24px 0" }}>
                {[1, 2, 3, 4].map(i => (
                  <PhotoBox key={i} label={`Project photo ${i}`} style={{ minHeight: 120, borderRadius: 6 }} src={[P.act1, P.dr1, P.sf3, P.em2][i-1] || P.sf4} />
                ))}
              </div>

              {svc.key === "storefront-glass" && (
                <>
                  <h2>Storefront Glass Repair in Washington, DC</h2>
                  <p>Washington DC's retail corridors and ground-floor commercial spaces — from downtown office-building storefronts to neighborhood retail strips — depend on intact storefront glass to stay open and secure. We provide storefront glass repair in DC for broken, cracked, or failed storefront glass panels, working within the District's building and historic-preservation requirements where they apply. Same-day service is available for most requests, and our <Link to="/city/washington-dc">Washington DC service area page</Link> covers the full range of commercial glass work we handle there.</p>
                </>
              )}

              <h2>Service Areas</h2>
              <p>We provide {svc.name.toLowerCase()} throughout Northern Virginia{!isResidential && ", Washington DC, and Maryland"}, including:</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                {areaLinks.map(c => (
                  <Link key={c.key} to={`${areaBasePath}/${c.key}`} style={{ background: "#F0F7FF", color: "#0F4C81", padding: "6px 14px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer", border: "1px solid #c5dff8" }}>{c.name}</Link>
                ))}
              </div>

              {featuredLocations.length > 0 && (
                <>
                  <h2>{svc.name} — Featured Locations</h2>
                  <p>Read our local guides for {svc.name.toLowerCase()} in these communities:</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 12 }}>
                    {featuredLocations.map(p => (
                      <Link key={p.slug} to={`/pages/${p.slug}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        {p.title} <span style={{ color: "#1E88E5" }}>→</span>
                      </Link>
                    ))}
                  </div>
                </>
              )}

              <h2>Frequently Asked Questions</h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {genericServiceFaq(svc).map((f, i) => (
                  <details key={i} style={{ border: "1px solid #e0e8f0", borderRadius: 6, padding: "12px 16px" }}>
                    <summary style={{ fontWeight: 700, cursor: "pointer" }}>{f.q}</summary>
                    <p style={{ marginTop: 8, fontSize: 14 }}>{f.a}</p>
                  </details>
                ))}
              </div>

              <h2 style={{ marginTop: 32 }}>Related Services</h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {otherServices.map(s => (
                  <Link key={s.key} to={`/service/${s.key}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    {s.name} <span style={{ color: "#1E88E5" }}>→</span>
                  </Link>
                ))}
              </div>
            </div>

            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Get a Free Estimate</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 16 }}>Free Estimates • Fast Response • Same-Day Available</p>
                <ul className="sidebar-list">
                  <li>Licensed &amp; Insured</li>
                  <li>No Hidden Fees</li>
                  <li>All Brands Serviced</li>
                  <li>24/7 Emergency Line</li>
                  <li>Serving All of NoVA</li>
                </ul>
              </div>
              <div className="sidebar-card" style={{ background: "#1a2332" }}>
                <h3>Service Areas</h3>
                <div className="cities-list">
                  {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`}>{c.name}</Link>)}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      <div className="cta-section">
        <div className="container">
          <h2>Need {svc.name}?</h2>
          <p>Call now for a fast, free estimate. We serve all of Northern Virginia, Washington DC, and Maryland.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

// Reusable FAQ data for the commercial-glass-door-repair page; also drives
// the FAQPage schema below so on-page copy and structured data can't drift.
const FAQ_COMMERCIAL_GLASS_DOOR_REPAIR = [
  {
    q: "What does commercial glass door repair usually cost?",
    a: "Cost depends on the door type, glass type (tempered, laminated, or insulated), and whether hardware like a closer or pivot needs replacing alongside the glass. Because every storefront and entry system is different, we provide a free, no-obligation on-site estimate before any work begins rather than quoting a price sight-unseen.",
  },
  {
    q: "How fast can you get someone out to repair a commercial glass door?",
    a: "Same-day service is available for most requests in Northern Virginia, Washington DC, and Maryland, especially when a door is unsecured or a business is losing use of an entrance. Call ahead so we can confirm availability and bring the right glass and hardware for your door.",
  },
  {
    q: "Do you offer after-hours or emergency commercial glass door repair?",
    a: "Yes. We run a 24/7 emergency line for broken or shattered commercial glass doors, including after-hours board-up to secure the opening until full glass replacement can be completed.",
  },
  {
    q: "Should a damaged commercial glass door be repaired or replaced?",
    a: "It depends on the damage. A cracked seal, failing closer, or misaligned hinge is often a straightforward repair. A shattered panel, severely pitted tempered glass, or a frame that's been forced usually calls for replacement. We'll inspect the door on-site and give you a straight answer, not an upsell.",
  },
  {
    q: "Do you work with property managers and facilities teams?",
    a: "Yes. We regularly work directly with property managers, facilities staff, and ownership groups across retail, office, and multi-tenant commercial buildings, and can coordinate scheduling and invoicing to fit how your property handles vendor work.",
  },
  {
    q: "What areas do you serve for commercial glass door repair?",
    a: "We serve commercial properties throughout Northern Virginia, Washington DC, and Maryland, including Alexandria, Arlington, Fairfax, McLean, Tysons, Bethesda, and the surrounding communities listed below.",
  },
  {
    q: "What types of glass do you install in commercial doors?",
    a: "We work with tempered glass (standard for most commercial entry doors), laminated glass (added security and sound control), and insulated glass units for doors that separate conditioned interior space from the outside.",
  },
  {
    q: "Do you repair all commercial door brands and hardware?",
    a: "Yes. We service all major commercial door and hardware brands, including aluminum storefront systems, frameless/Herculite doors, and door closer brands like LCN, Norton, and Dorma.",
  },
];

// Hidden by default until real Google reviews are pasted in — set
// SHOW_REVIEWS to true (and populate `reviews`) to turn this section on.
// Deliberately not populated here: no placeholder or invented reviews.
const SHOW_REVIEWS = false;
function ReviewsSection({ reviews = [] }) {
  if (!SHOW_REVIEWS || reviews.length === 0) return null;
  return (
    <>
      <h2>What Customers Say</h2>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {reviews.map((r, i) => (
          <div key={i} style={{ border: "1px solid #e0e8f0", borderRadius: 6, padding: 16 }}>
            <p style={{ fontWeight: 700, marginBottom: 4 }}>{"★".repeat(r.rating)} {r.author}</p>
            <p style={{ fontSize: 13 }}>{r.text}</p>
          </div>
        ))}
      </div>
    </>
  );
}

// Bespoke, content-heavy page for this one high-value keyword -- kept
// separate from the shared ServicePage (used by the other ~13 commercial/
// residential service hubs) so expanding this page's content, schema, and
// photos can't regress any of the others.
function CommercialGlassDoorRepairPage({ svc, setPage }) {
  const crumbs = [{ label: "Home", to: "/" }, { label: "Commercial Glass Services", to: "/#commercial-glass-services" }, { label: svc.name, to: `/service/${svc.key}` }];
  const featuredLocations = pickRotated(generatedByService[svc.key] || [], 8, svc.key);
  const otherServices = pickRotated(ALL_SERVICES.filter(s => s.key !== svc.key), 5, svc.key);

  useSEO({
    title: "Commercial Glass Door Repair | Same-Day Service NoVA, DC & MD | (202) 929-2890",
    description: "Commercial glass door repair across Northern Virginia, Washington DC, and Maryland — storefront, entry, and interior glass doors. Licensed, insured, same-day service. Free estimates.",
    path: `/service/${svc.key}`,
  });
  useJsonLd([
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
      mainEntity: FAQ_COMMERCIAL_GLASS_DOOR_REPAIR.map(f => ({
        "@type": "Question",
        name: f.q,
        acceptedAnswer: { "@type": "Answer", text: f.a },
      })),
    },
  ]);

  const InlineCTA = ({ label = "Need commercial glass door repair?" }) => (
    <div className="cta-section" style={{ margin: "28px 0" }}>
      <div className="container">
        <h2>{label}</h2>
        <p>Call now for a fast, free estimate — same-day service available.</p>
        <div className="cta-btns">
          <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
          <Link to="/contact" className="btn-secondary">Get Free Estimate</Link>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>Commercial Glass Door Repair in Northern Virginia, DC &amp; Maryland</h1>
          <p>Cracked, shattered, or fogged commercial glass door? We repair and replace storefront, entry, and interior commercial glass doors across Northern Virginia, Washington DC, and Maryland, with same-day service available and a free on-site estimate before any work begins.</p>
          <p>Need more than just the glass? Our <Link to="/service/commercial-door">commercial door repair</Link> page covers hardware, closers, hinges, and full door replacement for every door material.</p>
          <div className="cta-btns" style={{ marginTop: 16 }}>
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Get Free Estimate</Link>
          </div>
        </div>
      </div>

      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 28 }}>
                <PhotoBox label="Commercial glass entrance door repair, Washington DC" style={{ minHeight: 200, borderRadius: 8 }} src={P.real_door_entrance1} />
                <PhotoBox label="Storefront glass door repair in progress, Northern Virginia" style={{ minHeight: 200, borderRadius: 8 }} src={P.real_door_storefront1} />
              </div>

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
              <ul>
                <li>Shattered or cracked glass panel replacement</li>
                <li>Door closer repair and replacement</li>
                <li>Pivots and continuous (piano) hinges</li>
                <li>Locks, panic bars, and other entry hardware</li>
                <li>Misaligned or dragging doors that won't close or latch properly</li>
                <li>Worn or damaged weatherstripping and seals</li>
              </ul>
              <p>A damaged commercial entry isn't just a cosmetic issue — it's a security gap and a liability risk for employees, customers, and anyone passing by. A door that won't latch, a cracked panel that's a few degrees from failing, or a closer that's stopped working all need attention quickly, which is why we prioritize commercial calls over routine scheduling whenever a door can't be properly secured.</p>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, margin: "24px 0" }}>
                <PhotoBox label="Commercial door closer repair, LCN hardware" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_door_closer_lcn1} />
                <PhotoBox label="Door closer installation on commercial glass entrance" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_door_closer_install1} />
              </div>

              <InlineCTA />

              <h2>Emergency Board-Up &amp; Same-Day Glass Replacement</h2>
              <p>A shattered commercial glass door is a security and liability risk the moment it happens. Our <Link to="/service/emergency-boardup">emergency board-up service</Link> secures the opening right away, and in most cases we can complete same-day glass replacement once the correct glass is on hand, so your business isn't left exposed overnight.</p>

              <h2>How It Works</h2>
              <ol>
                <li><strong>Call</strong> — reach us at {PHONE} and describe the door and the damage.</li>
                <li><strong>On-site estimate</strong> — a technician inspects the door in person and gives you a free, no-obligation estimate before any work starts.</li>
                <li><strong>Repair</strong> — we complete the repair or replacement, test the door, and confirm it's secure and operating correctly before we leave.</li>
              </ol>
              <p>Most commercial glass door repairs are completed in a single visit. If a specific glass size or hardware part needs to be special-ordered, we'll secure the opening in the meantime so the property isn't left exposed while we wait on the part.</p>

              <h2>Why Choose Us?</h2>
              <ul>
                <li><strong>15+ years of commercial glass and door experience</strong> across Northern Virginia, DC, and Maryland</li>
                <li><strong>Licensed and fully insured</strong>, so property managers and ownership groups can bring us in with confidence</li>
                <li><strong>Mobile service</strong> — our technicians come to your property with the glass and hardware needed for most common jobs</li>
                <li><strong>All commercial door brands and hardware serviced</strong>, including aluminum storefront systems and major closer manufacturers</li>
                <li><strong>Same-day service available</strong> for most requests, with priority given to doors that can't be secured</li>
                <li><strong>Free, no-obligation on-site estimates</strong> — you'll know the cost before any work begins</li>
              </ul>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, margin: "24px 0" }}>
                <PhotoBox label="Service van arriving for a commercial glass door repair job" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_service_van1} />
                <PhotoBox label="Close-up of commercial door closer hardware bracket" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_door_closer_bracket1} />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, margin: "24px 0" }}>
                <PhotoBox label="Heavily fogged commercial glass door panel before replacement" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_foggy_glass1} />
                <PhotoBox label="Finished commercial glass entrance door replacement, Washington DC" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_door_dc_office1} />
              </div>

              <h2>Industries We Serve</h2>
              <p>We repair commercial glass doors for a wide range of property types throughout Northern Virginia, Washington DC, and Maryland — anywhere a glass entrance needs to stay secure and presentable for customers, patients, students, or tenants.</p>
              <ul>
                <li><strong>Retail</strong> — storefront entries where a damaged door directly affects foot traffic and sales</li>
                <li><strong>Restaurants</strong> — front-of-house entries that need to look clean and welcoming every service</li>
                <li><strong>Office buildings</strong> — lobby and suite-entry doors for single-tenant and multi-tenant properties</li>
                <li><strong>Property managers</strong> — ongoing glass and door maintenance across a portfolio of commercial properties</li>
                <li><strong>Medical and dental offices</strong> — entries that need to stay secure, accessible, and presentable for patients</li>
                <li><strong>Schools</strong> — entry security and glazing that meets facility safety requirements</li>
              </ul>

              <InlineCTA label="Ready to schedule a repair?" />

              <h2>Service Areas</h2>
              <p>We provide commercial glass door repair throughout Northern Virginia, Washington DC, and Maryland, including:</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                {CITIES.map(c => (
                  <Link key={c.key} to={`/city/${c.key}`} style={{ background: "#F0F7FF", color: "#0F4C81", padding: "6px 14px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer", border: "1px solid #c5dff8" }}>{c.name}</Link>
                ))}
              </div>

              {featuredLocations.length > 0 && (
                <>
                  <h2 style={{ marginTop: 32 }}>Commercial Glass Door Repair — Featured Locations</h2>
                  <p>Local guides for commercial glass door repair in these communities:</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 12 }}>
                    {featuredLocations.map(p => (
                      <Link key={p.slug} to={`/pages/${p.slug}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        {p.title} <span style={{ color: "#1E88E5" }}>→</span>
                      </Link>
                    ))}
                  </div>
                </>
              )}

              <h2 style={{ marginTop: 32 }}>Frequently Asked Questions</h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {FAQ_COMMERCIAL_GLASS_DOOR_REPAIR.map((f, i) => (
                  <details key={i} style={{ border: "1px solid #e0e8f0", borderRadius: 6, padding: "12px 16px" }}>
                    <summary style={{ fontWeight: 700, cursor: "pointer" }}>{f.q}</summary>
                    <p style={{ marginTop: 8, fontSize: 14 }}>{f.a}</p>
                  </details>
                ))}
              </div>

              <ReviewsSection />

              <h2 style={{ marginTop: 32 }}>Related Services</h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {otherServices.map(s => (
                  <Link key={s.key} to={`/service/${s.key}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    {s.name} <span style={{ color: "#1E88E5" }}>→</span>
                  </Link>
                ))}
              </div>
            </div>

            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Get a Free Estimate</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 16 }}>Free Estimates • Fast Response • Same-Day Available</p>
                <Link to="/contact" className="btn-secondary" style={{ display: "block", textAlign: "center", marginBottom: 16 }}>Request Estimate</Link>
                <ul className="sidebar-list">
                  <li>Licensed &amp; Insured</li>
                  <li>No Hidden Fees</li>
                  <li>All Brands Serviced</li>
                  <li>24/7 Emergency Line</li>
                  <li>Serving All of NoVA, DC &amp; MD</li>
                </ul>
              </div>
              <div className="sidebar-card" style={{ background: "#1a2332" }}>
                <h3>Service Areas</h3>
                <div className="cities-list">
                  {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`}>{c.name}</Link>)}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="cta-section">
        <div className="container">
          <h2>Need Commercial Glass Door Repair?</h2>
          <p>Call now for a fast, free estimate. We serve all of Northern Virginia, Washington DC, and Maryland.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

// FAQ data for /service/commercial-door/ -- drawn from the GSC-prompt's
// section 5 FAQ list, trimmed to the questions relevant to a door (not
// foggy-window) page, plus a couple of door-specific additions. Also drives
// the page's FAQPage schema so copy and structured data can't drift.
const FAQ_COMMERCIAL_DOOR = [
  {
    q: "Do you repair commercial glass doors the same day?",
    a: "Same-day service is available for most requests in Northern Virginia, Washington DC, and Maryland. Call ahead so we can confirm availability and bring the right glass and hardware for your door.",
  },
  {
    q: "Can you replace just the glass in a storefront door, or do you have to replace the whole door?",
    a: "In most cases we replace only the damaged glass panel, not the entire door. We'll inspect the frame and hardware on-site and let you know if anything beyond the glass needs attention.",
  },
  {
    q: "Do you offer 24/7 emergency board-up in DC?",
    a: "Yes. Our emergency board-up service covers Washington DC as well as Northern Virginia and Maryland, available 24/7 to secure a broken door or storefront until full repair can be completed.",
  },
  {
    q: "Do you work in Maryland?",
    a: "Yes, we service commercial doors throughout Maryland in addition to Northern Virginia and Washington DC.",
  },
  {
    q: "Do you repair door closers and hinges, or just glass?",
    a: "Both. We repair and replace door closers, pivots, continuous hinges, panic bars, and other hardware in addition to glass — most commercial door problems involve hardware, not just the glass panel.",
  },
  {
    q: "What door materials do you work with?",
    a: "All commercial door materials, including glass, aluminum, steel, and wood, across all major brands and hardware manufacturers.",
  },
  {
    q: "How do I get a quote?",
    a: `Call us at ${PHONE} or request a free estimate online. We provide a free, no-obligation on-site estimate before any work begins.`,
  },
];

function CommercialDoorPage({ svc, setPage }) {
  const crumbs = [{ label: "Home", to: "/" }, { label: "Commercial Glass Services", to: "/#commercial-glass-services" }, { label: svc.name, to: `/service/${svc.key}` }];
  const featuredLocations = pickRotated(generatedByService[svc.key] || [], 8, svc.key);
  const otherServices = pickRotated(ALL_SERVICES.filter(s => s.key !== svc.key && s.key !== "commercial-glass-door-repair"), 5, svc.key);

  useSEO({
    title: "Commercial Door & Glass Door Repair | Northern VA, DC & MD",
    description: "Commercial door repair across Northern Virginia, Washington DC, and Maryland — hardware, closers, hinges, and glass doors, all brands and materials. Same-day service, free estimates.",
    path: `/service/${svc.key}`,
  });
  useJsonLd([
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
      mainEntity: FAQ_COMMERCIAL_DOOR.map(f => ({
        "@type": "Question",
        name: f.q,
        acceptedAnswer: { "@type": "Answer", text: f.a },
      })),
    },
  ]);

  const InlineCTA = ({ label = "Need commercial door repair?" }) => (
    <div className="cta-section" style={{ margin: "28px 0" }}>
      <div className="container">
        <h2>{label}</h2>
        <p>Call now for a fast, free estimate — same-day service available.</p>
        <div className="cta-btns">
          <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
          <Link to="/contact" className="btn-secondary">Get Free Estimate</Link>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>Commercial Door Repair &amp; Commercial Glass Door Repair in Northern Virginia, DC &amp; Maryland</h1>
          <p>All-brands commercial door repair — hardware, closers, hinges, pivots, and full door replacement for any door material, including glass, aluminum, steel, and wood — across Northern Virginia, Washington DC, and Maryland.</p>
          <div className="cta-btns" style={{ marginTop: 16 }}>
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Get Free Estimate</Link>
          </div>
        </div>
      </div>

      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 28 }}>
                <PhotoBox label="Commercial entrance door repair" style={{ minHeight: 200, borderRadius: 8 }} src={P.real_door_entrance2} />
                <PhotoBox label="Door closer hardware installation" style={{ minHeight: 200, borderRadius: 8 }} src={P.real_door_closer_install2} />
              </div>

              <h2>Commercial Door Repair</h2>
              <p>Commercial doors take a beating — hundreds of open-close cycles a day, weather exposure, and hardware that wears out long before most building owners expect. We repair and replace commercial doors of every material: glass, aluminum, steel, and wood, for retail, office, and institutional properties throughout Northern Virginia, Washington DC, and Maryland.</p>
              <p>Most commercial door calls involve one or more of the following:</p>
              <ul>
                <li><strong>Door closers</strong> — repair or replacement of all major brands, including LCN, Norton, and Dorma</li>
                <li><strong>Hinges and pivots</strong> — including heavy-duty continuous (piano) hinges for high-traffic doors</li>
                <li><strong>Locks and panic bars</strong> — entry hardware repair and replacement</li>
                <li><strong>Misaligned or dragging doors</strong> — frame and hardware adjustment so the door closes and latches correctly</li>
                <li><strong>Full door replacement</strong> — when repair isn't the right call, we replace the entire door and frame</li>
              </ul>

              <h2>Commercial Glass Door Repair</h2>
              <p>A large share of the commercial doors we service are glass — storefront entries, interior partitions, and lobby doors. For glass-specific work, we handle:</p>
              <ul>
                <li><strong>Storefront glass doors</strong> — aluminum-framed entry systems, the most common commercial glass door type</li>
                <li><strong>Herculite / tempered glass doors</strong> — frameless all-glass doors used in upscale retail and office lobbies</li>
                <li><strong>Pivots and closers</strong> on glass doors specifically, which require different hardware than standard aluminum or steel doors</li>
                <li><strong>Patch fittings</strong> — the metal hardware bolted directly into frameless glass doors to hold closers, locks, and handles</li>
                <li><strong>Glass replacement</strong> — cracked, shattered, or fogged glass panel replacement in any commercial glass door</li>
              </ul>
              <p>For a deeper look at glass-specific repairs, see our dedicated <Link to="/service/commercial-glass-door-repair">commercial glass door repair</Link> page — covering glass types, emergency board-up, and glass-door-specific FAQs in more detail.</p>

              <InlineCTA />

              <h2>All Brands, All Materials</h2>
              <p>We service all major commercial door hardware brands and every common door material. Whether your building has aluminum storefront doors, heavy steel doors on a loading entrance, solid wood doors in an office interior, or frameless glass doors in a retail lobby, our technicians carry the parts and expertise to diagnose and fix the problem on the first visit in most cases.</p>

              <h2>Emergency Board-Up</h2>
              <p>A door that's been forced, shattered, or otherwise compromised is a security problem the moment it happens. Our <Link to="/service/emergency-boardup">emergency board-up service</Link> secures the opening right away, available 24/7 across Northern Virginia, Washington DC, and Maryland, with same-day glass or door replacement in most cases once the correct materials are on hand.</p>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, margin: "24px 0" }}>
                <PhotoBox label="Service van arriving for a commercial door repair job" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_service_van1} />
                <PhotoBox label="Commercial door closer hardware detail" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_door_closer_bracket1} />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, margin: "24px 0" }}>
                <PhotoBox label="Commercial door hinge and hardware detail" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_door_hardware1} />
                <PhotoBox label="Finished commercial storefront glass door repair" style={{ minHeight: 180, borderRadius: 8 }} src={P.real_taco_shop1} />
              </div>

              <h2>Why Choose Us?</h2>
              <ul>
                <li>Same-day service available for most requests</li>
                <li>Licensed and fully insured technicians</li>
                <li>Free, no-obligation on-site estimates</li>
                <li>All commercial door brands, hardware, and materials serviced</li>
                <li>24/7 emergency board-up for urgent repairs</li>
                <li>Serving all of Northern Virginia, Washington DC, and Maryland</li>
              </ul>

              <InlineCTA label="Ready to schedule a repair?" />

              <h2>Service Areas</h2>
              <p>We provide commercial door repair throughout Northern Virginia, Washington DC, and Maryland, including:</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                {CITIES.map(c => (
                  <Link key={c.key} to={`/city/${c.key}`} style={{ background: "#F0F7FF", color: "#0F4C81", padding: "6px 14px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer", border: "1px solid #c5dff8" }}>{c.name}</Link>
                ))}
              </div>

              {featuredLocations.length > 0 && (
                <>
                  <h2 style={{ marginTop: 32 }}>Commercial Door Repair — Featured Locations</h2>
                  <p>Local guides for commercial door repair in these communities:</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 12 }}>
                    {featuredLocations.map(p => (
                      <Link key={p.slug} to={`/pages/${p.slug}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        {p.title} <span style={{ color: "#1E88E5" }}>→</span>
                      </Link>
                    ))}
                  </div>
                </>
              )}

              <h2 style={{ marginTop: 32 }}>Frequently Asked Questions</h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {FAQ_COMMERCIAL_DOOR.map((f, i) => (
                  <details key={i} style={{ border: "1px solid #e0e8f0", borderRadius: 6, padding: "12px 16px" }}>
                    <summary style={{ fontWeight: 700, cursor: "pointer" }}>{f.q}</summary>
                    <p style={{ marginTop: 8, fontSize: 14 }}>{f.a}</p>
                  </details>
                ))}
              </div>

              <h2 style={{ marginTop: 32 }}>Related Services</h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <Link to="/service/commercial-glass-door-repair" style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  Commercial Glass Door Repair <span style={{ color: "#1E88E5" }}>→</span>
                </Link>
                {otherServices.map(s => (
                  <Link key={s.key} to={`/service/${s.key}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    {s.name} <span style={{ color: "#1E88E5" }}>→</span>
                  </Link>
                ))}
              </div>
            </div>

            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Get a Free Estimate</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 16 }}>Free Estimates • Fast Response • Same-Day Available</p>
                <Link to="/contact" className="btn-secondary" style={{ display: "block", textAlign: "center", marginBottom: 16 }}>Request Estimate</Link>
                <ul className="sidebar-list">
                  <li>Licensed &amp; Insured</li>
                  <li>No Hidden Fees</li>
                  <li>All Brands &amp; Materials</li>
                  <li>24/7 Emergency Line</li>
                  <li>Serving All of NoVA, DC &amp; MD</li>
                </ul>
              </div>
              <div className="sidebar-card" style={{ background: "#1a2332" }}>
                <h3>Service Areas</h3>
                <div className="cities-list">
                  {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`}>{c.name}</Link>)}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="cta-section">
        <div className="container">
          <h2>Need Commercial Door Repair?</h2>
          <p>Call now for a fast, free estimate. We serve all of Northern Virginia, Washington DC, and Maryland.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

function CityPage({ city, setPage }) {
  const featuredServices = pickRotated(generatedByCity[city.key] || [], 6, city.key);
  const sameState = CITIES.filter(c => c.key !== city.key && c.state === city.state);
  const nearbyCities = pickRotated(sameState.length >= 4 ? sameState : CITIES.filter(c => c.key !== city.key), 8, city.key);
  const nearest = nearestCities(city, CITIES, 3);
  const crumbs = [{ label: "Home", to: "/" }, { label: "Service Areas", to: "/#service-areas" }, { label: `${city.name}, ${city.state}`, to: `/city/${city.key}` }];

  useSEO({
    title: city.seoTitle || cityPageTitle(city.name, city.state),
    description: city.seoDescription || `Commercial glass door & window repair in ${city.name}, ${city.state} — storefront glass, commercial doors, emergency board-up, and more. Licensed, insured, same-day service. Call ${PHONE}.`,
    path: `/city/${city.key}`,
  });
  useJsonLd([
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
  ]);

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>Commercial Glass Services in {city.name}, {city.state}</h1>
          <p>Businesses in {city.name} depend on clean, secure storefront glass to attract customers and protect their assets. We provide fast, professional glass repair and installation throughout {city.name} and {city.county}.</p>
        </div>
      </div>

      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 10, marginBottom: 24 }}>
                {[1, 2, 3, 4].map(i => (
                  <PhotoBox key={i} label={`${city.name} job photo ${i}`} style={{ minHeight: 130, borderRadius: 6 }} src={[P.sf4, P.act2, P.dr2, P.res1][i-1] || P.sf5} />
                ))}
              </div>

              <h2>Commercial Glass Services in {city.name}</h2>
              <p>Businesses in {city.name} depend on clean, secure storefront glass to attract customers and protect their assets. Our commercial glass services in {city.name} include everything from <Link to="/service/emergency-boardup">emergency board-up</Link> to full storefront installation.</p>
              {city.key === "washington-dc" && <p>Need <Link to="/service/storefront-glass">storefront glass repair in DC</Link> specifically? We work within the District's building and historic-preservation requirements for downtown and neighborhood retail storefronts alike.</p>}
              {city.blurb && <p>{city.blurb}</p>}
              {CITY_LOCAL_DETAIL[city.key] && <p>{CITY_LOCAL_DETAIL[city.key]}</p>}
              {nearest.length > 0 && (
                <p>Also serving nearby: {nearest.map((c, i) => (
                  <span key={c.key}>{i > 0 && ", "}<Link to={`/city/${c.key}`}>{c.name}, {c.state}</Link></span>
                ))}.</p>
              )}

              <div className="city-services">
                {COMMERCIAL_SERVICES.map(s => (
                  <Link key={s.key} to={`/service/${s.key}`} className="city-service-item">
                    <h4>{s.name}</h4>
                    <p>Professional service for {city.name} businesses</p>
                  </Link>
                ))}
              </div>

              <h2 style={{ marginTop: 32 }}>Also Serving {city.name} Homeowners</h2>
              <p>
                We also do residential glass work in {city.name} — see our <Link to="/foggy-window">foggy window repair</Link> services
                {" "}or <Link to="/service/frameless-shower">frameless shower doors</Link>.
              </p>

              <h2 style={{ marginTop: 32 }}>Why {city.name} Businesses Choose Us</h2>
              <ul>
                <li>Fastest response time in {city.county}</li>
                <li>Same-day commercial glass repair available</li>
                <li>24/7 emergency board-up for {city.name} businesses</li>
                <li>Licensed, insured, and locally operated</li>
                <li>Free estimates with no obligation</li>
                <li>Hundreds of completed jobs in {city.name} and surrounding area</li>
              </ul>
              <p>Ready to get started? <Link to="/contact">Request a free quote</Link> for your {city.name} property, or call us for 24/7 <Link to="/service/emergency-boardup">emergency glass repair</Link>.</p>
              <p>If a storefront or entry door is the issue, our <Link to="/service/commercial-door">commercial glass door repair</Link> team serves {city.name} businesses with same-day service and free on-site estimates.</p>

              {featuredServices.length > 0 && (
                <>
                  <h2 style={{ marginTop: 32 }}>Featured Services in {city.name}</h2>
                  <p>Local guides for glass repair services in {city.name}:</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 12 }}>
                    {featuredServices.map(p => (
                      <Link key={p.slug} to={`/pages/${p.slug}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        {p.title} <span style={{ color: "#1E88E5" }}>→</span>
                      </Link>
                    ))}
                  </div>
                </>
              )}

              <h2 style={{ marginTop: 32 }}>Other Service Areas Near {city.name}</h2>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                {nearbyCities.map(c => (
                  <Link key={c.key} to={`/city/${c.key}`} style={{ background: "#F0F7FF", color: "#0F4C81", padding: "6px 14px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer", border: "1px solid #c5dff8" }}>{c.name}</Link>
                ))}
              </div>

              {TOP_CITY_FAQ_KEYS.has(city.key) && (
                <>
                  <h2 style={{ marginTop: 32 }}>Frequently Asked Questions</h2>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {genericCityFaq(city).map((f, i) => (
                      <details key={i} style={{ border: "1px solid #e0e8f0", borderRadius: 6, padding: "12px 16px" }}>
                        <summary style={{ fontWeight: 700, cursor: "pointer" }}>{f.q}</summary>
                        <p style={{ marginTop: 8, fontSize: 14 }}>{f.a}</p>
                      </details>
                    ))}
                  </div>
                </>
              )}
            </div>

            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Serving {city.name}</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 16 }}>Free Estimates • Same-Day Available</p>
                <ul className="sidebar-list">
                  <li>Licensed &amp; Insured</li>
                  <li>Emergency 24/7</li>
                  <li>Free Estimates</li>
                  <li>All Brands</li>
                </ul>
              </div>
              <div className="sidebar-card" style={{ background: "#1a2332" }}>
                <h3>All Service Areas</h3>
                <div className="cities-list">
                  {CITIES.map(c => <Link key={c.key} to={`/city/${c.key}`} style={{ background: city.key === c.key ? "rgba(255,215,0,0.3)" : undefined }}>{c.name}</Link>)}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="cta-section">
        <div className="container">
          <h2>Glass Repair in {city.name}?</h2>
          <p>Call now for a free estimate. We're your local glass repair experts in {city.name}, {city.county}.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Get Free Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

const GAL_TABS = [
  { k: "all",        l: "All Projects" },
  { k: "storefront", l: "Storefronts" },
  { k: "emergency",  l: "Emergency Board-Up" },
  { k: "doors",      l: "Commercial Doors" },
  { k: "residential",l: "Residential" },
  { k: "shower",     l: "🚿 Shower Doors" },
  { k: "action",     l: "Team at Work" },
];

// Map each tab to real P keys
const GAL_PHOTO_MAP = {
  storefront: ["hero1","hero2","hero3","sf1","sf2","sf3","sf5","sf6","sf7","sf9","sf10"],
  emergency:  ["em1","em2","em3","em4","em5","em6","em7","em8"],
  doors:      ["sf8","dr1","dr2","dr3","dr4","dr5","dr6","dr7","dr8"],
  residential:["res1","res2","res3","res4","res5","res6","res7","res8","res9","res10","res11","res12"],
  shower:     ["sh_hero1","sh_hero2","sh_hero3","sh_encl1","sh_encl2","sh_encl3","sh_repair1","sh_repair2","sh_repair3","sh_gal1","sh_gal2","sh_gal3"],
  action:     ["act1","act2","act3","act4","act5","act6","act7","act8"],
};
GAL_PHOTO_MAP.all = [
  ...GAL_PHOTO_MAP.storefront,
  ...GAL_PHOTO_MAP.emergency,
  ...GAL_PHOTO_MAP.doors,
  ...GAL_PHOTO_MAP.residential,
  ...GAL_PHOTO_MAP.shower,
  ...GAL_PHOTO_MAP.action,
];

const GAL_ALT = {
  hero1:"Completed full-height commercial glass wall installation",
  hero2:"Commercial glass wall exterior with service van",
  hero3:"Suite R8 commercial door repair completed",
  sf1:"Alo Yoga luxury retail storefront doors",
  sf2:"Solidcore storefront glass completed",
  sf3:"Aritzia double glass doors",
  sf5:"Solidcore sliding glass door",
  sf6:"H&M storefront glass wall",
  sf7:"Bluemercury storefront glass",
  sf8:"Stainless steel commercial door",
  sf9:"Dunkin Donuts door completed",
  sf10:"Solidcore storefront doors",
  em1:"Emergency board-up at Coffee & More",
  em2:"Retail store board-up service",
  em3:"Commercial board-up — door secured",
  em4:"Board-up from inside view",
  em5:"Board-up exterior completed",
  em6:"Retail store board-up — night job",
  em7:"Window board-up service",
  em8:"Storefront board-up service",
  dr1:"Solidcore door installation in progress",
  dr2:"Commercial door work at retail location",
  dr3:"Hollister storefront door service",
  dr4:"Solidcore commercial door",
  dr5:"Panda Express storefront",
  dr6:"Dunkin door service",
  dr7:"Storefront door installation",
  dr8:"Door frame assembly",
  res1:"Arch window replacement — exterior",
  res2:"Arch window with crystal chandelier — completed",
  res3:"Arch transom window — interior",
  res4:"Residential window glass replacement",
  res5:"Sliding glass door — exterior",
  res6:"Sliding glass door — interior",
  res7:"Sliding door replacement completed",
  res8:"Sliding glass door repair",
  res9:"Residential window — clean install",
  res10:"Window glass replacement completed",
  res11:"Interior sliding door view",
  res12:"Interior window replacement",
  act1:"Technician installing glass at Target",
  act2:"Target window installation — wide shot",
  act3:"Full-height glass wall with scaffolding",
  act4:"Work van on site — glass wall project",
  act5:"Technician on scaffold — residential window wall",
  act6:"Solidcore door installation work",
  act7:"Measuring glass — precision work",
  act8:"Door hardware installation detail",
};

function GalleryPage() {
  useSEO({
    title: `Project Gallery | ${COMPANY} | ${PHONE}`,
    description: "Real commercial glass, storefront, emergency board-up, and residential window repair projects completed throughout Northern Virginia, Washington DC, and Maryland.",
    path: "/gallery",
  });
  useJsonLd([breadcrumbJsonLd([{ label: "Home", to: "/" }, { label: "Gallery", to: "/gallery" }])]);
  const [tab, setTab] = useState("all");
  const [lightbox, setLightbox] = useState(null);

  const keys = (GAL_PHOTO_MAP[tab] || GAL_PHOTO_MAP.all).filter(k => P[k]);

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <h1>Project Gallery</h1>
          <p>Real work from real Northern Virginia projects — commercial glass, storefronts, emergency board-up, residential windows, and more. Click any photo to enlarge.</p>
        </div>
      </div>

      <section className="section">
        <div className="container">
          {/* TABS */}
          <div className="gallery-tabs">
            {GAL_TABS.map(t => (
              <button key={t.k} className={`gtab ${tab === t.k ? "active" : ""}`} onClick={() => setTab(t.k)}>
                {t.l}
              </button>
            ))}
          </div>

          <p style={{ marginBottom: 20, fontSize: 13, color: "#666", fontWeight: 600 }}>
            📷 {keys.length} real project photos — Northern Virginia glass repair
          </p>

          {/* PHOTO GRID */}
          <div className="gallery-grid">
            {keys.map((key, i) => (
              <div
                key={key}
                onClick={() => setLightbox(key)}
                style={{
                  aspectRatio: "4/3",
                  borderRadius: 8,
                  overflow: "hidden",
                  cursor: "pointer",
                  position: "relative",
                  boxShadow: "0 2px 8px rgba(0,0,0,0.12)",
                  transition: "transform 0.2s, box-shadow 0.2s",
                }}
                onMouseEnter={e => { e.currentTarget.style.transform = "scale(1.03)"; e.currentTarget.style.boxShadow = "0 8px 28px rgba(0,0,0,0.22)"; }}
                onMouseLeave={e => { e.currentTarget.style.transform = "scale(1)"; e.currentTarget.style.boxShadow = "0 2px 8px rgba(0,0,0,0.12)"; }}
              >
                <Photo
                  src={P[key]}
                  alt={GAL_ALT[key] || "Glass repair project Northern Virginia"}
                  style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
                />
                <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, background: "linear-gradient(transparent, rgba(0,0,0,0.55))", padding: "20px 10px 8px", color: "#fff", fontSize: 11, fontWeight: 600 }}>
                  {GAL_ALT[key] || "Glass repair project"}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* LIGHTBOX */}
      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.92)", zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}
        >
          <button onClick={() => setLightbox(null)} style={{ position: "absolute", top: 16, right: 20, background: "none", border: "none", color: "#fff", fontSize: 36, cursor: "pointer", lineHeight: 1 }}>✕</button>
          <Photo
            src={P[lightbox]}
            alt={GAL_ALT[lightbox]}
            style={{ maxWidth: "100%", maxHeight: "90vh", objectFit: "contain", borderRadius: 8, boxShadow: "0 0 60px rgba(0,0,0,0.5)" }}
            onClick={e => e.stopPropagation()}
            loading="eager"
          />
          <div style={{ position: "absolute", bottom: 20, left: 0, right: 0, textAlign: "center", color: "rgba(255,255,255,0.8)", fontSize: 13, fontWeight: 600 }}>
            {GAL_ALT[lightbox]} · Tap outside to close
          </div>
        </div>
      )}

      <div className="cta-section">
        <div className="container">
          <h2>Ready to Start Your Project?</h2>
          <p>Call now for a free estimate. We serve all of Northern Virginia.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
          </div>
        </div>
      </div>
    </>
  );
}

function blogImage(key) {
  return (
    key === 'how-to-choose' ? P.sf1 :
    key === 'emergency-boardup-guide' ? P.em1 :
    key === 'frameless-shower-cost' ? P.sh_hero1 :
    key === 'storefront-glass-types' ? P.sf3 :
    key === 'maintain-commercial-doors' ? P.dr1 :
    key === 'nova-glass-laws' ? P.sf8 : P.hero1
  );
}

function BlogPage({ setPage }) {
  useSEO({
    title: `Glass Repair Tips & Resources | ${COMPANY} Blog`,
    description: "Helpful guides on commercial glass repair, emergency board-up, storefront glass, and shower doors for Northern Virginia, DC & Maryland business owners and homeowners.",
    path: "/blog",
  });
  useJsonLd([breadcrumbJsonLd([{ label: "Home", to: "/" }, { label: "Blog", to: "/blog" }])]);
  return (
    <>
      <div className="page-hero">
        <div className="container">
          <h1>Glass Repair Tips &amp; Resources</h1>
          <p>Helpful guides for Northern Virginia business owners and homeowners about commercial glass, storefront repair, and residential windows.</p>
        </div>
      </div>
      <section className="section">
        <div className="container">
          <div className="blog-grid">
            {BLOG_POSTS.map(p => (
              <Link key={p.key} to={`/blog/${p.key}`} className="blog-card">
                <div className="blog-img" style={{padding:0,overflow:"hidden",height:200}}>
                  <Photo src={blogImage(p.key)} alt={p.title} style={{width:"100%",height:"100%",objectFit:"cover",display:"block"}} />
                </div>
                <div className="blog-content">
                  <div className="blog-cat">{p.cat}</div>
                  <h3>{p.title}</h3>
                  <div className="blog-date">{p.date}</div>
                  <p style={{ fontSize: 12, color: "#666", marginTop: 8, lineHeight: 1.6 }}>{p.excerpt}</p>
                  <span style={{ display: "inline-block", marginTop: 12, fontSize: 12, fontWeight: 700, color: "#1E88E5" }}>Read Article →</span>
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}

function BlogPostRoute() {
  const { key } = useParams();
  const post = BLOG_POSTS.find(p => p.key === key);
  if (!post) return <NotFoundPage />;
  return <BlogPostPage post={post} />;
}

function BlogPostPage({ post }) {
  const crumbs = [{ label: "Home", to: "/" }, { label: "Blog", to: "/blog" }, { label: post.title, to: `/blog/${post.key}` }];
  const relatedServices = (post.related || []).map(key => ALL_SERVICES.find(s => s.key === key)).filter(Boolean);

  useSEO({
    title: `${post.title} | ${COMPANY} Blog`,
    description: post.excerpt,
    path: `/blog/${post.key}`,
  });
  useJsonLd([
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
  ]);

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>{post.title}</h1>
          <p>{post.date} · {post.cat}</p>
        </div>
      </div>
      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">
              <div style={{ borderRadius: 8, overflow: "hidden", marginBottom: 24, maxHeight: 320 }}>
                <Photo src={blogImage(post.key)} alt={post.title} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
              </div>
              {(post.sections || []).map((s, i) => (
                <div key={i}>
                  <h2>{s.heading}</h2>
                  <p>{s.body}</p>
                </div>
              ))}
              <p>Have a question about your specific situation? <Link to="/contact">Request a free quote</Link> and we'll walk you through it.</p>

              {relatedServices.length > 0 && (
                <>
                  <h2>Related Services</h2>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {relatedServices.map(s => (
                      <Link key={s.key} to={`/service/${s.key}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        {s.name} <span style={{ color: "#1E88E5" }}>→</span>
                      </Link>
                    ))}
                  </div>
                </>
              )}
            </div>
            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Get a Free Estimate</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 16 }}>Free Estimates • Fast Response • Same-Day Available</p>
                <ul className="sidebar-list">
                  <li>Licensed &amp; Insured</li>
                  <li>No Hidden Fees</li>
                  <li>Serving NoVA, DC &amp; Maryland</li>
                </ul>
              </div>
              <div className="sidebar-card" style={{ background: "#1a2332" }}>
                <h3>More Articles</h3>
                <div className="cities-list">
                  {BLOG_POSTS.filter(p => p.key !== post.key).slice(0, 5).map(p => (
                    <Link key={p.key} to={`/blog/${p.key}`}>{p.title}</Link>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      <div className="cta-section">
        <div className="container">
          <h2>Have a Glass Repair Question?</h2>
          <p>Call now for a fast, free estimate. We serve Northern Virginia, Washington DC, and Maryland.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

function ContactForm() {
  const [status, setStatus] = useState("idle");
  const [formData, setFormData] = useState({ name: "", phone: "", email: "", service: "", city: "", message: "" });

  function handleChange(e) {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setStatus("sending");
    try {
      const res = await fetch("https://formspree.io/f/mojzknjv", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify(formData),
      });
      if (res.ok) { setStatus("success"); setFormData({ name: "", phone: "", email: "", service: "", city: "", message: "" }); }
      else { setStatus("error"); }
    } catch { setStatus("error"); }
  }

  if (status === "success") {
    return (
      <div style={{ background: "#e8f5e9", border: "2px solid #2e7d32", borderRadius: 10, padding: "32px 24px", textAlign: "center" }}>
        <div style={{ fontSize: 48, marginBottom: 12 }}>✅</div>
        <div style={{ fontFamily: "Barlow Condensed", fontSize: 24, fontWeight: 800, color: "#2e7d32", marginBottom: 8 }}>Request Sent!</div>
        <p style={{ color: "#333", marginBottom: 16 }}>Thank you! We typically respond within 1 hour during business hours.</p>
        <p style={{ color: "#555", fontSize: 14 }}>For immediate help call <a href="tel:+12029292890" style={{ color: "#0F4C81", fontWeight: 700 }}>(202) 929-2890</a></p>
        <button style={{ marginTop: 16, background: "#0F4C81", color: "#fff", border: "none", borderRadius: 6, padding: "10px 24px", cursor: "pointer", fontWeight: 700 }} onClick={() => setStatus("idle")}>Send Another Request</button>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="form-group"><label>Your Name *</label><input type="text" name="name" required placeholder="John Smith" value={formData.name} onChange={handleChange} /></div>
      <div className="form-group"><label>Phone Number *</label><input type="tel" name="phone" required placeholder="(202) 555-0000" value={formData.phone} onChange={handleChange} /></div>
      <div className="form-group"><label>Email Address</label><input type="email" name="email" placeholder="you@example.com" value={formData.email} onChange={handleChange} /></div>
      <div className="form-group"><label>Service Needed</label><select name="service" value={formData.service} onChange={handleChange}><option value="">Select a service...</option>{ALL_SERVICES.map(s => <option key={s.key} value={s.name}>{s.name}</option>)}</select></div>
      <div className="form-group"><label>City / Location</label><select name="city" value={formData.city} onChange={handleChange}><option value="">Select your city...</option>{CITIES.map(c => <option key={c.key} value={c.name}>{c.name}</option>)}</select></div>
      <div className="form-group"><label>Describe the Issue *</label><textarea name="message" required placeholder="Please describe what needs to be repaired or replaced..." value={formData.message} onChange={handleChange} /></div>
      {status === "error" && (<div style={{ background: "#ffebee", border: "1px solid #c62828", borderRadius: 6, padding: "10px 14px", marginBottom: 12, color: "#c62828", fontSize: 14 }}>Something went wrong. Please call us at <a href="tel:+12029292890" style={{ color: "#c62828", fontWeight: 700 }}>(202) 929-2890</a> or try again.</div>)}
      <button className="form-submit" type="submit" disabled={status === "sending"}>{status === "sending" ? "⏳ Sending..." : "📨 Send My Request"}</button>
      <p style={{ fontSize: 11, color: "#888", marginTop: 10, textAlign: "center" }}>We typically respond within 1 hour. Or call: <a href="tel:+12029292890" style={{color:"#0F4C81",fontWeight:700}}>(202) 929-2890</a></p>
    </form>
  );
}

// Plain, factual company page AI tools can quote directly -- who we are,
// what we do and don't do, area served, and contact info. Years in business
// and license number are deliberately left out rather than invented; see PR
// description for these as TODOs.
function AboutPage() {
  const crumbs = [{ label: "Home", to: "/" }, { label: "About Us", to: "/about" }];
  useSEO({
    title: `About Us | ${COMPANY}`,
    description: `${COMPANY} provides commercial and residential glass and door repair throughout Northern Virginia, Washington DC, and Maryland. Licensed and insured. Call ${PHONE}.`,
    path: "/about",
  });
  useJsonLd([breadcrumbJsonLd(crumbs)]);

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>About {COMPANY}</h1>
          <p>Plain facts about who we are, what we do, and where we work.</p>
        </div>
      </div>
      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">
              <h2>Who We Are</h2>
              <p>{COMPANY} is a licensed and insured commercial and residential glass and door repair company serving Northern Virginia, Washington DC, and Maryland.</p>

              <h2>What We Do</h2>
              <p>We repair and replace commercial glass doors, storefront glass, commercial door hardware (closers, hinges, pivots, locks, panic bars), emergency board-up, and commercial window glass. On the residential side, we repair foggy and failed-seal double- and triple-pane windows, and install frameless shower doors and shower enclosures.</p>

              <h2>What We Don't Do</h2>
              <p>We don't sell or install new-construction window systems for ground-up builds, and we don't offer general contracting services outside of glass, door, and glazing work.</p>

              <h2>Where We Work</h2>
              <p>We serve commercial and residential properties throughout Northern Virginia, Washington DC, and Maryland, including Alexandria, Arlington, Fairfax, McLean, Tysons, Bethesda, and the surrounding communities listed on our <Link to="/#service-areas">service areas</Link> page.</p>

              <h2>Licensed &amp; Insured</h2>
              <p>We are licensed and insured for commercial and residential glass and door repair work.</p>

              <h2>Contact</h2>
              <p>Call <a href={PHONE_HREF}>{PHONE}</a> or <Link to="/contact">request a free estimate online</Link>.</p>
            </div>
          </div>
        </div>
      </section>
      <div className="cta-section">
        <div className="container">
          <h2>Have a Question?</h2>
          <p>Call now or request a free estimate.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

function ContactPage() {
  useSEO({
    title: `Contact Us | Free Estimate | ${COMPANY} | ${PHONE}`,
    description: "Request a free commercial or residential glass repair estimate in Northern Virginia, Washington DC, or Maryland. We typically respond within an hour during business hours.",
    path: "/contact",
  });
  useJsonLd([breadcrumbJsonLd([{ label: "Home", to: "/" }, { label: "Contact Us", to: "/contact" }])]);
  return (
    <>
      <div className="page-hero">
        <div className="container">
          <h1>Contact Us</h1>
          <p>Request a free estimate or ask a question. We respond fast — usually within the hour during business hours.</p>
        </div>
      </div>
      <section className="section">
        <div className="container">
          <div className="contact-grid">
            <div className="contact-info">
              <h3>Get In Touch</h3>
              <div className="contact-row">
                <div className="contact-icon">📞</div>
                <div>
                  <div className="contact-label">Phone (Call or Text)</div>
                  <div className="contact-val"><a href={PHONE_HREF} style={{ color: "#0F4C81", fontWeight: 700 }}>{PHONE}</a></div>
                </div>
              </div>
              <div className="contact-row">
                <div className="contact-icon">📧</div>
                <div>
                  <div className="contact-label">Email</div>
                  <div className="contact-val">commercialglassdmv@gmail.com</div>
                </div>
              </div>
              <div className="contact-row">
                <div className="contact-icon">🕐</div>
                <div>
                  <div className="contact-label">Hours</div>
                  <div className="contact-val">Mon–Sat: 7am–7pm<br /><span style={{ color: "#C0392B", fontWeight: 700 }}>Emergency: 24/7</span></div>
                </div>
              </div>
              <div className="contact-row">
                <div className="contact-icon">📍</div>
                <div>
                  <div className="contact-label">Service Area</div>
                  <div className="contact-val">All of Northern Virginia</div>
                </div>
              </div>
              <div style={{ background: "#C0392B", color: "#fff", borderRadius: 8, padding: "20px", marginTop: 24 }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 20, fontWeight: 800, textTransform: "uppercase", marginBottom: 8 }}>🚨 Emergency? Call Now</div>
                <div style={{ fontSize: 13, color: "rgba(255,255,255,0.85)", marginBottom: 12 }}>For broken storefronts, vandalism, or urgent glass repairs — we respond 24/7.</div>
                <a href={PHONE_HREF} style={{ fontFamily: "Barlow Condensed", fontSize: 26, fontWeight: 900, color: "#FFD700" }}>{PHONE}</a>
              </div>
            </div>
            <div className="contact-form">
              <h3>Request a Free Estimate</h3>
              <div className="form-group">
                <label>Your Name</label>
                <input type="text" placeholder="John Smith" />
              </div>
              <div className="form-group">
                <label>Phone Number</label>
                <input type="tel" placeholder="(202) 555-0000" />
              </div>
              <div className="form-group">
                <label>Email Address</label>
                <input type="email" placeholder="you@example.com" />
              </div>
              <div className="form-group">
                <label>Service Needed</label>
                <select>
                  <option>Select a service...</option>
                  {ALL_SERVICES.map(s => <option key={s.key}>{s.name}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label>City / Location</label>
                <select>
                  <option>Select your city...</option>
                  {CITIES.map(c => <option key={c.key}>{c.name}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label>Describe the Issue</label>
                <textarea placeholder="Please describe what needs to be repaired or replaced..." />
              </div>
              <button className="form-submit" onClick={(e) => { e.preventDefault(); alert("Thank you! We will contact you within 1 hour during business hours. For immediate assistance call (202) 929-2890."); }}>📨 Send My Request</button>
              <p style={{ fontSize: 11, color: "#888", marginTop: 10, textAlign: "center" }}>We typically respond within 1 hour during business hours. Or call us directly: <a href="tel:+12029292890" style={{color:"#0F4C81",fontWeight:700}}>(202) 929-2890</a></p>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

function FoggyWindowPage({ setPage }) {
  const [openFaq, setOpenFaq] = useState(null);
  const crumbs = [{ label: "Home", to: "/" }, { label: "Foggy Window Repair", to: "/foggy-window" }];

  useSEO({
    title: `Foggy Window Repair & Broken Seal Replacement | Northern Virginia | ${PHONE}`,
    description: "Foggy, cloudy, or hazy windows? We replace only the failed insulated glass unit (IGU) — no full window replacement needed. Save 60–80%. Free estimates throughout Northern Virginia.",
    path: "/foggy-window",
  });
  useJsonLd([
    breadcrumbJsonLd(crumbs),
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: FOGGY_FAQS.map(f => ({
        "@type": "Question",
        name: f.q,
        acceptedAnswer: { "@type": "Answer", text: f.a },
      })),
    },
  ]);

  const foggyServices = [
    { icon: "🌫️", name: "Foggy Window Repair", desc: "Cloudy or hazy windows from failed seals — we fix it without replacing the whole window." },
    { icon: "🔧", name: "Failed Window Seal Repair", desc: "Broken seal letting moisture in between panes? We replace the insulated glass unit." },
    { icon: "💧", name: "Condensation Between Panes", desc: "Moisture trapped inside your double pane windows — we remove and replace the IGU." },
    { icon: "🪟", name: "Double Pane Glass Replacement", desc: "Replace only the glass unit inside your existing frame. No full window replacement needed." },
    { icon: "🏠", name: "Triple Pane Replacement", desc: "Expert triple pane IGU replacement for maximum energy performance." },
    { icon: "⚡", name: "Low-E Glass Upgrade", desc: "Replace old glass with energy-efficient Low-E glass — lower bills, less UV damage." },
    { icon: "🔍", name: "Insulated Glass Unit (IGU)", desc: "We order custom-cut IGUs to match any window size, shape, or brand." },
  ];
  return (
    <>
      <div style={{ background: "linear-gradient(135deg,#0F4C81,#1a3a5c)", color: "#fff", padding: "48px 16px" }}>
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "rgba(255,215,0,0.15)", border: "1px solid rgba(255,215,0,0.4)", color: "#FFD700", fontSize: 11, fontWeight: 700, letterSpacing: "1px", padding: "5px 14px", borderRadius: 20, marginBottom: 16, textTransform: "uppercase" }}>🪟 Northern Virginia Foggy Window Experts</div>
          <h1 style={{ fontFamily: "Barlow Condensed", fontSize: "clamp(28px,6vw,52px)", fontWeight: 900, textTransform: "uppercase", lineHeight: 1.05, marginBottom: 16 }}>
            Foggy Window Repair &amp; <span style={{ color: "#FFD700" }}>Broken Seal</span> Replacement
          </h1>
          <p style={{ fontSize: 16, lineHeight: 1.7, color: "rgba(255,255,255,0.88)", maxWidth: 620, marginBottom: 20 }}>
            Cloudy, foggy, or hazy windows are caused by a failed window seal — not dirty glass. We replace only the insulated glass unit (IGU), restoring crystal-clear views and energy efficiency without replacing your entire window.
          </p>
          <div style={{ background: "rgba(255,215,0,0.15)", border: "2px solid #FFD700", borderRadius: 8, padding: "16px 20px", marginBottom: 24, maxWidth: 620 }}>
            <div style={{ fontFamily: "Barlow Condensed", fontSize: 20, fontWeight: 900, color: "#FFD700", textTransform: "uppercase", marginBottom: 6 }}>💰 Save Hundreds — Don't Replace the Whole Window</div>
            <p style={{ fontSize: 14, color: "rgba(255,255,255,0.9)", lineHeight: 1.6 }}>Most foggy windows do NOT need full window replacement. In many cases we can replace only the insulated glass unit, saving homeowners hundreds or even thousands of dollars.</p>
          </div>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <a href={PHONE_HREF} className="btn-primary">📞 Call (202) 929-2890</a>
            <Link to="/contact" className="btn-secondary">Get Free Estimate →</Link>
          </div>
          <div style={{ display: "flex", gap: 24, marginTop: 32, paddingTop: 24, borderTop: "1px solid rgba(255,255,255,0.15)", flexWrap: "wrap" }}>
            {[["IGU-Only", "Replacement"], ["Same-Day", "Service Avail."], ["All Window", "Brands"], ["Free", "Estimates"]].map(([a, b]) => (
              <div key={a} style={{ display: "flex", flexDirection: "column" }}>
                <strong style={{ fontFamily: "Barlow Condensed", fontSize: 26, fontWeight: 900, color: "#FFD700", lineHeight: 1 }}>{a}</strong>
                <span style={{ fontSize: 11, color: "rgba(255,255,255,0.7)", fontWeight: 600 }}>{b}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <section className="section section-alt">
        <div className="container">
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 40, alignItems: "start" }}>
            <div>
              <div className="section-title">What Causes Foggy Windows?</div>
              <p style={{ fontSize: 14, lineHeight: 1.8, color: "#444", marginBottom: 14 }}>Foggy, cloudy, or hazy windows are caused by <strong>failed window seals</strong> — not dirty glass. Modern double and triple pane windows contain an insulated glass unit (IGU) filled with argon gas between two or three panes of glass.</p>
              <p style={{ fontSize: 14, lineHeight: 1.8, color: "#444", marginBottom: 14 }}>Over time, the seal around the IGU breaks down due to age, temperature cycling, and UV exposure. Once the seal fails, outside air and <strong>moisture infiltrates between the panes</strong>. This trapped moisture creates condensation — that foggy, wet appearance you see inside the glass.</p>
              <p style={{ fontSize: 14, lineHeight: 1.8, color: "#444", marginBottom: 20 }}>The glass itself is typically undamaged. The frame is fine. Only the insulated glass unit needs to be replaced — and that's exactly what we do throughout Northern Virginia.</p>
              <div style={{ background: "#0F4C81", color: "#fff", borderRadius: 8, padding: "16px 20px" }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 18, fontWeight: 800, textTransform: "uppercase", marginBottom: 8 }}>Signs Your Window Seal Has Failed</div>
                {["Foggy or hazy appearance between panes", "Condensation you can't wipe away", "Moisture or water droplets inside glass", "Cloudy film that wasn't there before", "White mineral deposits on interior glass surface", "Visible distortion when looking through the window"].map(s => (
                  <div key={s} style={{ fontSize: 13, marginBottom: 5, display: "flex", gap: 8 }}><span style={{ color: "#FFD700" }}>✓</span>{s}</div>
                ))}
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 12 }}>
              <div style={{ background: "#fff", border: "1px solid #e0e8f0", borderRadius: 8, padding: 20, borderLeft: "4px solid #C0392B" }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 16, fontWeight: 800, color: "#C0392B", textTransform: "uppercase", marginBottom: 6 }}>❌ What You Don't Need</div>
                <p style={{ fontSize: 13, color: "#666", lineHeight: 1.6 }}>Full window replacement — frame, sash, everything — which costs $500–$1,500+ per window and requires a contractor.</p>
              </div>
              <div style={{ background: "#fff", border: "1px solid #e0e8f0", borderRadius: 8, padding: 20, borderLeft: "4px solid #27ae60" }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 16, fontWeight: 800, color: "#27ae60", textTransform: "uppercase", marginBottom: 6 }}>✅ What You Do Need</div>
                <p style={{ fontSize: 13, color: "#666", lineHeight: 1.6 }}>Insulated glass unit (IGU) replacement only — we swap out just the glass inside your existing frame. Cost: $150–$400 per window.</p>
              </div>
              <div style={{ background: "#FFD700", borderRadius: 8, padding: 20 }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 16, fontWeight: 800, color: "#0F4C81", textTransform: "uppercase", marginBottom: 6 }}>💰 Average Savings</div>
                <p style={{ fontSize: 13, color: "#0F4C81", lineHeight: 1.6, fontWeight: 600 }}>Homeowners save 60–80% by replacing only the glass unit vs. the full window. On a 10-window home, that's often $5,000–$10,000 saved.</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <div className="section-title">Foggy Window &amp; Residential Glass Services</div>
          <div className="section-sub">We serve homeowners throughout Northern Virginia with fast, affordable foggy window repair and insulated glass replacement.</div>
          <div className="services-grid">
            {foggyServices.map(s => (
              <div key={s.name} className="service-card">
                <div className="service-icon">{s.icon}</div>
                <h3>{s.name}</h3>
                <p>{s.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section section-alt">
        <div className="container">
          <div className="section-title">How Our Foggy Window Repair Process Works</div>
          <div className="section-sub">Simple, fast, and affordable. Most jobs completed in 1–2 visits.</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(220px,1fr))", gap: 20 }}>
            {[
              { step: "1", title: "Free Estimate", desc: "We visit your home, assess the failed seals, and give you an honest quote — no obligation." },
              { step: "2", title: "Custom Glass Order", desc: "We measure and order custom-cut insulated glass units to exactly match your windows." },
              { step: "3", title: "Fast Installation", desc: "We return and install your new IGUs. Most windows take 30–60 minutes each." },
              { step: "4", title: "Crystal Clear Results", desc: "Your windows look brand new — clear, fog-free, and energy-efficient." },
            ].map(s => (
              <div key={s.step} style={{ background: "#fff", border: "1px solid #e8ecf0", borderRadius: 8, padding: "28px 24px 24px", position: "relative" }}>
                <div style={{ position: "absolute", top: -14, left: 20, background: "#0F4C81", color: "#FFD700", fontFamily: "Barlow Condensed", fontSize: 22, fontWeight: 900, width: 36, height: 36, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center" }}>{s.step}</div>
                <h3 style={{ fontFamily: "Barlow Condensed", fontSize: 18, fontWeight: 800, color: "#0F4C81", textTransform: "uppercase", marginBottom: 8, marginTop: 6 }}>{s.title}</h3>
                <p style={{ fontSize: 13, color: "#666", lineHeight: 1.6 }}>{s.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <div className="section-title">Residential Glass Repair — Real Projects</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(200px,1fr))", gap: 12 }}>
            {[P.res1, P.res2, P.res3, P.res4, P.res5, P.res6, P.res7, P.res8].filter(Boolean).map((src, i) => (
              <div key={i} style={{ aspectRatio: "4/3", borderRadius: 8, overflow: "hidden" }}>
                <Photo src={src} alt="Residential window glass repair Northern Virginia" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section section-alt">
        <div className="container">
          <div className="section-title">Foggy Window FAQ</div>
          <div className="section-sub">Common questions about foggy window repair and insulated glass replacement in Northern Virginia.</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 800 }}>
            {FOGGY_FAQS.map((faq, i) => (
              <div key={i} style={{ background: "#fff", border: "1px solid #e8ecf0", borderRadius: 8, overflow: "hidden" }}>
                <div onClick={() => setOpenFaq(openFaq === i ? null : i)} style={{ padding: "16px 20px", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", fontFamily: "Barlow Condensed", fontSize: 16, fontWeight: 800, color: "#0F4C81", textTransform: "uppercase" }}>
                  <span>{faq.q}</span>
                  <span style={{ fontSize: 22, color: "#1E88E5", flexShrink: 0, marginLeft: 12 }}>{openFaq === i ? "−" : "+"}</span>
                </div>
                {openFaq === i && (
                  <div style={{ padding: "0 20px 16px", fontSize: 14, color: "#444", lineHeight: 1.8, borderTop: "1px solid #f0f0f0" }}>
                    <p style={{ marginTop: 12 }}>{faq.a}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <div className="section-title">Foggy Window Repair — Service Areas</div>
          <div className="section-sub">We serve homeowners throughout Northern Virginia. Click your city for local foggy window repair information.</div>
          <div className="areas-grid">
            {FOGGY_CITIES.map(c => (
              <Link key={c.key} to={`/foggy-city/${c.key}`} className="area-card">
                <h4>{c.name}</h4>
                <span>{c.county}</span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <div className="cta-section">
        <div className="container">
          <h2>Foggy Windows in Northern Virginia?</h2>
          <p>Most foggy windows do NOT need full replacement. Call now for a free estimate.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 (202) 929-2890</a>
            <Link to="/contact" className="btn-secondary">Request Free Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

function FoggyCityPage({ city, setPage }) {
  const services = ["Foggy window repair", "Broken window seal replacement", "Condensation between panes fix", "Double pane glass replacement", "Triple pane IGU replacement", "Low-E glass upgrade", "Residential window glass repair", "Insulated glass unit replacement"];
  const crumbs = [{ label: "Home", to: "/" }, { label: "Foggy Window Repair", to: "/foggy-window" }, { label: city.name, to: `/foggy-city/${city.key}` }];
  const faq = city.faq || [];

  useSEO({
    title: city.seoTitle || `Foggy Window & Glass Repair in ${city.name}, VA`,
    description: city.seoDescription || `Foggy or cloudy windows in ${city.name}, VA? We replace the failed insulated glass unit — no full window replacement needed. Serving ${city.landmarks}. Free estimates.`,
    path: `/foggy-city/${city.key}`,
  });
  useJsonLd([
    breadcrumbJsonLd(crumbs),
    faq.length > 0 && {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faq.map(f => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ]);

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>Foggy Window Repair &amp; Glass Replacement in {city.name}, VA</h1>
          <p>Professional foggy window repair and insulated glass unit replacement for homeowners near {city.landmarks}. We fix cloudy, hazy, and moisture-damaged windows without replacing the whole window.</p>
        </div>
      </div>
      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">
              <div style={{ background: "#FFD700", borderRadius: 8, padding: "18px 20px", marginBottom: 24 }}>
                <div style={{ fontFamily: "Barlow Condensed", fontSize: 18, fontWeight: 900, color: "#0F4C81", textTransform: "uppercase", marginBottom: 6 }}>💰 Save Hundreds in {city.name}</div>
                <p style={{ fontSize: 14, color: "#0F4C81", lineHeight: 1.6, fontWeight: 600 }}>Most foggy windows do NOT need full window replacement. In many cases we can replace only the insulated glass unit, saving {city.name} homeowners hundreds or even thousands of dollars.</p>
              </div>
              <h2>Foggy Window Repair in {city.name}</h2>
              <p>If you're seeing foggy, cloudy, or hazy glass in your {city.name} home, the problem is almost always a <strong>failed window seal</strong> — not dirty glass. Homeowners near {city.landmarks} call us when they notice condensation or moisture trapped between their window panes.</p>
              <p>The good news: in most cases, you don't need to replace the entire window. We replace only the <strong>insulated glass unit (IGU)</strong> inside your existing frame — saving {city.name} homeowners 60–80% compared to full window replacement.</p>
              <h2>Foggy Window Services in {city.name}</h2>
              <div className="city-services">
                {services.map(s => (
                  <div key={s} className="city-service-item">
                    <h4>{s}</h4>
                    <p>Professional service for {city.name} homeowners</p>
                  </div>
                ))}
              </div>
              <h2 style={{ marginTop: 28 }}>Why {city.name} Homes See This So Often</h2>
              <p>{city.housingNote}</p>
              <p>The Northern Virginia climate — with its hot humid summers and cold winters — puts significant stress on window seals everywhere in the region. Once the hermetic seal of your insulated glass unit fails, outside humid air enters between the panes and creates that characteristic foggy, cloudy appearance. This is 100% a <strong>broken window seal</strong> issue, not dirty glass — the condensation can't be cleaned away because it's <em>inside</em> the sealed unit.</p>
              {city.key === "alexandria" && (
                <>
                  <h2 style={{ marginTop: 28 }}>Glass-Only Replacement vs. Full Window Replacement in Alexandria</h2>
                  <p>When an Alexandria homeowner searches for window replacement, the window itself is usually fine — it's the sealed glass unit inside the frame that's failed. <strong>Glass-only replacement</strong> means we remove just the foggy insulated glass unit and install a new one in your existing frame, which is faster and less expensive than replacing the whole window, and doesn't disturb existing trim, siding, or (in Old Town's historic district) the exterior appearance your property may be required to preserve.</p>
                  <p><strong>Full window replacement</strong> makes more sense when the frame itself is damaged, rotted, or no longer operates properly — not just when the glass is foggy. If your frame is sound, there's usually no reason to replace the entire window just to fix cloudy glass. We inspect the frame on-site and give you a straight recommendation either way, rather than defaulting to the more expensive option.</p>
                </>
              )}
              {faq.length > 0 && (
                <>
                  <h2 style={{ marginTop: 28 }}>{city.name} Foggy Window FAQ</h2>
                  {faq.map(f => (
                    <div key={f.q} style={{ marginBottom: 16 }}>
                      <h3 style={{ fontSize: 15, color: "#0F4C81", marginBottom: 4 }}>{f.q}</h3>
                      <p>{f.a}</p>
                    </div>
                  ))}
                </>
              )}
              <h2 style={{ marginTop: 28 }}>Why {city.name} Homeowners Choose Us</h2>
              <ul>
                <li>We replace only the IGU — not the whole window — saving you money</li>
                <li>Same-day service available for {city.name} and {city.county}</li>
                <li>All window brands — Andersen, Pella, Marvin, Milgard, and more</li>
                <li>Free estimates with honest, upfront pricing</li>
                <li>Licensed and insured technicians</li>
                <li>Low-E and energy-efficient glass upgrade options</li>
              </ul>
              <p>Ready to get started? <Link to="/contact">Request a free quote</Link> for your {city.name} home.</p>
              <h2 style={{ marginTop: 28 }}>Other Areas Near {city.name}</h2>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginTop: 10 }}>
                {pickRotated(FOGGY_CITIES.filter(c => c.key !== city.key), 8, city.key).map(c => (
                  <Link key={c.key} to={`/foggy-city/${c.key}`} style={{ background: "#F0F7FF", color: "#0F4C81", padding: "5px 12px", borderRadius: 20, fontSize: 12, fontWeight: 700, cursor: "pointer", border: "1px solid #c5dff8" }}>{c.name}</Link>
                ))}
              </div>
            </div>
            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Free Estimate in {city.name}</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 14 }}>Most foggy windows fixed without full replacement. Free estimates, same-day available.</p>
                <ul className="sidebar-list">
                  <li>IGU-Only Replacement</li>
                  <li>All Window Brands</li>
                  <li>Free Estimates</li>
                  <li>Licensed &amp; Insured</li>
                  <li>Low-E Upgrades</li>
                </ul>
              </div>
              <div className="sidebar-card" style={{ background: "#27ae60" }}>
                <h3 style={{ marginBottom: 10 }}>💰 Don't Replace the Whole Window!</h3>
                <p style={{ fontSize: 13, color: "rgba(255,255,255,0.9)", lineHeight: 1.6 }}>Most {city.name} homeowners save 60–80% by replacing only the insulated glass unit vs. full window replacement. Call us first before buying new windows.</p>
                <a href={PHONE_HREF} style={{ display: "block", marginTop: 12, fontFamily: "Barlow Condensed", fontSize: 20, fontWeight: 900, color: "#FFD700" }}>{PHONE}</a>
              </div>
              <div className="sidebar-card" style={{ background: "#1a2332" }}>
                <h3>All Foggy Window Areas</h3>
                <div className="cities-list">
                  {FOGGY_CITIES.map(c => (
                    <Link key={c.key} to={`/foggy-city/${c.key}`} style={{ background: city.key === c.key ? "rgba(255,215,0,0.3)" : undefined }}>{c.name}</Link>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      <div className="cta-section">
        <div className="container">
          <h2>Foggy Windows in {city.name}?</h2>
          <p>Call now — free estimates for {city.name} homeowners. We'll tell you if you need new glass or a full window.</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Get Free Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

function ServiceRoute({ setPage }) {
  const { key } = useParams();
  const svc = ALL_SERVICES.find(s => s.key === key) || ALL_SERVICES[0];
  if (svc.key === "commercial-glass-door-repair") return <CommercialGlassDoorRepairPage svc={svc} setPage={setPage} />;
  if (svc.key === "commercial-door") return <CommercialDoorPage svc={svc} setPage={setPage} />;
  return <ServicePage svc={svc} setPage={setPage} />;
}

function CityRoute({ setPage }) {
  const { key } = useParams();
  const city = CITIES.find(c => c.key === key) || CITIES[0];
  return <CityPage city={city} setPage={setPage} />;
}

function FoggyCityRoute({ setPage }) {
  const { key } = useParams();
  const city = FOGGY_CITIES.find(c => c.key === key) || FOGGY_CITIES[0];
  return <FoggyCityPage city={city} setPage={setPage} />;
}

// A real 404: noindexed so search engines don't treat a mistyped or
// unpublished URL as a valid page, with a friendly path back into the site
// instead of a dead end.
function NotFoundPage() {
  const location = useLocation();
  useSEO({
    title: `Page Not Found | ${COMPANY}`,
    description: "The page you're looking for doesn't exist. Browse our commercial glass repair services and service areas, or contact us for help.",
    path: location.pathname,
    noindex: true,
  });
  return (
    <div className="section" style={{ textAlign: "center", padding: "80px 20px" }}>
      <div className="container">
        <h1>404 — Page Not Found</h1>
        <p style={{ maxWidth: 500, margin: "12px auto 28px", color: "#666" }}>The page you're looking for doesn't exist or may have moved. Here are some places to start instead:</p>
        <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
          <Link to="/" className="btn-primary" style={{ background: "#0F4C81", color: "#fff" }}>Home</Link>
          <Link to="/service/commercial-door" className="btn-secondary" style={{ borderColor: "#0F4C81", color: "#0F4C81" }}>Commercial Services</Link>
          <Link to="/contact" className="btn-secondary" style={{ borderColor: "#0F4C81", color: "#0F4C81" }}>Contact Us</Link>
        </div>
      </div>
    </div>
  );
}

// Renders a page generated by the SEO pipeline. Content is looked up by
// slug from src/data/pages/<slug>.json (bundled at build time — no runtime
// fetch). An unknown slug is a real 404 — served with noindex, not silently
// rendered as the homepage — since that would create soft-404 duplicate
// content at whatever URL was mistyped or unpublished.
// --- GeneratedPage visual template helpers ----------------------------------
// Deterministic (not random) so a given page shows the same photos on every
// rebuild, while different pages sharing a service cycle through different
// images from that service's pool instead of all showing the same photo.
function hashSlug(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h;
}

const SERVICE_IMAGE_POOLS = {
  "storefront-glass": ["sf1", "sf2", "sf3", "sf4", "sf5", "sf6", "sf7", "sf8", "sf9", "sf10"],
  "aluminum-storefront": ["sf1", "sf2", "sf3", "sf4", "sf5", "act1"],
  "storefront-door-repair": ["sf2", "sf3", "sf4", "sf5", "dr1", "dr3"],
  "glass-walls": ["sf6", "sf7", "sf8", "act5", "act6"],
  "office-glass": ["sf7", "sf8", "act5", "act6"],
  "commercial-window-replacement": ["sf1", "sf9", "sf10", "act2", "act4"],
  "commercial-insulated-glass": ["sf2", "sf9", "sf10", "act2", "act4"],
  "glass-railing": ["sf6", "sf7", "sf8", "act5", "act6"],
  "curtain-wall-repair": ["sf1", "sf9", "sf10", "act2", "act4"],
  "ada-door-repair": ["dr1", "dr3", "dr5", "dr7"],
  "panic-bar-repair": ["dr2", "dr4", "dr6", "dr8"],
  "skylight-replacement": ["sf2", "sf9", "sf10", "act2"],
  "tempered-glass": ["sf3", "sf4", "act1", "act7"],
  "laminated-safety-glass": ["sf4", "sf5", "act1", "act7"],
  "commercial-door": ["dr1", "dr2", "dr3", "dr4", "dr5", "dr6", "dr7", "dr8"],
  "door-closers": ["dr2", "dr4", "dr6", "dr8"],
  "continuous-hinges": ["dr3", "dr5", "dr7"],
  "emergency-boardup": ["em1", "em2", "em3", "em4", "em5", "em6", "em7", "em8"],
  "window-repair": ["res1", "res2", "res3", "res4", "res5", "res6"],
  "window-replacement": ["res5", "res6", "res7", "res8"],
  "foggy-window-repair": ["res1", "res2", "res3", "res9", "res10"],
  "broken-seal-repair": ["res2", "res3", "res9", "res10"],
  "igd-replacement": ["res3", "res9", "res10", "res11"],
  "double-pane-replacement": ["res4", "res9", "res11", "res12"],
  "triple-pane-replacement": ["res4", "res9", "res11", "res12"],
  "low-e-glass": ["res6", "res7", "res8", "res12"],
  "screen-repair": ["res7", "res8", "res12"],
  "arch-windows": ["res1", "res6", "res11"],
  "frameless-shower": ["sh_hero1", "sh_hero2", "sh_hero3", "sh_gal1", "sh_gal2", "sh_gal3"],
  "shower-enclosures": ["sh_encl1", "sh_encl2", "sh_encl3", "sh_gal1", "sh_gal2"],
  "shower-door-repair": ["sh_repair1", "sh_repair2", "sh_repair3", "sh_gal3"],
};
const DEFAULT_IMAGE_POOL = ["sf1", "sf2", "act1", "res1"];

// Returns `count` image URLs from the service's pool, starting at a
// slug-derived offset so different slugs for the same service don't all
// land on the same first image. If the page's data has an explicit
// image_key (set by the image-refresh pipeline), that image's pool
// position is used as the start offset instead, so a refresh actually
// changes which photo appears first/inline.
function getGeneratedPageImages(serviceKey, slug, count, overrideKey) {
  const poolKeys = SERVICE_IMAGE_POOLS[serviceKey] || DEFAULT_IMAGE_POOL;
  const pool = poolKeys.map(k => P[k]).filter(Boolean);
  if (pool.length === 0 || count <= 0) return [];
  const overrideIndex = overrideKey ? poolKeys.indexOf(overrideKey) : -1;
  const start = overrideIndex >= 0 ? overrideIndex : hashSlug(slug || "") % pool.length;
  const picked = [];
  for (let i = 0; i < count && i < pool.length; i++) picked.push(pool[(start + i) % pool.length]);
  return picked;
}

// Dynamic "Serving [Area]" trust text — DC/MD/VA cities each get a label
// matching their actual region instead of a hardcoded "Serving All of NoVA".
function serviceAreaLabel(cityObj) {
  if (!cityObj) return "Serving Northern Virginia, DC & Maryland";
  if (cityObj.state === "DC") return `Serving ${cityObj.name}, DC`;
  if (cityObj.state === "MD") return `Serving ${cityObj.name}, Maryland`;
  return `Serving ${cityObj.name} & Northern Virginia`;
}

// Fixed, factual "Why Choose Us" claims — identical wording to the bullets
// already live on ServicePage, reused rather than letting any page invent
// new capability claims.
const WHY_CHOOSE_FACTS = [
  { icon: "⚡", title: "Same-Day Service", desc: "Same-day service available for most requests." },
  { icon: "🛡️", title: "Licensed & Insured", desc: "Licensed and fully insured technicians on every job." },
  { icon: "💰", title: "Free, No-Surprise Estimates", desc: "Free estimates — no surprise charges." },
  { icon: "🔧", title: "All Brands Serviced", desc: "All commercial and residential brands serviced." },
];

// Generated-page `service` keys that are door-related -- these pages get an
// extra in-text link to /service/commercial-door/ (the consolidation target
// for the "commercial glass door repair" query) alongside their normal
// Related Services paragraph.
const DOOR_SERVICE_KEYS = new Set([
  "commercial-door", "commercial-glass-door-repair", "door-closers",
  "storefront-door-repair", "commercial-glass-door-replacement", "ada-door-repair",
  "panic-bar-repair",
]);

function GeneratedPageRoute({ setPage }) {
  const { slug } = useParams();
  const entry = generatedPages[slug];
  if (!entry) return <NotFoundPage />;
  return <GeneratedPage entry={entry} slug={slug} setPage={setPage} />;
}

function GeneratedPage({ entry, slug, setPage }) {
  const { title, intro, meta_description, sections = [], faq = [], cta, keyword, service, city } = entry;
  // service/city are canonical keys (see buildGeneratedIndex above) — resolving
  // them here is what lets every generated page automatically link back to its
  // real service/city hub with no manual wiring per page. A residential-service
  // page links to its Foggy City page (the residential-appropriate hub) when
  // that city has one, falling back to the commercial city hub otherwise.
  const svc = ALL_SERVICES.find(s => s.key === service);
  const isResidentialSvc = RESIDENTIAL_SERVICES.some(s => s.key === service);
  const foggyCityObj = isResidentialSvc ? FOGGY_CITIES.find(c => c.key === city) : null;
  const cityObj = foggyCityObj || CITIES.find(c => c.key === city);
  const cityPath = foggyCityObj ? `/foggy-city/${foggyCityObj.key}` : cityObj ? `/city/${cityObj.key}` : null;
  const emergencyService = COMMERCIAL_SERVICES.find(s => s.key === "emergency-boardup");
  const otherLocations = pickRotated((svc ? generatedByService[svc.key] : []).filter(p => p.slug !== slug), 5, slug);
  const crumbs = [
    { label: "Home", to: "/" },
    ...(svc ? [{ label: svc.name, to: `/service/${svc.key}` }] : []),
    ...(cityObj && cityPath ? [{ label: cityObj.name, to: cityPath }] : []),
    { label: title, to: `/pages/${slug}` },
  ];

  useSEO({
    title: generatedPageTitle(title),
    description: meta_description || intro || (sections[0] && sections[0].body) || `${title} — serving Northern Virginia, Washington DC, and Maryland. Call ${PHONE} for a free estimate.`,
    path: `/pages/${slug}`,
  });
  useJsonLd([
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
  ]);

  const areaLabel = serviceAreaLabel(cityObj);

  // Photo plan: 1 hero image (near the top) + up to 3 body photos on longer
  // pages, all from the same service-matched pool, all picked deterministically
  // from the page's slug (see getGeneratedPageImages above).
  const numBodyPhotos = Math.min(3, Math.max(0, sections.length - 2));
  const pagePhotos = getGeneratedPageImages(service, slug, numBodyPhotos + 1, entry.image_key);
  const heroImage = pagePhotos[0];
  const heroImageAlt = `${svc ? svc.name : title}${cityObj ? ` in ${cityObj.name}, ${cityObj.state || "VA"}` : ""} — professional service`;
  const inlineImages = pagePhotos.slice(1);
  const imagePositions = new Set();
  for (let k = 0; k < inlineImages.length; k++) {
    imagePositions.add(Math.min(sections.length - 1, Math.round(((k + 1) * sections.length) / (inlineImages.length + 1))));
  }
  const midIndex = sections.length >= 3 ? Math.floor(sections.length / 2) : -1;
  let inlineImageCursor = 0;

  return (
    <>
      <div className="page-hero">
        <div className="container">
          <Breadcrumbs items={crumbs} />
          <h1>{title}</h1>
          {entry.updated_at && <p className="page-updated-note">Updated: {entry.updated_at}</p>}
          {intro && <p>{intro}</p>}
          {entry.freshness_note && <p className="page-freshness-note">{entry.freshness_note}</p>}
        </div>
      </div>

      {heroImage && (
        <div className="gen-hero-image">
          <Photo src={heroImage} alt={heroImageAlt} />
        </div>
      )}

      <section className="section">
        <div className="container">
          <div className="service-content">
            <div className="service-body">
              <div className="glance-strip">
                <div className="glance-card"><span>⚡</span>Fast Response</div>
                <div className="glance-card"><span>🛡️</span>Licensed &amp; Insured</div>
                <div className="glance-card"><span>💰</span>Free Estimates</div>
                <div className="glance-card"><span>📍</span>{areaLabel}</div>
              </div>

              {sections.map((s, i) => {
                const showImage = imagePositions.has(i) && inlineImageCursor < inlineImages.length;
                const img = showImage ? inlineImages[inlineImageCursor] : null;
                if (showImage) inlineImageCursor += 1;
                return (
                  <div key={i}>
                    <h2>{s.heading}</h2>
                    <p>{s.body}</p>
                    {img && (
                      <PhotoBox
                        label={`${svc ? svc.name : title} — project photo`}
                        src={img}
                        style={{ minHeight: 200, borderRadius: 8, margin: "4px 0 20px" }}
                      />
                    )}
                    {i === midIndex && (
                      <div className="mid-cta">
                        <span>Ready to get started?</span>
                        <a href={PHONE_HREF}>📞 Call {PHONE}</a>
                      </div>
                    )}
                  </div>
                );
              })}

              <h2>Why Choose Us</h2>
              <div className="why-choose-grid">
                {WHY_CHOOSE_FACTS.map((f, i) => (
                  <div className="why-choose-card" key={i}>
                    <span className="why-choose-icon">{f.icon}</span>
                    <h3>{f.title}</h3>
                    <p>{f.desc}</p>
                  </div>
                ))}
              </div>

              {faq.length > 0 && (
                <>
                  <h2>Frequently Asked Questions</h2>
                  <div className="faq-list">
                    {faq.map((f, i) => (
                      <div className="faq-card" key={i}>
                        <h3>{f.q}</h3>
                        <p>{f.a}</p>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <h2>Related Services &amp; Areas</h2>
              <p>
                {svc && <>Learn more about our <Link to={`/service/${svc.key}`}>{svc.name.toLowerCase()}</Link> services. </>}
                {cityObj && cityPath && <>See everything we offer throughout <Link to={cityPath}>{cityObj.name}, {cityObj.state || "VA"}</Link>. </>}
                {emergencyService && service !== emergencyService.key && <>Need immediate service? Visit our <Link to={`/service/${emergencyService.key}`}>Emergency Commercial Glass Repair</Link> page. </>}
                {DOOR_SERVICE_KEYS.has(service) && service !== "commercial-door" && <>For hardware, closers, and full door replacement, see our <Link to="/service/commercial-door">commercial glass door repair</Link> page. </>}
                Ready to get started? <Link to="/contact">Request a free quote</Link> and we'll get back to you fast.
              </p>

              {otherLocations.length > 0 && (
                <>
                  <h2>More {svc.name} Locations</h2>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {otherLocations.map(p => (
                      <Link key={p.slug} to={`/pages/${p.slug}`} style={{ padding: "12px 16px", border: "1px solid #e0e8f0", borderRadius: 6, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#0F4C81", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        {p.title} <span style={{ color: "#1E88E5" }}>→</span>
                      </Link>
                    ))}
                  </div>
                </>
              )}
            </div>

            <div className="sidebar">
              <div className="sidebar-card">
                <h3>Get a Free Estimate</h3>
                <a href={PHONE_HREF} className="ph-big">{PHONE}</a>
                <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)", marginBottom: 16 }}>Free Estimates • Fast Response • Same-Day Available</p>
                <ul className="sidebar-list">
                  <li>Licensed &amp; Insured</li>
                  <li>No Hidden Fees</li>
                  <li>{areaLabel}</li>
                </ul>
              </div>
              {(svc || cityObj) && (
                <div className="sidebar-card" style={{ background: "#1a2332" }}>
                  <h3>About This Page</h3>
                  <p style={{ fontSize: 12, color: "rgba(255,255,255,0.7)" }}>
                    {svc && <>Service: <Link to={`/service/${svc.key}`} style={{ color: "#FFD700" }}>{svc.name}</Link><br /></>}
                    {cityObj && cityPath && <>Area: <Link to={cityPath} style={{ color: "#FFD700" }}>{cityObj.name}</Link></>}
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
      <div className="cta-section">
        <div className="container">
          <h2>Need Help With {keyword || title}?</h2>
          <p>{cta || "Call now for a fast, free estimate. We serve all of Northern Virginia."}</p>
          <div className="cta-btns">
            <a href={PHONE_HREF} className="btn-primary">📞 {PHONE}</a>
            <Link to="/contact" className="btn-secondary">Request Estimate</Link>
          </div>
        </div>
      </div>
    </>
  );
}

export default function App() {
  const navigate = useNavigate();
  const location = useLocation();

  // setPage keeps the same object-shaped API every existing component
  // already calls (setPage({ type, key })), but now drives a real URL
  // change via React Router instead of local state.
  const setPage = (page) => navigate(pageToPath(page));
  const currentPage = pathToPageType(location.pathname);

  useEffect(() => { window.scrollTo(0, 0); }, [location.pathname]);

  // Sitewide LocalBusiness schema on every route -- lives at the App root
  // (not per-page) so it survives route changes without each page component
  // needing to repeat it alongside its own Service/FAQPage/Breadcrumb schema.
  useJsonLd([SITE_LOCAL_BUSINESS_SCHEMA]);

  // Fires a GA4 phone_call_click event for every tel: link sitewide, present
  // and future, via one delegated listener rather than an onClick on each
  // of the ~20 call-to-action links scattered across every page template.
  useEffect(() => {
    const handler = (e) => {
      const link = e.target.closest('a[href^="tel:"]');
      if (link && typeof window.gtag === "function") {
        window.gtag("event", "phone_call_click", {
          link_url: link.getAttribute("href"),
          page_path: window.location.pathname,
        });
      }
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, []);

  const [showTop, setShowTop] = useState(false);
  useEffect(() => {
    const handler = () => setShowTop(window.scrollY > 400);
    window.addEventListener("scroll", handler);
    return () => window.removeEventListener("scroll", handler);
  }, []);

  return (
    <>
      <style>{css}</style>
      <Header setPage={setPage} currentPage={currentPage} />
      <main>
        <Routes>
          <Route path="/" element={<HomePage setPage={setPage} />} />
          <Route path="/service/:key" element={<ServiceRoute setPage={setPage} />} />
          <Route path="/city/:key" element={<CityRoute setPage={setPage} />} />
          <Route path="/foggy-window" element={<FoggyWindowPage setPage={setPage} />} />
          <Route path="/foggy-city/:key" element={<FoggyCityRoute setPage={setPage} />} />
          <Route path="/pages/:slug" element={<GeneratedPageRoute setPage={setPage} />} />
          <Route path="/gallery" element={<GalleryPage />} />
          <Route path="/blog" element={<BlogPage setPage={setPage} />} />
          <Route path="/blog/:key" element={<BlogPostRoute />} />
          <Route path="/contact" element={<ContactPage />} />
          <Route path="/about" element={<AboutPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </main>
      <Footer setPage={setPage} />
      {showTop && (
        <button onClick={() => window.scrollTo({top:0,behavior:"smooth"})}
          style={{ position:"fixed",bottom:70,right:16,width:44,height:44,borderRadius:"50%",background:"#0F4C81",color:"#fff",border:"none",cursor:"pointer",fontSize:20,zIndex:997,boxShadow:"0 4px 16px rgba(0,0,0,0.3)",display:"flex",alignItems:"center",justifyContent:"center" }}
          aria-label="Back to top">↑</button>
      )}
    </>
  );
}
