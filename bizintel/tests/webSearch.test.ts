import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

process.env.BIZINTEL_DATA_DIR = mkdtempSync(join(tmpdir(), "bizintel-web-test-"));
const { config } = await import("../src/server/config");
const { businessChat, businessChatModels, webSearch } = await import("../src/server/providers/webSearch");
const { expandIndustries, classifyOsmTags, industryFilterKeys } = await import("../src/shared/industries");
const originalKey = config.webSearch.apiKey;
afterEach(() => {
  vi.unstubAllGlobals();
  config.webSearch.apiKey = originalKey;
});

it("uses Experiential Labs web search and keeps only provider citations", async () => {
  config.webSearch.apiKey = "test-only";
  const fetch = vi.fn().mockResolvedValue(Response.json({
    choices: [{ message: { content: "Generated summary, not a source excerpt.", annotations: [
      { type: "url_citation", url_citation: { title: "Carrier", url: "https://carrier.example/" } },
      { type: "url_citation", url: "https://carrier.example/#news", content: "Published source excerpt." },
      { type: "url_citation", url: "https://sub.excluded.example/" },
      { type: "url_citation", url: "http://127.0.0.1/" },
    ] } }],
  }));
  vi.stubGlobal("fetch", fetch);

  expect(await webSearch("Carrier website", { excludeDomains: ["excluded.example"] })).toEqual([
    { title: "Carrier", url: "https://carrier.example/", content: "Published source excerpt." },
  ]);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("https://api.experientiallabs.ai/v1/chat/completions");
  expect(init.headers.Authorization).toBe("Bearer test-only");
  expect(JSON.parse(init.body).web_search_options).toEqual({});
});

it("reports dropped web search and insufficient credits", async () => {
  config.webSearch.apiKey = "test-only";
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ "x-experiential-ignored-parameters": ["web_search->dropped(search_unavailable)"] }))
    .mockResolvedValueOnce(new Response("provider response", { status: 402 }));
  vi.stubGlobal("fetch", fetch);
  await expect(webSearch("Carrier website")).rejects.toThrow("could not run web search");
  await expect(webSearch("Carrier website")).rejects.toThrow("insufficient credits");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("classifies logistics separately and preserves the saved logistics filter", () => {
  expect(classifyOsmTags({ office: "transport" })?.key).toBe("logistics.freight");
  expect(classifyOsmTags({ industrial: "warehouse", man_made: "works" })?.key).toBe("logistics.warehousing");
  expect(expandIndustries(["industrial.logistics"]).map(({ key }) => key)).toEqual(["logistics.third_party", "logistics.warehousing"]);
  expect(industryFilterKeys(["logistics"])).toContain("industrial.logistics");
});


it("starts chat with only a message and falls back once if the selected model is unavailable", async () => {
  config.webSearch.apiKey = "test-only";
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: {
      content: "Start with Carrier A. Its public website lists regional warehousing.",
      annotations: [{ type: "url_citation", url: "https://carrier.example/", title: "Carrier A" }],
    } }] }));
  vi.stubGlobal("fetch", fetch);
  const [first, fallback] = businessChatModels();
  const reply = await businessChat("Who should I approach near Houston for warehousing?", [], first);
  expect(reply.model).toBe(fallback);
  expect(reply.sources).toEqual([{ url: "https://carrier.example/", title: "Carrier A" }]);
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body).model)).toEqual([first, fallback]);
});

it("does not publish uncited leads or call a provider to reply to a greeting", async () => {
  config.webSearch.apiKey = "test-only";
  const fetch = vi.fn().mockResolvedValue(Response.json({
    choices: [{ message: { content: "Invented Candidate Ltd.", annotations: [] } }],
  }));
  vi.stubGlobal("fetch", fetch);
  const [model] = businessChatModels();

  expect((await businessChat("Hi", [], model)).model).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  const reply = await businessChat("Who should I contact?", [], model);
  expect(reply.sources).toEqual([]);
  expect(reply.answer).not.toContain("Invented Candidate");
  await expect(businessChat("Find businesses", [], "unlisted-model")).rejects.toThrow("Choose a model");
  expect(fetch).toHaveBeenCalledTimes(1);
});
