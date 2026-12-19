import type { UnmappedProspect } from "../../shared/types";
import { classifyOsmTags, expandIndustries, type IndustryLeaf } from "../../shared/industries";
import { haversineMeters } from "../../shared/domain";
import { config } from "../config";
import { ProviderError, providerJson } from "./http";
import { autocomplete } from "./geocode";
import { searchCitedProspects, webSearchConfigured } from "./webSearch";

export interface DiscoveredBusiness {
  provider: "osm" | "web_search";
  ref: string;
  name: string;
  lat: number;
  lon: number;
  industry: string | null;
  category: string | null;
  address: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  countryCode: string | null;
  website: string | null;
  phone: string | null;
  email: string | null;
  tags: Record<string, string>;
}

export interface DiscoveryRequest {
  lat: number;
  lon: number;
  radiusMeters: number;
  industries: string[];
  limit: number;
  countryCode: string | null;
  country: string | null;
  signal?: AbortSignal;
  locationLabel?: string;
  takeWebFallback?: () => boolean;
}

export interface DiscoveryResult {
  provider: string;
  businesses: DiscoveredBusiness[];
  warnings: string[];
  rawCount: number;
  unmappedProspects?: UnmappedProspect[];
}

const humanize = (s: string) => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

function normalizeUrl(u: string | undefined): string | null {
  if (!u) return null;
  const first = u.split(/[;\s]/)[0].trim();
  if (!first) return null;
  const withScheme = /^https?:\/\//i.test(first) ? first : `https://${first}`;
  try {
    const url = new URL(withScheme);
    return url.toString();
  } catch {
    return null;
  }
}

function firstValue(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.split(";")[0].trim();
  return s || null;
}

export function fromOsmTags(ref: string, lat: number, lon: number, tags: Record<string, string>, req: Pick<DiscoveryRequest, "country" | "countryCode">): DiscoveredBusiness | null {
  const name = tags.name ?? tags.brand ?? tags.operator;
  if (!name) return null;
  const leaf = classifyOsmTags(tags);
  const primaryKey = ["amenity", "shop", "office", "craft", "healthcare", "tourism", "leisure", "industrial", "man_made"].find((k) => tags[k]);
  const categoryBase = primaryKey ? humanize(tags[primaryKey]) : null;
  const category = categoryBase && tags.cuisine ? `${categoryBase} · ${humanize(tags.cuisine.split(";")[0])}` : categoryBase;
  const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
  const city = tags["addr:city"] ?? null;
  const address = [street, city, tags["addr:state"], tags["addr:postcode"]].filter(Boolean).join(", ") || tags["addr:full"] || null;
  return {
    provider: "osm",
    ref,
    name,
    lat,
    lon,
    industry: leaf?.key ?? null,
    category,
    address,
    city,
    region: tags["addr:state"] ?? null,
    country: req.country,
    countryCode: tags["addr:country"]?.toUpperCase() ?? req.countryCode,
    website: normalizeUrl(tags.website ?? tags["contact:website"] ?? tags.url),
    phone: firstValue(tags.phone ?? tags["contact:phone"]),
    email: firstValue(tags.email ?? tags["contact:email"]),
    tags,
  };
}

export function buildOverpassQuery(leaves: IndustryLeaf[], lat: number, lon: number, radius: number, limit: number): string {
  const byKey = new Map<string, Set<string>>();
  for (const l of leaves) for (const [k, v] of l.osm) (byKey.get(k) ?? byKey.set(k, new Set()).get(k)!).add(v);
  const around = `(around:${Math.round(radius)},${lat.toFixed(6)},${lon.toFixed(6)})`;
  const clauses = [...byKey.entries()].map(([k, vals]) => `  nwr["${k}"~"^(${[...vals].join("|")})$"]["name"]${around};`);
  return `[out:json][timeout:50];\n(\n${clauses.join("\n")}\n);\nout body center qt ${limit};`;
}

interface OverpassElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

async function overpass(req: DiscoveryRequest, leaves: IndustryLeaf[]): Promise<DiscoveryResult> {
  const query = buildOverpassQuery(leaves, req.lat, req.lon, req.radiusMeters, Math.ceil(req.limit * 1.5));
  const errors: string[] = [];
  let bestPartial: DiscoveryResult | undefined;
  for (const endpoint of config.overpassUrls) {
    let host = "Overpass endpoint";
    try {
      host = new URL(endpoint).hostname;
      const data = await providerJson<{ elements: OverpassElement[]; remark?: string }>("overpass", endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `data=${encodeURIComponent(query)}`,
        timeoutMs: 60_000,
        signal: req.signal,
      }, (data) => {
        if (!Array.isArray(data?.elements) || (data.remark && !data.elements.length)) {
          throw new ProviderError("overpass", data?.remark || "Missing Overpass results");
        }
      });
      const businesses: DiscoveredBusiness[] = [];
      for (const el of data.elements) {
        const lat = el.lat ?? el.center?.lat;
        const lon = el.lon ?? el.center?.lon;
        if (lat == null || lon == null || !el.tags) continue;
        const b = fromOsmTags(`${el.type}/${el.id}`, lat, lon, el.tags, req);
        if (b) businesses.push(b);
      }
      const result: DiscoveryResult = {
        provider: `OpenStreetMap via Overpass (${host})`,
        businesses,
        warnings: [],
        rawCount: data.elements.length,
      };
      if (!data.remark) return result;
      // Overpass can return HTTP 200 with a runtime error and incomplete data.
      errors.push(`${host}: ${data.remark}`);
      if (businesses.length > (bestPartial?.businesses.length ?? 0)) bestPartial = result;
    } catch (e) {
      if (req.signal?.aborted) throw e;
      errors.push(`${host}: ${(e as Error).message}`);
    }
  }
  if (bestPartial) {
    bestPartial.warnings.push("Overpass returned partial results. No mirror completed the search.", ...errors);
    return bestPartial;
  }
  throw new ProviderError("overpass", `All Overpass endpoints failed: ${errors.join(" | ")}`);
}

