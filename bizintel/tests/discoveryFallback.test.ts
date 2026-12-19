import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

process.env.BIZINTEL_DATA_DIR = mkdtempSync(join(tmpdir(), "bizintel-discovery-test-"));
const { config } = await import("../src/server/config");
const { discoverBusinesses } = await import("../src/server/providers/discovery");

const originalEndpoints = config.overpassUrls;
const originalSearchKey = config.webSearch.apiKey;
const request = {
  lat: 35.01422,
  lon: 135.67622,
  radiusMeters: 350,
  industries: ["food.cafe"],
  limit: 10,
  country: "Japan",
  countryCode: "JP",
};
const node = { type: "node", id: 123, lat: request.lat, lon: request.lon, tags: { name: "Sample café", amenity: "cafe" } };

afterEach(() => {
  vi.unstubAllGlobals();
  config.overpassUrls = originalEndpoints;
  config.webSearch.apiKey = originalSearchKey;
});

it("preserves node coordinates and tries a new mirror after an empty runtime error", async () => {
  config.overpassUrls = ["https://first.example/interpreter", "https://second.example/interpreter"];
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ elements: [], remark: "runtime error: Query timed out" }))
    .mockResolvedValueOnce(Response.json({ elements: [node] }));
  vi.stubGlobal("fetch", fetch);

  const found = await discoverBusinesses(request);

  expect(fetch).toHaveBeenCalledTimes(2);
  const query = new URLSearchParams(fetch.mock.calls[0][1].body).get("data");
  expect(query).toContain("out body center");
  expect(found.provider).toContain("second.example");
  expect(found.businesses[0]).toMatchObject({ ref: "node/123", lat: node.lat, lon: node.lon });
});

it("returns available places with a warning if no mirror completes the query", async () => {
  config.overpassUrls = ["https://first.example/interpreter", "https://second.example/interpreter"];
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ elements: [node], remark: "runtime error: Query timed out" }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);

  const found = await discoverBusinesses(request);

  expect(found.businesses).toHaveLength(1);
  expect(found.warnings.join(" ")).toContain("partial results");
  expect(found.warnings.join(" ")).toContain("second.example");
});


it("uses one paid fallback only after Overpass fails and pins only cited in-radius addresses", async () => {
  config.overpassUrls = ["https://first.example/interpreter"];
  config.webSearch.apiKey = "test-only";
  const cited = "https://cafes.example/location";
  const outOfRadius = "https://cafes.example/other";
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: {
      annotations: [{ type: "url_citation", url: cited }, { type: "url_citation", url: outOfRadius }],
      content: JSON.stringify({ businesses: [
        { name: "Sample café", address: "12 Maple Street, Kyoto", industryKey: "food.cafe", sourceUrl: cited },
        { name: "Uncited café", address: "16 Maple Street, Kyoto", industryKey: "food.cafe", sourceUrl: "https://uncited.example/" },
        { name: "Remote café", address: "98 Maple Street, Kyoto", industryKey: "food.cafe", sourceUrl: outOfRadius },
      ] }),
    } }] }))
    .mockResolvedValueOnce(Response.json({ features: [{
      properties: { type: "house", housenumber: "12", street: "Maple Street", city: "Kyoto", countrycode: "JP" },
      geometry: { coordinates: [request.lon, request.lat] },
    }] }))
    .mockResolvedValueOnce(Response.json({ features: [{
      properties: { type: "house", housenumber: "98", street: "Maple Street", city: "Kyoto", countrycode: "JP" },
      geometry: { coordinates: [request.lon + 1, request.lat] },
    }] }));
  vi.stubGlobal("fetch", fetch);
  const takeWebFallback = vi.fn(() => true);

  const found = await discoverBusinesses({ ...request, locationLabel: "Kyoto, Japan", takeWebFallback });

  expect(takeWebFallback).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(JSON.parse(fetch.mock.calls[1][1].body).model).toBe(config.webSearch.model);
  expect(found.businesses).toHaveLength(1);
  expect(found.businesses[0]).toMatchObject({
    provider: "web_search", name: "Sample café", lat: request.lat, lon: request.lon, tags: { source_url: cited },
  });
  expect(found.warnings.join(" ")).toContain("were excluded");
});

it("does not charge the fallback if the search budget is exhausted", async () => {
  config.overpassUrls = ["https://first.example/interpreter"];
  config.webSearch.apiKey = "test-only";
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await expect(discoverBusinesses({ ...request, takeWebFallback: () => false })).rejects.toThrow("web-search budget");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps cited leads available without pins when the address geocoder is down", async () => {
  config.overpassUrls = ["https://first.example/interpreter"];
  config.webSearch.apiKey = "test-only";
  const oldLocationIqKey = config.locationiqApiKey;
  config.locationiqApiKey = null;
  const sourceUrl = "https://cafes.example/location";
  const lead = { name: "Sample café", address: "12 Maple Street, Kyoto", industryKey: "food.cafe", sourceUrl };
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: {
      annotations: [{ type: "url_citation", url: sourceUrl }],
      content: JSON.stringify({ businesses: [lead] }),
    } }] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  try {
    const found = await discoverBusinesses({ ...request, takeWebFallback: () => true });
    expect(found.businesses).toEqual([]);
    expect(found.unmappedProspects).toEqual([{ name: lead.name, address: lead.address, sourceUrl }]);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    config.locationiqApiKey = oldLocationIqKey;
  }
});
