function parseWeekdayMask(token: string): Set<number> | null {
  const days = new Set<number>();
  for (const part of token.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const range = trimmed.match(/^([0-7])-([0-7])$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end) return null;
      for (let d = start; d <= end; d += 1) days.add(d === 7 ? 0 : d);
      continue;
    }
    if (/^[0-7]$/.test(trimmed)) {
      const day = Number(trimmed);
      days.add(day === 7 ? 0 : day);
      continue;
    }
    return null;
  }
  return days.size > 0 ? days : null;
}

// Deliberately small legacy cron subset preserved for strict compatibility: every N minutes, or daily HH:MM.
export function nextRunAt(cron: string, timezone: string, now: number): number {
  if (!["UTC", "Asia/Shanghai"].includes(timezone)) throw new Error("仅支持 UTC 或 Asia/Shanghai 时区");
  const every = cron.match(/^\*\/(\d{1,2}) \* \* \* \*$/);
  const daily = cron.match(/^(\d{1,2}) (\d{1,2}) \* \* \*$/);
  if (cron === "* * * * *" || every) {
    const minutes = every ? Number(every[1]) : 1;
    if (minutes < 1 || minutes > 59) throw new Error("分钟间隔需要在 1–59 之间");
    for (let time = Math.floor(now / 60000) * 60000 + 60000; time <= now + 3600000; time += 60000) {
      if (new Date(time).getUTCMinutes() % minutes === 0) return time;
    }
  }
  if (daily && Number(daily[1]) <= 59 && Number(daily[2]) <= 23) {
    const offset = timezone === "Asia/Shanghai" ? 8 * 3600000 : 0;
    const day = Math.floor((now + offset) / 86400000) * 86400000;
    const target = day + Number(daily[2]) * 3600000 + Number(daily[1]) * 60000 - offset;
    return target > now ? target : target + 86400000;
  }
  throw new Error("cron 仅支持 */N * * * *、* * * * * 或 M H * * *");
}

function parseNumericList(token: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of token.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const range = trimmed.match(/^(\d{1,2})-(\d{1,2})$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < min || end > max) return null;
      for (let v = start; v <= end; v += 1) out.add(v);
      continue;
    }
    if (/^\d{1,2}$/.test(trimmed)) {
      const v = Number(trimmed);
      if (v < min || v > max) return null;
      out.add(v);
      continue;
    }
    return null;
  }
  return out.size > 0 ? out : null;
}