const addressKey = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function discoverViaWeb(req: DiscoveryRequest, leaves: IndustryLeaf[]): Promise<DiscoveryResult> {
  const limit = Math.min(req.limit, 5);
  const query = JSON.stringify({
    location: req.locationLabel ?? [req.country, req.countryCode].filter(Boolean).join(", "),
    center: { latitude: req.lat, longitude: req.lon },
    radiusMeters: req.radiusMeters,
    industries: leaves.map(({ key, label }) => ({ key, label })),
    maximumResults: limit,
  });
  const candidates = await searchCitedProspects(query, limit, req.signal);
  const industries = new Map(leaves.map((leaf) => [leaf.key, leaf.label]));
  const businesses = new Map<string, DiscoveredBusiness>();
  const unmapped = new Map<string, UnmappedProspect>();
  const warnings = [`Overpass was unavailable. Experiential Labs (${config.webSearch.model}) returned a limited shortlist from public web sources.`];
  let geocoderUnavailable = false;
  for (const candidate of candidates) {
    req.signal?.throwIfAborted();
    const label = industries.get(candidate.industryKey);
    if (!label) continue;
    const ref = `${addressKey(candidate.name)}|${addressKey(candidate.address)}`;
    if (businesses.has(ref) || unmapped.has(ref)) continue;
    const { name, address, sourceUrl } = candidate;
    const street = addressKey(address.split(",")[0]);
    if (geocoderUnavailable || !/\d/.test(street) || !/\p{L}/u.test(street)) {
      unmapped.set(ref, { name, address, sourceUrl });
      continue;
    }
    try {
      // Verify individual addresses. The public Nominatim endpoint is not used for this automated list.
      const locations = await autocomplete(address, req.signal, { fallback: Boolean(config.locationiqApiKey) });
      const matches = locations.filter((location) =>
        ["house", "building", "address"].includes(location.kind) &&
        ` ${addressKey(location.label)} `.includes(` ${street} `) &&
        Number.isFinite(location.lat) && Number.isFinite(location.lon),
      );
      const nearby = matches.filter((location) =>
        (!req.countryCode || location.countryCode === req.countryCode) &&
        haversineMeters(req.lat, req.lon, location.lat, location.lon) <= req.radiusMeters,
      );
      if (matches.length && !nearby.length) continue;
      const point = nearby[0];
      if (!point || nearby.some((location) => haversineMeters(point.lat, point.lon, location.lat, location.lon) > 100)) {
        unmapped.set(ref, { name, address, sourceUrl });
        continue;
      }
      businesses.set(ref, {
        provider: "web_search", ref, name, address,
        lat: point.lat, lon: point.lon, country: point.country ?? req.country, countryCode: point.countryCode ?? req.countryCode,
        city: null, region: point.region, category: label, industry: candidate.industryKey,
        website: null, phone: null, email: null, tags: { source_url: sourceUrl },
      });
    } catch {
      req.signal?.throwIfAborted();
      geocoderUnavailable = true;
      unmapped.set(ref, { name, address, sourceUrl });
      warnings.push("Address verification became unavailable. Cited leads with unverified locations are shown separately.");
    }
  }
  const excluded = candidates.length - businesses.size - unmapped.size;
  if (excluded) warnings.push(`${excluded} duplicate, out-of-area, or out-of-industry candidates were excluded.`);
  if (unmapped.size) warnings.push(`${unmapped.size} cited leads could not be placed on the map.`);
  if (!businesses.size && !unmapped.size) warnings.push("The fallback returned no matching business locations.");
  return {
    provider: `Experiential Labs Web Search (${config.webSearch.model})`,
    businesses: [...businesses.values()],
    warnings,
    rawCount: candidates.length,
    unmappedProspects: [...unmapped.values()],
  };
}

export async function discoverBusinesses(req: DiscoveryRequest): Promise<DiscoveryResult> {
  const leaves = expandIndustries(req.industries);
  if (!leaves.length) throw new ProviderError("overpass", "No supported industries were selected.");
  try {
    return await overpass(req, leaves);
  } catch (e) {
    req.signal?.throwIfAborted();
    const overpassError = (e as Error).message;
    if (!webSearchConfigured()) {
      throw new ProviderError("overpass", `${overpassError} | Configure Experiential Labs to enable fallback discovery.`);
    }
    if (!req.takeWebFallback?.()) {
      throw new ProviderError("overpass", `${overpassError} | The web-search budget does not allow fallback discovery.`);
    }
    try {
      const result = await discoverViaWeb(req, leaves);
      result.warnings.unshift(overpassError);
      return result;
    } catch (fallbackError) {
      req.signal?.throwIfAborted();
      throw new ProviderError("overpass", `${overpassError} | Experiential Labs fallback failed: ${(fallbackError as Error).message}`);
    }
  }
}

/** Test Overpass itself so a working Nominatim fallback cannot mask a failed connection. */
export async function testOverpass(): Promise<void> {
  const req = {
    lat: 51.5074, lon: -0.1278, radiusMeters: 150, industries: ["food.cafe"],
    limit: 3, country: null, countryCode: null,
  };
  const result = await overpass(req, expandIndustries(req.industries));
  if (result.warnings.length) throw new ProviderError("overpass", result.warnings.join(" | "));
}
