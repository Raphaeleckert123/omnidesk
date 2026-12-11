import type { BusinessHours } from '../entities/tenant.entity.js';

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export const DEFAULT_BUSINESS_HOURS: BusinessHours = {
  enabled: false,
  timezone: 'America/Sao_Paulo',
  days: {
    '1': [{ start: '08:00', end: '18:00' }], '2': [{ start: '08:00', end: '18:00' }], '3': [{ start: '08:00', end: '18:00' }],
    '4': [{ start: '08:00', end: '18:00' }], '5': [{ start: '08:00', end: '18:00' }], '6': [], '0': [],
  },
  holidays: [],
  offHoursMessage: 'Nosso horário de atendimento é de segunda a sexta, das 8h às 18h. Sua mensagem foi registrada e responderemos assim que possível.',
};

/** Data, dia da semana e hora local no fuso da empresa. */
export function localTime(date: Date, timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS[parts.weekday!]!,
    time: `${parts.hour}:${parts.minute}`,
  };
}

/** A empresa está em horário de atendimento? Se o horário não estiver ativado, considera sempre aberto. */
export function isOpen(hours: BusinessHours | undefined, now = new Date()): boolean {
  if (!hours?.enabled) return true;
  const t = localTime(now, hours.timezone);
  if (hours.holidays?.includes(t.date)) return false;
  const ranges = hours.days?.[String(t.weekday)] ?? [];
  return ranges.some((r) => t.time >= r.start && t.time < r.end);
}

export function isValidTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
