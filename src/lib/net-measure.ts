/**
 * Real-time network measurement engine (browser).
 *
 * Measures actual throughput, latency, jitter and packet loss against
 * Cloudflare's public speed-measurement endpoints — the same endpoints used
 * by browser-based speed test tools. No fake or hardcoded values.
 *
 * Note: browsers cannot read the Wi-Fi SSID or radio signal strength (dBm).
 * Where the blueprint expects signal info we surface the browser's own
 * Network Information API estimates (effective type, downlink, RTT) instead,
 * and the UI labels them as browser-reported estimates.
 */

const CF_BASE = "https://speed.cloudflare.com";

export type TestStage = "latency" | "download" | "upload";

export interface SpeedTestResult {
  downloadMbps: number;
  uploadMbps: number;
  pingMs: number;
  jitterMs: number;
  packetLossPct: number;
}

export interface ConnectionInfo {
  downlinkMbps: number | null;
  effectiveType: string | null;
  rttMs: number | null;
}

const LATENCY_PROBES = 6;
const PROBE_TIMEOUT_MS = 2200;
const DOWNLOAD_BYTES = 12 * 1024 * 1024; // 12 MB
const DOWNLOAD_MAX_MS = 7000;
const UPLOAD_BYTES = 3 * 1024 * 1024; // 3 MB
const UPLOAD_TIMEOUT_MS = 8000;

/** Read the browser's Network Information API estimates. Browser-only. */
export function readConnectionInfo(): ConnectionInfo {
  if (typeof navigator === "undefined") {
    return { downlinkMbps: null, effectiveType: null, rttMs: null };
  }
  const conn = (navigator as Navigator & {
    connection?: { downlink?: number; effectiveType?: string; rtt?: number };
  }).connection;
  return {
    downlinkMbps: typeof conn?.downlink === "number" ? conn.downlink : null,
    effectiveType: typeof conn?.effectiveType === "string" ? conn.effectiveType : null,
    rttMs: typeof conn?.rtt === "number" ? conn.rtt : null,
  };
}

async function timedProbe(): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const start = performance.now();
  try {
    const res = await fetch(`${CF_BASE}/__down?bytes=1&t=${Date.now()}_${Math.random()}`, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    await res.arrayBuffer();
    return performance.now() - start;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid]!;
  const lower = sorted[mid - 1] ?? upper;
  return sorted.length % 2 === 0 ? (lower + upper) / 2 : upper;
}

interface LatencyResult {
  pingMs: number;
  jitterMs: number;
  packetLossPct: number;
}

async function measureLatency(): Promise<LatencyResult> {
  const samples: number[] = [];
  let failures = 0;

  // Run three probes at once: keeps the ping phase quick without flooding the
  // test endpoint with a large burst.
  for (let offset = 0; offset < LATENCY_PROBES; offset += 3) {
    const results = await Promise.all(
      Array.from({ length: Math.min(3, LATENCY_PROBES - offset) }, () => timedProbe()),
    );
    for (const ms of results) {
      if (ms === null) failures++;
      else samples.push(ms);
    }
  }

  if (samples.length === 0) {
    throw new Error(
      "Network unreachable — the speed test server could not be reached. Check your internet connection.",
    );
  }

  const pingMs = median(samples);

  // Jitter: mean absolute difference between consecutive probe times.
  let jitterSum = 0;
  if (samples.length > 1) {
    for (let i = 1; i < samples.length; i++) jitterSum += Math.abs(samples[i]! - samples[i - 1]!);
  }
  const jitterMs = samples.length > 1 ? jitterSum / (samples.length - 1) : 0;

  return {
    pingMs: Math.round(pingMs * 10) / 10,
    jitterMs: Math.round(jitterMs * 10) / 10,
    packetLossPct: Math.round((failures / LATENCY_PROBES) * 1000) / 10,
  };
}

async function measureDownload(
  totalBytes: number,
  maxMs: number,
  onLive?: (mbps: number) => void,
): Promise<number> {
  const controller = new AbortController();
  let bytes = 0;
  let abortedByCap = false;
  const start = performance.now();
  const timer = setTimeout(() => {
    abortedByCap = true;
    controller.abort();
  }, maxMs);

  try {
    const res = await fetch(`${CF_BASE}/__down?bytes=${totalBytes}&t=${Date.now()}`, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok || !res.body) throw new Error(`Speed test server error (${res.status})`);
    const reader = res.body.getReader();
    let lastUpdate = 0;
    for (;;) {
      const elapsedMs = performance.now() - start;
      if (elapsedMs > maxMs) {
        abortedByCap = true;
        controller.abort();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) bytes += value.byteLength;
      if (onLive && performance.now() - lastUpdate > 120) {
        lastUpdate = performance.now();
        onLive((bytes * 8) / 1e6 / Math.max(elapsedMs / 1000, 0.05));
      }
    }
  } catch (error) {
    // Time-cap aborts are expected: we keep the bytes counted so far.
    if (!abortedByCap && bytes === 0) {
      throw error instanceof Error ? error : new Error("Download test failed. Check your connection.");
    }
  } finally {
    clearTimeout(timer);
  }

  const elapsedSec = Math.max((performance.now() - start) / 1000, 0.05);
  return Math.round(((bytes * 8) / 1e6 / elapsedSec) * 10) / 10;
}

