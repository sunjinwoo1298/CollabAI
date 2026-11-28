export interface MetricStats {
  count: number;
  min: number;
  max: number;
  mean: number;
  stdDev: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}

export function calculateStats(samples: number[]): MetricStats {
  if (samples.length === 0) {
    return { count: 0, min: 0, max: 0, mean: 0, stdDev: 0, p50: 0, p90: 0, p95: 0, p99: 0 };
  }

  const sorted = [...samples].sort((a, b) => a - b);
  const count = sorted.length;
  const min = sorted[0];
  const max = sorted[count - 1];
  const sum = sorted.reduce((acc, val) => acc + val, 0);
  const mean = sum / count;

  const variance =
    sorted.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / count;
  const stdDev = Math.sqrt(variance);

  const getPercentile = (p: number) => {
    const idx = Math.min(Math.floor((p / 100) * count), count - 1);
    return sorted[idx];
  };

  return {
    count,
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    mean: Number(mean.toFixed(2)),
    stdDev: Number(stdDev.toFixed(2)),
    p50: Number(getPercentile(50).toFixed(2)),
    p90: Number(getPercentile(90).toFixed(2)),
    p95: Number(getPercentile(95).toFixed(2)),
    p99: Number(getPercentile(99).toFixed(2)),
  };
}

export function formatStatsRow(name: string, stats: MetricStats, unit = "ms"): string {
  const pad = (s: string | number, n: number) => String(s).padEnd(n);
  return `${pad(name, 32)} | ${pad(stats.count, 6)} | ${pad(stats.min + unit, 8)} | ${pad(stats.p50 + unit, 9)} | ${pad(stats.p95 + unit, 9)} | ${pad(stats.p99 + unit, 9)} | ${pad(stats.max + unit, 8)} | ${pad(stats.mean + unit, 9)}`;
}

export function getStatsTableHeader(): string {
  const pad = (s: string, n: number) => s.padEnd(n);
  const header = `${pad("Metric / Operation", 32)} | ${pad("Count", 6)} | ${pad("Min", 8)} | ${pad("p50", 9)} | ${pad("p95", 9)} | ${pad("p99", 9)} | ${pad("Max", 8)} | ${pad("Mean", 9)}`;
  const divider = "-".repeat(header.length);
  return `${header}\n${divider}`;
}
