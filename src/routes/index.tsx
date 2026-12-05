import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  runSpeedTest,
  readConnectionInfo,
  fetchNetworkIdentity,
  getSavedSsid,
  saveSsid,
  type TestStage,
  type SpeedTestResult,
  type ConnectionInfo,
  type NetworkIdentity,
} from "@/lib/net-measure";
import {
  trainTree,
  predictTree,
  ruleBasedLabel,
  type Prediction,
  type WifiLabel,
} from "@/lib/decision-tree";
import { saveMeasurement, type MeasurementDTO } from "@/lib/wifi.functions";
import {
  getAutoRunEnabled,
  getAutoRunInterval,
  setAutoRunEnabled,
  setAutoRunInterval,
  formatCountdown,
} from "@/lib/auto-run";
import { measurementsQueryOptions } from "@/lib/queries";
import { MetricCard, SectionTitle, StatusBadge, RouteError, RouteNotFound, WifiMark, MeasurementsUnavailable } from "@/components/ui-bits";
import { GuestSessionUnavailable } from "@/components/guest-session-unavailable";
import { useAuth } from "@/lib/auth-context";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Live Wi-Fi Test — College Wi-Fi Analyzer" },
      {
        name: "description",
        content:
          "Measure your real network speed, ping, jitter and packet loss live, then get an ML performance verdict: Good, Average or Poor.",
      },
      { property: "og:title", content: "Live Wi-Fi Test — College Wi-Fi Analyzer" },
      {
        property: "og:description",
        content:
          "Measure your real network speed, ping, jitter and packet loss live, then get an ML performance verdict: Good, Average or Poor.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Index,
  errorComponent: ({ error, reset }) => <RouteError error={error as Error} reset={reset} />,
  notFoundComponent: RouteNotFound,
});

type Phase = "idle" | "latency" | "download" | "upload" | "analyzing" | "done" | "error";

const stageOrder: Array<{ key: Phase; label: string }> = [
  { key: "latency", label: "Ping & jitter" },
  { key: "download", label: "Download" },
  { key: "upload", label: "Upload" },
  { key: "analyzing", label: "ML verdict" },
];

function fmt(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return n.toFixed(digits);
}

/** Clear "date · time" formatting used everywhere a run is stamped. */
function fmtWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const date = d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return `${date} · ${time}`;
}

