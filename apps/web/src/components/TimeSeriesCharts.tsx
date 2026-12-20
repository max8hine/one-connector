import { BarChart3 } from "lucide-react";
import type { TimeSeriesBucket, TimeSeriesResponse } from "@one-connector/contracts";
import { formatDurationMs, formatTokens } from "../format";

interface TimeSeriesChartsProps {
  data: TimeSeriesResponse | null;
}

function formatBucketLabel(bucket: string, granularity: "hour" | "day"): string {
  if (granularity === "day") {
    return bucket.slice(5); // MM-DD
  }
  return `${bucket.slice(11, 13)}h`;
}

function MiniBarChart({
  title,
  subtitle,
  buckets,
  granularity,
  maxVal,
  renderBars,
  legend,
}: {
  title: string;
  subtitle: string;
  buckets: TimeSeriesBucket[];
  granularity: "hour" | "day";
  maxVal: number;
  renderBars: (bucket: TimeSeriesBucket, max: number) => React.ReactNode;
  legend: React.ReactNode;
}) {
  const safeMax = Math.max(1, maxVal);
  const labelEvery = buckets.length > 12 ? 4 : 1;

  return (
    <div className="rounded-xl border border-zinc-200/90 bg-white p-3.5 shadow-xs">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-zinc-900">{title}</h3>
          <p className="text-[11px] text-zinc-500">{subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[10px] text-zinc-600">{legend}</div>
      </div>

      <div className="flex h-24 items-end gap-[3px] pt-2">
        {buckets.map((bucket) => (
          <div key={bucket.bucket} className="flex h-full flex-1 flex-col items-center justify-end">
            <div className="flex h-full w-full flex-col justify-end">
              {renderBars(bucket, safeMax)}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-1.5 flex items-center gap-[3px] border-t border-zinc-100 pt-1">
        {buckets.map((bucket, idx) => (
          <span
            key={bucket.bucket}
            className="flex-1 truncate text-center font-mono text-[9px] text-zinc-400"
          >
            {idx % labelEvery === 0 || idx === buckets.length - 1
              ? formatBucketLabel(bucket.bucket, granularity)
              : ""}
          </span>
        ))}
      </div>
    </div>
  );
}

export function TimeSeriesCharts({ data }: TimeSeriesChartsProps) {
  if (!data || data.buckets.length === 0) {
    return (
      <section className="rounded-xl border border-zinc-200 bg-white p-4 text-xs text-zinc-500 shadow-xs">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-4 w-4 text-zinc-400" />
          <span>No time-series data yet for this window.</span>
        </div>
      </section>
    );
  }

  const maxRequests = Math.max(1, ...data.buckets.map((b) => b.totalRequests));
  const maxTokens = Math.max(1, ...data.buckets.map((b) => b.inputTokens + b.outputTokens));
  const maxLatency = Math.max(
    100,
    ...data.buckets.map((b) => Math.max(b.p95LatencyMs ?? 0, b.medianLatencyMs ?? 0)),
  );

  const rangeLabel = data.window === "7d" ? "Last 7 days (daily)" : "Last 24 hours (hourly)";

  return (
    <section className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      <MiniBarChart
        title="Request Volume"
        subtitle={rangeLabel}
        buckets={data.buckets}
        granularity={data.granularity}
        maxVal={maxRequests}
        legend={
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-emerald-500" /> ok
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-rose-500" /> err/blk
            </span>
          </>
        }
        renderBars={(b, max) => {
          const okPct = (b.successCount / max) * 100;
          const failCount = b.errorCount + b.blockedCount + b.abortedCount + b.busyCount;
          const failPct = (failCount / max) * 100;
          return (
            <div
              className="flex h-full w-full flex-col justify-end overflow-hidden rounded-t-xs"
              title={`${b.bucket}: ${b.totalRequests} total (${b.successCount} ok, ${b.errorCount} err, ${b.blockedCount} blocked)`}
            >
              {failCount > 0 && (
                <div
                  className="w-full bg-rose-500"
                  style={{ height: `${Math.max(3, failPct)}%` }}
                />
              )}
              {b.successCount > 0 && (
                <div
                  className="w-full bg-emerald-500"
                  style={{ height: `${Math.max(3, okPct)}%` }}
                />
              )}
              {b.totalRequests === 0 && <div className="h-[2px] w-full bg-zinc-200/80" />}
            </div>
          );
        }}
      />

      <MiniBarChart
        title="Token Throughput"
        subtitle={rangeLabel}
        buckets={data.buckets}
        granularity={data.granularity}
        maxVal={maxTokens}
        legend={
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-sky-500" /> in
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-violet-500" /> out
            </span>
          </>
        }
        renderBars={(b, max) => {
          const total = b.inputTokens + b.outputTokens;
          const inPct = (b.inputTokens / max) * 100;
          const outPct = (b.outputTokens / max) * 100;
          return (
            <div
              className="flex h-full w-full flex-col justify-end overflow-hidden rounded-t-xs"
              title={`${b.bucket}: ${formatTokens(b.inputTokens)} in / ${formatTokens(b.outputTokens)} out`}
            >
              {b.outputTokens > 0 && (
                <div
                  className="w-full bg-violet-500"
                  style={{ height: `${Math.max(3, outPct)}%` }}
                />
              )}
              {b.inputTokens > 0 && (
                <div className="w-full bg-sky-500" style={{ height: `${Math.max(3, inPct)}%` }} />
              )}
              {total === 0 && <div className="h-[2px] w-full bg-zinc-200/80" />}
            </div>
          );
        }}
      />

      <MiniBarChart
        title="Latency (p50 / p95)"
        subtitle={rangeLabel}
        buckets={data.buckets}
        granularity={data.granularity}
        maxVal={maxLatency}
        legend={
          <>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-amber-300" /> p95
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-zinc-700" /> p50
            </span>
          </>
        }
        renderBars={(b, max) => {
          const p95 = b.p95LatencyMs ?? 0;
          const p50 = b.medianLatencyMs ?? 0;
          return (
            <div
              className="relative flex h-full w-full items-end justify-center"
              title={`${b.bucket}: p50 ${formatDurationMs(b.medianLatencyMs)} · p95 ${formatDurationMs(b.p95LatencyMs)}`}
            >
              {p95 > 0 ? (
                <>
                  <div
                    className="w-full rounded-t-xs bg-amber-300/85"
                    style={{ height: `${Math.max(4, (p95 / max) * 100)}%` }}
                  />
                  <div
                    className="absolute bottom-0 w-full rounded-t-xs bg-zinc-700/85"
                    style={{ height: `${Math.max(3, (p50 / max) * 100)}%` }}
                  />
                </>
              ) : (
                <div className="h-[2px] w-full bg-zinc-200/80" />
              )}
            </div>
          );
        }}
      />
    </section>
  );
}
