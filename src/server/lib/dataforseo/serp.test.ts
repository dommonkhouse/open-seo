import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import {
  fetchRankCheckSerp,
  fetchRankCheckTaskResult,
  postRankCheckTasks,
} from "@/server/lib/dataforseo/serp";

function parseDataforseoRequestBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (typeof body !== "string") {
    throw new Error("Expected DataForSEO request body to be a string");
  }
  return JSON.parse(body) as unknown;
}

it("requests resolved redirects and reports the target's organic position", async () => {
  const path = ["v3", "serp", "google", "organic", "live", "advanced"];
  const url = "https://www.example.com/page";
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      status_code: 20000,
      tasks: [
        {
          status_code: 20000,
          cost: 0.002,
          path,
          result: [
            {
              items: [
                { type: "paid", domain: "example.com", rank_group: 1 },
                {
                  type: "organic",
                  domain: "www.example.com",
                  rank_group: 3,
                  rank_absolute: 5,
                  url,
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const timeout = vi.spyOn(AbortSignal, "timeout");

  const result = await fetchRankCheckSerp({
    keyword: "alpha",
    keywordId: "kw-1",
    locationCode: 2826,
    locationName: "London,England,United Kingdom",
    languageCode: "en",
    device: "desktop",
    targetDomain: "example.com",
    depth: 20,
  });

  expect(timeout).toHaveBeenCalledExactlyOnceWith(275_000);
  expect(parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1])).toEqual([
    {
      keyword: "alpha",
      location_name: "London,England,United Kingdom",
      language_code: "en",
      device: "desktop",
      os: "windows",
      depth: 20,
      resolve_goto_urls: true,
    },
  ]);
  expect(result.data).toEqual({
    keywordId: "kw-1",
    keyword: "alpha",
    position: 3,
    url,
    serpFeatures: ["paid", "organic"],
  });
});

describe("rank check task queue", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("posts queued tasks, maps ids by tag, and sums cost over all entries", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:desktop" },
          },
          {
            id: "task-b",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:mobile" },
          },
          {
            id: "task-c",
            status_code: 40006,
            status_message: "Task Limit Exceeded",
            cost: 0.0006,
            data: { tag: "kw-2:desktop" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await postRankCheckTasks({
      tasks: [
        { keyword: "alpha", keywordId: "kw-1", device: "desktop" },
        { keyword: "alpha", keywordId: "kw-1", device: "mobile" },
        { keyword: "beta", keywordId: "kw-2", device: "desktop" },
      ],
      locationCode: 2840,
      languageCode: "en",
      depth: 20,
    });

    expect(
      fetchMock.mock.calls.map(([url]) =>
        typeof url === "string" || url instanceof URL
          ? url.toString()
          : url.url,
      ),
    ).toEqual(["https://api.dataforseo.com/v3/serp/google/organic/task_post"]);

    const body = parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]);
    expect(body).toEqual([
      {
        keyword: "alpha",
        location_code: 2840,
        language_code: "en",
        device: "desktop",
        os: "windows",
        depth: 20,
        resolve_goto_urls: true,
        tag: "kw-1:desktop",
      },
      {
        keyword: "alpha",
        location_code: 2840,
        language_code: "en",
        device: "mobile",
        os: "android",
        depth: 20,
        resolve_goto_urls: true,
        tag: "kw-1:mobile",
      },
      {
        keyword: "beta",
        location_code: 2840,
        language_code: "en",
        device: "desktop",
        os: "windows",
        depth: 20,
        resolve_goto_urls: true,
        tag: "kw-2:desktop",
      },
    ]);
    expect(result.data).toEqual([
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "desktop",
        taskId: "task-a",
      },
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "mobile",
        taskId: "task-b",
      },
    ]);
    // The rejected entry's cost is still metered: a charge is a charge.
    expect(result.billing.costUsd).toBeCloseTo(0.0018, 10);
    expect(result.billing.path).toEqual([
      "v3",
      "serp",
      "google",
      "organic",
      "task_post",
    ]);
  });

  it("reports a queued task still in progress as pending", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [{ id: "task-a", status_code: 40602 }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({ status: "pending" });
  });

  it("parses a completed queued task into a rank check result", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20000,
            cost: 0,
            path: ["v3", "serp", "google", "organic", "task_get", "advanced"],
            result: [
              {
                items: [
                  {
                    type: "organic",
                    rank_group: 3,
                    rank_absolute: 4,
                    domain: "www.example.com",
                    url: "https://www.example.com/page",
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({
      status: "completed",
      result: {
        keywordId: "kw-1",
        keyword: "alpha",
        position: 3,
        url: "https://www.example.com/page",
        serpFeatures: ["organic"],
      },
    });
  });
  it.each([
    { targetDomain: "example.com", keyword: "alpha" },
    {
      targetDomain: "monkhouseandcompany.com",
      keyword: "business coaching company",
    },
  ])(
    "credits wrapped results to $targetDomain from their breadcrumb",
    async ({ targetDomain, keyword }) => {
      const goto = {
        domain: "google.com",
        url: "https://google.com/goto?url=CAES",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          Response.json({
            status_code: 20000,
            tasks: [
              {
                id: "task-a",
                status_code: 20000,
                cost: 0,
                path: [
                  "v3",
                  "serp",
                  "google",
                  "organic",
                  "task_get",
                  "advanced",
                ],
                result: [
                  {
                    items: [
                      {
                        type: "organic",
                        rank_group: 1,
                        ...goto,
                        breadcrumb: "230+ comments · 2 years ago",
                      },
                      {
                        type: "organic",
                        rank_group: 2,
                        ...goto,
                        breadcrumb: `https://www.${targetDomain} › blog`,
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      );

      const outcome = await fetchRankCheckTaskResult({
        taskId: "task-a",
        keywordId: "kw-1",
        keyword,
        targetDomain,
      });

      expect(outcome).toMatchObject({
        status: "completed",
        result: { position: 2, url: goto.url },
      });
    },
  );
});
