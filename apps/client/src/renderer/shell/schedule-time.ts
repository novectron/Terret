const fields = (timezone: string) => new Intl.DateTimeFormat("en-CA", {
  timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit",
  day: "2-digit", hour: "2-digit", minute: "2-digit",
});

export function scheduleDateInput(time: number, timezone: string) {
  const values = Object.fromEntries(fields(timezone).formatToParts(time).map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

/** The two offsets around a transition can produce two instants for one local time. */
export function scheduleInstant(input: string, timezone: string) {
  const local = Date.parse(input + ":00Z");
  if (!Number.isFinite(local)) throw new Error("Choose a date and time.");
  const offsets = [local - 86_400_000, local + 86_400_000].map(sample => {
    const shown = Date.parse(scheduleDateInput(sample, timezone) + ":00Z");
    return sample - shown;
  });
  const matches = offsets.map(offset => local + offset).filter(time => scheduleDateInput(time, timezone) === input);
  if (!matches.length) throw new Error("This time does not exist in the chosen time zone.");
  return Math.min(...matches);
}

export function scheduleTime(time: number, timezone: string) {
  return new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }).format(time);
}

export function scheduleInterval(minutes: number | null) {
  if (minutes === null) return "One time";
  const [size, unit] = minutes % 1440 === 0 ? [1440, "day"] : minutes % 60 === 0 ? [60, "hour"] : [1, "minute"];
  const count = minutes / size;
  return count === 1 ? "Every " + unit : `Every ${count} ${unit}s`;
}
