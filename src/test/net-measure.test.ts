import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchNetworkIdentity } from "@/lib/net-measure";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("network identity lookup", () => {
  it("uses the provider's public-IP endpoint instead of wasting a lookup on an invalid IP path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          ip: "203.0.113.8",
          city: "Example City",
          country: "Example Country",
          connection: { isp: "Example Network", asn: 64500 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchNetworkIdentity()).resolves.toMatchObject({
      name: "Example Network (AS64500)",
      location: "Example City, Example Country",
    });
    const firstRequest = fetchMock.mock.calls[0]?.[0];
    expect(String(firstRequest)).toMatch(/^https:\/\/ipwho\.is\/\?t=\d+$/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});