async function measureUpload(): Promise<number> {
  const payload = new Uint8Array(UPLOAD_BYTES);
  for (let offset = 0; offset < UPLOAD_BYTES; offset += 65536) {
    crypto.getRandomValues(payload.subarray(offset, Math.min(offset + 65536, UPLOAD_BYTES)));
  }
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(`${CF_BASE}/__up?bytes=${UPLOAD_BYTES}`, {
      method: "POST",
      body: payload,
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("upload unavailable");
    await res.arrayBuffer();
    const elapsedSec = Math.max((performance.now() - start) / 1000, 0.05);
    return Math.round(((UPLOAD_BYTES * 8) / 1e6 / elapsedSec) * 10) / 10;
  } catch {
    throw new Error("Upload test timed out or was blocked. Check your connection and try again.");
  } finally {
    clearTimeout(timer);
  }
}

// ============= Network identity =============

/**
 * Browsers cannot read the Wi-Fi SSID directly, so we resolve the network's
 * real identity from the public IP: ISP / organization name (what the college
 * network is operated by) plus a city/country line. This is the network that
 * actually carried the measurement — not a fake or hardcoded name.
 */
export interface NetworkIdentity {
  name: string;
  isp: string | null;
  location: string | null;
  ip: string | null;
}

interface IpWhoIsResponse {
  success?: boolean;
  ip?: string;
  city?: string;
  region?: string;
  country?: string;
  connection?: { isp?: string; org?: string; asn?: number | string; domain?: string };
}

/** Normalized shape both lookup providers are read through. */
interface IpApiResponse {
  ip?: string | undefined;
  city?: string | undefined;
  region?: string | undefined;
  country?: string | undefined;
  isp?: string | null | undefined;
  org?: string | null | undefined;
  asn?: number | string | null | undefined;
}

async function fetchJson(url: string, timeoutMs = 5000): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normalize(body: IpApiResponse): NetworkIdentity | null {
  const isp = body.isp ?? body.org ?? null;
  if (!isp) return null;

  const asn = body.asn ? ` (AS${String(body.asn).replace(/^AS/i, "")})` : "";
  const locationParts = [body.city, body.country].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );

  return {
    name: `${isp}${asn}`,
    isp,
    location: locationParts.length > 0 ? locationParts.join(", ") : null,
    ip: typeof body.ip === "string" ? body.ip : null,
  };
}

/**
 * Resolve the network's real identity (the operator of the public IP that
 * carries the measurement). Browsers cannot read the Wi-Fi SSID, so three
 * free IP-lookup providers are tried in order — if every one is blocked the
 * UI shows "unknown" instead of a fabricated name.
 */
export async function fetchNetworkIdentity(): Promise<NetworkIdentity | null> {
  // 1. ipwho.is — org/ISP of the public IP.
  const ipwho = (await fetchJson(`https://ipwho.is/?t=${Date.now()}`)) as IpWhoIsResponse | null;
  if (ipwho && ipwho.success !== false) {
    const parsed = normalize({
      ip: ipwho.ip,
      city: ipwho.city,
      region: ipwho.region,
      country: ipwho.country,
      isp: ipwho.connection?.isp ?? null,
      org: ipwho.connection?.org ?? null,
      asn: ipwho.connection?.asn ?? null,
    });
    if (parsed) return parsed;
  }

  // 2. ipapi.co backup.
  const ipapi = (await fetchJson(`https://ipapi.co/json/?t=${Date.now()}`)) as IpApiResponse | null;
  if (ipapi) {
    const parsed = normalize(ipapi);
    if (parsed) return parsed;
  }

  // 3. geojs.io backup.
  const geojs = (await fetchJson(`https://get.geojs.io/v1/ip/geo.json?t=${Date.now()}`)) as
    | { ip?: string; city?: string; region?: string; country?: string; organization_name?: string; organization?: string; asn?: number | string }
    | null;
  if (geojs) {
    const parsed = normalize({
      ip: geojs.ip,
      city: geojs.city,
      region: geojs.region,
      country: geojs.country,
      isp: geojs.organization_name ?? geojs.organization ?? null,
      asn: geojs.asn ?? null,
    });
    if (parsed) return parsed;
  }

  return null;
}

/** Run the full real-network speed test: latency probes, download, upload. */
export async function runSpeedTest(handlers?: {
  onStage?: (stage: TestStage) => void;
  onLiveDownload?: (mbps: number) => void;
}): Promise<SpeedTestResult> {
  handlers?.onStage?.("latency");
  const latency = await measureLatency();

  handlers?.onStage?.("download");
  let downloadMbps = await measureDownload(DOWNLOAD_BYTES, DOWNLOAD_MAX_MS, handlers?.onLiveDownload);
  // On stalled or heavily throttled networks the big transfer can yield zero
  // bytes — retry once with a smaller request before reporting 0.
  if (downloadMbps <= 0) {
    downloadMbps = await measureDownload(4 * 1024 * 1024, 12000, handlers?.onLiveDownload);
  }
  if (downloadMbps <= 0) {
    throw new Error(
      "Download measurement failed — the network stalled or blocked the test transfer. Try again.",
    );
  }

  handlers?.onStage?.("upload");
  const uploadMbps = await measureUpload();

  return { ...latency, downloadMbps, uploadMbps };
}

// The Wi-Fi SSID (e.g. "CGC@C4") cannot be read by browsers — it is a
// security restriction, not a missing API. The user names their network once
// and the name persists locally, then travels with every saved measurement.
const SSID_KEY = "wifi-analyzer-ssid";

/** The Wi-Fi name the user assigned to this device's current network (client-only). */
export function getSavedSsid(): string | null {
  try {
    return localStorage.getItem(SSID_KEY);
  } catch {
    return null;
  }
}

/** Remember the user-supplied Wi-Fi name on this device (client-only). */
export function saveSsid(name: string): void {
  try {
    localStorage.setItem(SSID_KEY, name);
  } catch {
    // Local storage blocked — the name simply won't persist.
  }
}
