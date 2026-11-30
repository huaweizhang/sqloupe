import { lang, t } from "../i18n";

const count = new Intl.NumberFormat("en-US");

export const formatCount = (n: number) => count.format(n);

/** A token count, short: 856, 12.3k, 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const locale = () => (lang() === "zh" ? "zh-CN" : "en");

export function formatRelativeTime(iso: string, now = Date.now()): string {
  const relative = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" });
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return t().time.justNow;
  if (abs < 3600) return relative.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return relative.format(Math.round(seconds / 3600), "hour");
  if (abs < 7 * 86_400) return relative.format(Math.round(seconds / 86_400), "day");
  return new Date(iso).toLocaleDateString(locale());
}

export const driverLabel = { postgres: "PostgreSQL", mysql: "MySQL" } as const;

export const defaultPort = { postgres: 5432, mysql: 3306 } as const;

/** Swatches offered for tagging connections (e.g. red for production). */
export const connectionColors = [
  "#7d8bff",
  "#5fcf9a",
  "#e8b35a",
  "#f27a7d",
  "#c792ea",
  "#4fc1e9",
  "#f78fb3",
  "#9ba1ad",
];
