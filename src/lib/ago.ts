/** How long ago something was: "2 hours ago", "Yesterday", "Last week". */
export function ago(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "Just now";
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  const [n, unit]: [number, Intl.RelativeTimeFormatUnit] =
    minutes < 60
      ? [minutes, "minute"]
      : days === 0
        ? [Math.floor(minutes / 60), "hour"]
        : days < 7
          ? [days, "day"]
          : days < 30
            ? [Math.floor(days / 7), "week"]
            : days < 365
              ? [Math.floor(days / 30), "month"]
              : [Math.floor(days / 365), "year"];
  const text = new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(-n, unit);
  return text[0].toUpperCase() + text.slice(1);
}
