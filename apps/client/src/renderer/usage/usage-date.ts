export const usageDateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** Usage buckets are local calendar days. Parsing a bare ISO date would interpret it as UTC. */
export function usageDay(day: string) {
  return date.format(new Date(day + "T12:00:00"));
}

/** The last days up to today, oldest first, as usage bucket keys. */
export function recentDays(count: number, now = new Date()) {
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - count + 1 + i);
    return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, "0")).join("-");
  });
}

export function dayStart(day: string) {
  return new Date(day + "T00:00:00").getTime();
}