function Index() {
  const { user, loading: authLoading, sessionError, retryGuestSession } = useAuth();
  const { data = [], isError, isFetching, refetch } = useQuery({
    ...measurementsQueryOptions(user?.id ?? "signed-out"),
    enabled: Boolean(user),
  });
  const queryClient = useQueryClient();

  const [phase, setPhase] = useState<Phase>("idle");
  const [metrics, setMetrics] = useState<SpeedTestResult | null>(null);
  const [liveDownload, setLiveDownload] = useState<number | null>(null);
  const [prediction, setPrediction] = useState<Prediction | null>(null);
  const [conn, setConn] = useState<ConnectionInfo | null>(null);
  const [network, setNetwork] = useState<NetworkIdentity | null>(null);
  const [ssid, setSsid] = useState<string | null>(null);
  const [ssidDraft, setSsidDraft] = useState("");
  const [editingSsid, setEditingSsid] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [relabeled, setRelabeled] = useState(false);
  const [pendingSource, setPendingSource] = useState<"auto-test" | "background-auto">("auto-test");
  const runningRef = useRef(false);
  const [autoOn, setAutoOn] = useState(false);
  const [autoMins, setAutoMins] = useState(30);
  const [autoCountdown, setAutoCountdown] = useState<number | null>(null);
  const nextAutoAtRef = useRef<number | null>(null);
  const runAndSaveRef = useRef<((source: "auto-test" | "background-auto") => Promise<boolean>) | null>(null);

  const saveRow = useServerFn(saveMeasurement);
  const saveMutation = useMutation({
    mutationFn: saveRow,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["wifi-measurements"] }),
  });

  // Browser Network Information API estimates (hydration-safe), plus the
  // connected network's name — resolved on load so the user always knows
  // which network the results belong to.
  useEffect(() => {
    setConn(readConnectionInfo());
    const saved = getSavedSsid();
    setSsid(saved);
    if (!saved) setEditingSsid(true);
    // Auto-detect the network's name — no manual save needed. Unless the user
    // already named their Wi-Fi, the resolved operator name is adopted as the
    // network name shown and saved with every run.
    void fetchNetworkIdentity().then((identity) => {
      if (!identity) return;
      setNetwork(identity);
      if (!getSavedSsid()) {
        saveSsid(identity.name);
        setSsid(identity.name);
        setEditingSsid(false);
      }
    });
    setAutoMins(getAutoRunInterval());
    setAutoOn(getAutoRunEnabled());
  }, []);

  // Browsers cannot read the SSID, so the user assigns a name to their
  // network once — it is remembered on this device and saved with each run.
  function applySsid() {
    const name = ssidDraft.trim().slice(0, 60);
    if (!name) return;
    saveSsid(name);
    setSsid(name);
    setEditingSsid(false);
  }

  // Train the Decision Tree on all labeled measurements collected so far.
  const labeled = useMemo(
    () =>
      data
        .filter((row) => row.label !== null)
        .map((row) => ({
          downloadMbps: row.downloadMbps,
          uploadMbps: row.uploadMbps,
          pingMs: row.pingMs,
          jitterMs: row.jitterMs,
          packetLossPct: row.packetLossPct,
          label: row.label as WifiLabel,
        })),
    [data],
  );
  const tree = useMemo(() => trainTree(labeled), [labeled]);
  const modelReady = labeled.length >= 10;

  async function runAndSave(source: "auto-test" | "background-auto") {
    if (!user || runningRef.current) return false;
    runningRef.current = true;
    setPendingSource(source);
    setError(null);
    setMetrics(null);
    setPrediction(null);
    setSavedId(null);
    setRelabeled(false);
    setLiveDownload(null);
    // Re-resolve in case the user switched to a different Wi-Fi since page
    // load; keep the previous name if the lookup is blocked.
    void fetchNetworkIdentity().then((identity) => {
      if (identity) setNetwork(identity);
    });
    setPhase("latency");
    try {
      const result = await runSpeedTest({
        onStage: (stage) => setPhase(stage as Phase),
        onLiveDownload: setLiveDownload,
      });
      setMetrics(result);
      setPhase("analyzing");

      let predicted: Prediction;
      if (modelReady) {
        predicted = predictTree(tree, result);
      } else {
        const label = ruleBasedLabel(result);
        predicted = { label, confidence: 1, distribution: { Good: 0, Average: 0, Poor: 0, [label]: 1 } as Prediction["distribution"] };
      }
      setPrediction(predicted);

      const saved = await saveMutation.mutateAsync({
        data: {
          ...result,
          downlinkEstimateMbps: conn?.downlinkMbps ?? null,
          effectiveType: conn?.effectiveType ?? null,
          networkName: network?.name ?? null,
          wifiSsid: ssid,
          predictedLabel: predicted.label,
          source,
        },
      });
      setSavedId(saved.id);
      setPhase("done");
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      const isExpectedIssue = message.startsWith("Network unreachable")
        || message.startsWith("Download measurement failed")
        || message.startsWith("Upload test timed out")
        || message.startsWith("Too many runs were saved");
      setError(isExpectedIssue ? message : "We couldn't complete or save this test. Check your connection and try again.");
      setPhase("error");
      return false;
    } finally {
      runningRef.current = false;
    }
  }

  async function retrySave() {
    if (!metrics || !prediction || savedId || saveMutation.isPending) return;
    setError(null);
    try {
      const saved = await saveMutation.mutateAsync({
        data: {
          ...metrics,
          downlinkEstimateMbps: conn?.downlinkMbps ?? null,
          effectiveType: conn?.effectiveType ?? null,
          networkName: network?.name ?? null,
          wifiSsid: ssid,
          predictedLabel: prediction.label,
          source: pendingSource,
        },
      });
      setSavedId(saved.id);
      setPhase("done");
    } catch {
      setError("Your test result is ready, but it could not be saved yet. Please try saving again.");
    }
  }

  async function relabelAs(label: WifiLabel) {
    if (!metrics || savedId === null || relabeled) return;
    setRelabeled(true);
    try {
      await saveMutation.mutateAsync({
        data: {
          ...metrics,
          downlinkEstimateMbps: conn?.downlinkMbps ?? null,
          effectiveType: conn?.effectiveType ?? null,
          networkName: network?.name ?? null,
          wifiSsid: ssid,
          label,
          source: "user-labeled",
        },
      });
    } catch {
      setRelabeled(false);
      setError("Could not save your correction. Try again.");
    }
  }

  const startTest = () => void runAndSave("auto-test");
  runAndSaveRef.current = runAndSave;

  // Background auto-testing: while this tab stays open the app measures the
  // network on its own every N minutes and saves each run automatically.
  useEffect(() => {
    if (!user || !autoOn) {
      nextAutoAtRef.current = null;
      setAutoCountdown(null);
      return;
    }
    if (nextAutoAtRef.current === null) {
      nextAutoAtRef.current = Date.now(); // first auto run fires right away
    }
    const tick = () => {
      const dueAt = nextAutoAtRef.current ?? Date.now();
      const remaining = Math.max(0, dueAt - Date.now());
      setAutoCountdown(Math.ceil(remaining / 1000));
      if (remaining <= 0 && !runningRef.current) {
        nextAutoAtRef.current = Date.now() + autoMins * 60_000;
        void runAndSaveRef.current?.("background-auto");
      }
    };
    tick();
    const interval = window.setInterval(tick, 1000);
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [autoOn, autoMins, user]);

  function toggleAuto() {
    const next = !autoOn;
    setAutoOn(next);
    setAutoRunEnabled(next);
    nextAutoAtRef.current = next ? Date.now() : null;
    if (!next) setAutoCountdown(null);
  }

  function changeAutoMins(minutes: number) {
    setAutoMins(minutes);
    setAutoRunInterval(minutes);
    if (autoOn) nextAutoAtRef.current = Date.now() + minutes * 60_000;
  }

  const testing = phase === "latency" || phase === "download" || phase === "upload" || phase === "analyzing";
  const busy = testing;

  if (sessionError || (!user && !authLoading)) {
    return <GuestSessionUnavailable onRetry={retryGuestSession} />;
  }
  if (isError) return <MeasurementsUnavailable onRetry={() => void refetch()} retrying={isFetching} />;

  return (
    <div className="space-y-10">
      {/* Hero */}
      <section className="relative overflow-hidden rounded-2xl border border-border bg-card p-6 sm:p-8">
        <div className="pointer-events-none absolute -top-16 right-8 h-48 w-48">
          {testing ? (
            <>
              <span className="animate-radar absolute inset-0 rounded-full border border-primary/40" />
              <span className="animate-radar absolute inset-0 rounded-full border border-primary/25 [animation-delay:0.6s]" />
            </>
          ) : null}
        </div>
        <div className="relative flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-primary">
              Real-time measurement
            </p>
            <h1 className="mt-2 font-display text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
              Test your Wi-Fi, get an ML verdict
            </h1>
            <p className="mt-2 max-w-xl text-sm text-muted-foreground">
              One click measures your actual download, upload, ping, jitter and packet loss — then a
              Decision Tree trained on collected measurements classifies your connection.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <p className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary/60 px-3 py-1.5 text-xs text-muted-foreground">
                Wi-Fi name:
                <span className="font-medium text-foreground">{ssid ?? "not set yet"}</span>
                {network?.name ? <span>· ISP: {network.name}</span> : null}
                {network?.location ? <span>· {network.location}</span> : null}
              </p>
              {editingSsid ? (
                <>
                  <input
                    value={ssidDraft}
                    onChange={(e) => setSsidDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") applySsid();
                    }}
                    placeholder="e.g. CGC@C4"
                    maxLength={60}
                    aria-label="Wi-Fi name"
                    className="h-8 w-44 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary placeholder:text-muted-foreground/50"
                  />
                  <button
                    onClick={applySsid}
                    disabled={!ssidDraft.trim()}
                    className="h-8 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  >
                    Save name
                  </button>
                </>
              ) : (
                <button
                  onClick={() => {
                    setSsidDraft(ssid ?? "");
                    setEditingSsid(true);
                  }}
                  className="h-8 rounded-lg border border-border bg-secondary px-3 text-xs font-semibold text-foreground transition-colors hover:bg-secondary/80"
                >
                  Change
                </button>
              )}
            </div>
          </div>
          <div className="shrink-0">
            <button
              onClick={startTest}
              disabled={busy || authLoading || !user}
              className="inline-flex h-12 items-center gap-2.5 rounded-xl bg-primary px-6 font-display text-[15px] font-semibold text-primary-foreground shadow-lg shadow-primary/20 transition-all hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span className="relative flex h-2 w-2">
                {testing ? <span className="animate-signal absolute inset-0 rounded-full bg-primary-foreground" /> : <span className="absolute inset-0 rounded-full bg-primary-foreground" />}
              </span>
              {authLoading ? "Connecting…" : testing ? "Measuring…" : phase === "done" ? "Run again" : "Start Wi-Fi Test"}
            </button>
            {authLoading ? (
              <p role="status" className="mt-2 text-center text-xs text-muted-foreground">
                Opening your private session…
              </p>
            ) : null}
            {ssid || network ? (
              <p className="mt-2 text-center text-xs text-muted-foreground">
                Testing: <span className="font-medium text-foreground">{ssid ?? network?.name}</span>
              </p>
            ) : null}
          </div>
        </div>

        {/* Progress stages */}
        {testing ? (
          <div className="relative mt-6 flex flex-wrap gap-2">
            {stageOrder.map((stage) => {
              const idx = stageOrder.findIndex((s) => s.key === phase);
              const stageIdx = stageOrder.findIndex((s) => s.key === stage.key);
              const state = stageIdx < idx ? "done" : stageIdx === idx ? "active" : "todo";
              return (
                <span
                  key={stage.key}
                  className={
                    state === "active"
                      ? "rounded-lg border border-primary/50 bg-primary/10 px-3 py-1.5 text-xs font-semibold text-primary"
                      : state === "done"
                        ? "rounded-lg border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-muted-foreground"
                        : "rounded-lg border border-border bg-transparent px-3 py-1.5 text-xs font-medium text-muted-foreground/60"
                  }
                >
                  {state === "active" ? "▸ " : state === "done" ? "✓ " : ""}
                  {stage.label}
                </span>
              );
            })}
          </div>
        ) : null}
      </section>

      {/* Background auto-testing */}
      <section className="rounded-2xl border border-border bg-card p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <SectionTitle kicker="Hands-free">Background testing</SectionTitle>
            <p className="mt-2 max-w-xl text-sm text-muted-foreground">
              Turn it on and leave this tab open (pin it in the browser) — the app measures your
              network on its own and saves every run automatically. History keeps the last 7 days.
              Each run transfers about 15 MB, with a small retry only if the network stalls.
            </p>
            {autoOn ? (
              <p className="mt-2 flex items-center gap-2 text-xs font-medium text-primary">
                <span className="animate-signal h-2 w-2 rounded-full bg-primary" />
                Auto-testing is ON
                {autoCountdown !== null ? (
                  <span className="text-muted-foreground">
                    · next run in {formatCountdown(autoCountdown)} · every {autoMins} min
                  </span>
                ) : null}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <select
              value={autoMins}
              onChange={(e) => changeAutoMins(Number(e.target.value))}
              aria-label="Auto-test interval"
              className="h-10 rounded-lg border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary"
            >
              {[15, 30, 60].map((mins) => (
                <option key={mins} value={mins}>
                  Every {mins} min
                </option>
              ))}
            </select>
            <button
              onClick={toggleAuto}
              className={
                autoOn
                  ? "h-10 rounded-lg border border-primary/50 bg-primary/10 px-4 text-sm font-semibold text-primary transition-colors hover:bg-primary/20"
                  : "h-10 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
              }
            >
              {autoOn ? "Turn off" : "Turn on"}
            </button>
          </div>
        </div>
      </section>

      {error ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
          {metrics && prediction && !savedId ? (
            <Button
              variant="outline"
              size="sm"
              className="ml-3 border-destructive/40 text-destructive hover:bg-destructive/10"
              onClick={() => void retrySave()}
              disabled={saveMutation.isPending}
            >
              {saveMutation.isPending ? "Saving…" : "Retry save"}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Live metrics */}
      <section>
        <SectionTitle kicker="Live results" key={phase}>Network measurements</SectionTitle>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <MetricCard
            label="Download"
            unit="Mbps"
            value={phase === "download" && liveDownload !== null ? fmt(liveDownload) : metrics ? fmt(metrics.downloadMbps) : null}
            live={phase === "download"}
          />
          <MetricCard label="Upload" unit="Mbps" value={metrics ? fmt(metrics.uploadMbps) : null} live={phase === "upload"} />
          <MetricCard label="Ping" unit="ms" value={metrics ? fmt(metrics.pingMs) : null} live={phase === "latency"} />
          <MetricCard label="Jitter" unit="ms" value={metrics ? fmt(metrics.jitterMs) : null} live={phase === "latency"} />
          <MetricCard label="Packet loss" unit="%" value={metrics ? fmt(metrics.packetLossPct) : null} live={phase === "latency"} />
          <MetricCard
            label="Browser estimate"
            unit="Mbps"
            value={conn?.downlinkMbps != null ? fmt(conn.downlinkMbps) : null}
            hint={conn?.effectiveType ? `~${conn.effectiveType} (browser-reported)` : undefined}
          />
        </div>
      </section>

      {/* Verdict */}
      {(testing || metrics) && (
        <section className="rounded-2xl border border-border bg-card p-6 sm:p-8">
          <SectionTitle kicker="ML prediction">Wi-Fi performance</SectionTitle>
          <p className="mb-4 text-xs text-muted-foreground">
            Wi-Fi: <span className="font-medium text-foreground">{ssid ?? "not set yet"}</span>
            {network?.name ? <span className="ml-1.5">· {network.name}</span> : null}
            {network?.location ? <span className="ml-1.5">· {network.location}</span> : null}
          </p>
          {prediction ? (
            <div className="flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-5">
                <div
                  className={
                    prediction.label === "Good"
                      ? "flex h-24 w-24 items-center justify-center rounded-full border-2 border-good/50 bg-good/10"
                      : prediction.label === "Average"
                        ? "flex h-24 w-24 items-center justify-center rounded-full border-2 border-average/50 bg-average/10"
                        : "flex h-24 w-24 items-center justify-center rounded-full border-2 border-poor/50 bg-poor/10"
                  }
                >
                  <WifiMark
                    className={
                      prediction.label === "Good"
                        ? "h-10 w-10 text-good"
                        : prediction.label === "Average"
                          ? "h-10 w-10 text-average"
                          : "h-10 w-10 text-poor"
                    }
                  />
                </div>
                <div>
                  <p
                    className={
                      prediction.label === "Good"
                        ? "font-display text-4xl font-bold text-good"
                        : prediction.label === "Average"
                          ? "font-display text-4xl font-bold text-average"
                          : "font-display text-4xl font-bold text-poor"
                    }
                  >
                    {prediction.label}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {modelReady
                      ? `Decision Tree verdict · ${Math.round(prediction.confidence * 100)}% leaf confidence`
                      : `Rule-based verdict (training on real data — ${labeled.length} labeled samples so far)`}
                  </p>
                </div>
              </div>
              {savedId ? (
                <div className="rounded-xl border border-border bg-secondary/50 p-4">
                  <p className="text-xs font-medium text-muted-foreground">Saved to history. Does the verdict feel right?</p>
                  <div className="mt-2 flex gap-2">
                    {(["Good", "Average", "Poor"] as WifiLabel[]).map((label) => (
                      <button
                        key={label}
                        onClick={() => relabelAs(label)}
                        disabled={relabeled}
                        className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-semibold text-foreground transition-colors hover:bg-secondary disabled:opacity-40"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {relabeled ? (
                    <p className="mt-2 text-xs text-primary">Thanks — added as a labeled sample for the next training run.</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center gap-3 text-sm text-muted-foreground">
              <span className="animate-signal h-2 w-2 rounded-full bg-primary" />
              Measuring your network…
            </div>
          )}
        </section>
      )}

      {/* Recent runs */}
      <section>
        <SectionTitle kicker="Collected data">
          Recent runs <span className="text-sm font-normal text-muted-foreground">({data.length} total)</span>
        </SectionTitle>
        {data.length === 0 ? (
          <p className="rounded-xl border border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">
            {authLoading || isFetching ? "Loading your saved results…" : "No measurements yet — run your first test above."}
          </p>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {data.slice(0, 6).map((row) => (
              <li
                key={row.id}
                className="flex items-center justify-between rounded-xl border border-border bg-card px-4 py-3"
              >
                <div>
                  <p className="font-mono text-sm tabular-nums text-foreground">
                    {fmt(row.downloadMbps)} <span className="text-muted-foreground">↓</span> · {fmt(row.uploadMbps)}{" "}
                    <span className="text-muted-foreground">↑</span> · {fmt(row.pingMs, 0)} <span className="text-muted-foreground">ms</span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {fmtWhen(row.createdAt)}
                    {row.wifiSsid
                      ? ` · ${row.wifiSsid}`
                      : row.networkName
                        ? ` · ${row.networkName}`
                        : ""}
                    {row.label ? ` · labeled ${row.label.toLowerCase()}` : ""}
                  </p>
                </div>
                {row.predictedLabel ? <StatusBadge label={row.predictedLabel} /> : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
