import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

process.env.BIZINTEL_DATA_DIR = mkdtempSync(join(tmpdir(), "bizintel-discovery-test-"));
const { config } = await import("../src/server/config");
const { discoverBusinesses } = await import("../src/server/providers/discovery");

const originalEndpoints = config.overpassUrls;
const request = {
  lat: 35.01422,
  lon: 135.67622,
  radiusMeters: 350,
  industries: ["restaurants"],
  limit: 10,
  country: "Japan",
  countryCode: "JP",
};
const node = { type: "node", id: 123, lat: request.lat, lon: request.lon, tags: { name: "Sample café", amenity: "cafe" } };

afterEach(() => {
  vi.unstubAllGlobals();
  config.overpassUrls = originalEndpoints;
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