export function isSupportedTimezone(timezone: string): boolean {
  if (timezone === "UTC" || timezone === "Asia/Shanghai") return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function zonedDateParts(timeMs: number, timezone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
} {
  if (timezone === "UTC" || timezone === "Asia/Shanghai") {
    const offset = timezone === "Asia/Shanghai" ? 8 * 3600_000 : 0;
    const d = new Date(timeMs + offset);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      weekday: d.getUTCDay(),
    };
  }
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = fmt.formatToParts(new Date(timeMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const rawHour = Number(get("hour"));
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(get("minute")),
    weekday: wdMap[get("weekday")] ?? 0,
  };
}

// Supports minute intervals, hourly/multi-hourly, daily/comma-hour/monthly, and weekday-filtered schedules across valid IANA timezones.
export function nextFlexibleRunAt(cron: string, timezone: string, now: number): number {
  if (!isSupportedTimezone(timezone)) throw new Error(`不支持的时区：${timezone}`);
  const trimmed = cron.trim();
  if (trimmed === "once") return 0;
  const every = trimmed.match(/^\*\/(\d{1,2}) \* \* \* \*$/);
  if (trimmed === "* * * * *" || every) {
    if (timezone === "UTC" || timezone === "Asia/Shanghai") {
      return nextRunAt(trimmed, timezone, now);
    }
    const minutes = every ? Number(every[1]) : 1;
    if (minutes < 1 || minutes > 59) throw new Error("分钟间隔需要在 1–59 之间");
    for (let time = Math.floor(now / 60000) * 60000 + 60000; time <= now + 3600000; time += 60000) {
      if (zonedDateParts(time, timezone).minute % minutes === 0) return time;
    }
  }

  const hourly = trimmed.match(/^(\d{1,2}) (\*|\*\/(\d{1,2})) \* \* \*$/);
  if (hourly && Number(hourly[1]) <= 59) {
    const minute = Number(hourly[1]);
    const hourStep = hourly[3] ? Number(hourly[3]) : 1;
    if (hourStep < 1 || hourStep > 23) throw new Error("小时间隔需要在 1–23 之间");
    if (timezone === "UTC" || timezone === "Asia/Shanghai") {
      const offset = timezone === "Asia/Shanghai" ? 8 * 3600000 : 0;
      const shiftedNow = now + offset;
      const baseHour = Math.floor(shiftedNow / 3600000) * 3600000;
      for (let h = 0; h <= 48; h += 1) {
        const candidateShifted = baseHour + h * 3600000 + minute * 60000;
        const candidateHour = new Date(candidateShifted).getUTCHours();
        const real = candidateShifted - offset;
        if (real > now && candidateHour % hourStep === 0) return real;
      }
    } else {
      const baseMin = Math.floor(now / 60000) * 60000 + 60000;
      for (let m = 0; m <= 48 * 60; m += 1) {
        const t = baseMin + m * 60000;
        const p = zonedDateParts(t, timezone);
        if (p.minute === minute && p.hour % hourStep === 0) return t;
      }
    }
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length === 5) {
    const [minTok, hourTok, domTok, monTok, dowTok] = parts as [string, string, string, string, string];
    if (monTok === "*" && /^\d{1,2}$/.test(minTok) && Number(minTok) <= 59) {
      const minute = Number(minTok);
      const hours = hourTok === "*" ? null : parseNumericList(hourTok, 0, 23);
      const doms = domTok === "*" ? null : parseNumericList(domTok, 1, 31);
      const weekdays = dowTok === "*" ? null : parseWeekdayMask(dowTok);
      if ((hourTok === "*" || hours) && (domTok === "*" || doms) && (dowTok === "*" || weekdays)) {
        if (timezone === "UTC" || timezone === "Asia/Shanghai") {
          const offset = timezone === "Asia/Shanghai" ? 8 * 3600000 : 0;
          const dayStart = Math.floor((now + offset) / 86400000) * 86400000;
          const maxDays = doms ? 65 : 8;
          const hourList = hours ? [...hours].sort((a, b) => a - b) : Array.from({ length: 24 }, (_, i) => i);
          for (let offsetDays = 0; offsetDays <= maxDays; offsetDays += 1) {
            const shiftedDay = dayStart + offsetDays * 86400000;
            const d = new Date(shiftedDay);
            if (doms && !doms.has(d.getUTCDate())) continue;
            if (weekdays && !weekdays.has(d.getUTCDay())) continue;
            for (const hour of hourList) {
              const target = shiftedDay + hour * 3600000 + minute * 60000 - offset;
              if (target > now) return target;
            }
          }
        } else {
          const baseMin = Math.floor(now / 60000) * 60000 + 60000;
          const maxSteps = doms ? 62 * 24 : 8 * 24;
          for (let h = 0; h <= maxSteps; h += 1) {
            const cand = baseMin + h * 3600000;
            const p0 = zonedDateParts(cand, timezone);
            const target = cand + (minute - p0.minute) * 60000;
            if (target <= now) continue;
            const p = zonedDateParts(target, timezone);
            if (p.minute !== minute) continue;
            if (hours && !hours.has(p.hour)) continue;
            if (doms && !doms.has(p.day)) continue;
            if (weekdays && !weekdays.has(p.weekday)) continue;
            return target;
          }
        }
      }
    }
  }
  throw new Error("cron 仅支持 */N * * * *、M * * * *、M */H * * *、M H * * *、M H1,H2 * * D 或 M H DOM * *");
}

export function validateSourceUrl(value: string, allowedOrigins: string): URL {
  const url = new URL(value);
  // Sources require a server-side allowlist: no arbitrary URL fetches from UI input.
  const allowed = allowedOrigins.split(",").map((item) => item.trim()).filter(Boolean);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !allowed.includes(url.origin)) {
    throw new Error("数据源必须为管理员 ROUTINE_ALLOWED_ORIGINS 中的 HTTPS 地址，不可带凭据或片段");
  }
  return url;
}

export async function scanSource(url: URL): Promise<{ hash: string; text: string }> {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000), headers: { accept: "application/json,text/plain" } });
  if (!response.ok) throw new Error(`数据源 HTTP ${response.status}`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("数据源无响应内容");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) throw new Error("数据源超过 1 MB 上限");
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { hash, text: new TextDecoder().decode(body).slice(0, 16000) };
}
