/**
 * Calendar invites (iCalendar, RFC 5545, with the iTIP methods of RFC 5546).
 *
 * Reading: parseCalendar() turns the text/calendar part of an email into plain
 * events (title, start, end, place, organizer, who is invited).
 * Writing: buildInvite() makes a new invite (METHOD:REQUEST) or a cancellation,
 * buildInviteResponse() answers one: accept, decline, maybe (METHOD:REPLY),
 * or propose another time (METHOD:COUNTER).
 *
 * Put the result in an email with composeMessage({ ..., calendar }). Gmail,
 * Outlook and Apple Mail then show their usual Yes / No / Maybe buttons.
 */
import { randomUUID } from "node:crypto";
import { type Address, type AddressInput, domainOf, sameAddress, toAddress } from "./address.js";

export type CalendarMethod = "REQUEST" | "REPLY" | "COUNTER" | "CANCEL" | "PUBLISH" | "DECLINECOUNTER" | "REFRESH" | "ADD";

export type AttendeeStatus = "needs-action" | "accepted" | "declined" | "tentative" | "delegated";

export interface CalendarPerson extends Address {
  /** Only for attendees: their answer so far. */
  status?: AttendeeStatus;
  /** REQ-PARTICIPANT, OPT-PARTICIPANT, CHAIR... as written. */
  role?: string;
}

export interface CalendarEvent {
  uid: string;
  sequence: number;
  summary?: string;
  description?: string;
  location?: string;
  /** CONFIRMED, TENTATIVE or CANCELLED, as written. */
  status?: string;
  /**
   * Start time. An ISO 8601 UTC time ("2026-12-20T15:00:00.000Z") when the
   * time zone is known, "YYYY-MM-DD" for all-day events, otherwise the local
   * time as written ("2026-12-20T15:00:00") with `timezone` naming the zone.
   */
  start?: string;
  end?: string;
  allDay: boolean;
  /** The TZID the sender wrote, when there was one. */
  timezone?: string;
  /** True when start/end could not be turned into UTC (unknown time zone or floating time). */
  localTimeOnly?: boolean;
  organizer?: CalendarPerson;
  attendees: CalendarPerson[];
  /** Repeat rule as written (RRULE), for recurring events. */
  recurrence?: string;
  /** Set on one changed occurrence of a recurring event. */
  recurrenceId?: string;
  comment?: string;
  url?: string;
}

export interface CalendarInfo {
  /** The iTIP method: REQUEST is an invite, REPLY an answer, COUNTER a new time proposed, CANCEL a cancellation. */
  method?: string;
  events: CalendarEvent[];
}

// ---------------------------------------------------------------------------
// Reading

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** Undo line folding (a CRLF followed by a space or tab continues the line). */
function unfold(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter((l) => l.trim() !== "");
}

function parseLine(line: string): Prop | undefined {
  // NAME;PARAM=VALUE;PARAM="quoted:value":VALUE
  let i = 0;
  let inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ":" && !inQuote) break;
  }
  if (i >= line.length) return undefined;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const pieces: string[] = [];
  let cur = "";
  inQuote = false;
  for (const c of head) {
    if (c === '"') inQuote = !inQuote;
    if (c === ";" && !inQuote) {
      pieces.push(cur);
      cur = "";
    } else cur += c;
  }
  pieces.push(cur);
  const name = pieces.shift()!.trim().toUpperCase();
  const params: Record<string, string> = {};
  for (const p of pieces) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return { name, params, value };
}

function unescapeText(v: string): string {
  return v.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

function personFrom(p: Prop): CalendarPerson | undefined {
  const address = p.value.replace(/^mailto:/i, "").trim();
  if (!address.includes("@")) return undefined;
  const person: CalendarPerson = { address };
  if (p.params.CN) person.name = p.params.CN;
  const ps = p.params.PARTSTAT?.toLowerCase();
  if (ps === "needs-action" || ps === "accepted" || ps === "declined" || ps === "tentative" || ps === "delegated") person.status = ps;
  if (p.params.ROLE) person.role = p.params.ROLE;
  return person;
}

/** Common Windows time zone names Outlook writes as TZID, mapped to IANA names. */
const WINDOWS_ZONES: Record<string, string> = {
  "eastern standard time": "America/New_York",
  "central standard time": "America/Chicago",
  "mountain standard time": "America/Denver",
  "us mountain standard time": "America/Phoenix",
  "pacific standard time": "America/Los_Angeles",
  "alaskan standard time": "America/Anchorage",
  "hawaiian standard time": "Pacific/Honolulu",
  "atlantic standard time": "America/Halifax",
  "sa pacific standard time": "America/Bogota",
  "haiti standard time": "America/Port-au-Prince",
  "gmt standard time": "Europe/London",
  "greenwich standard time": "Atlantic/Reykjavik",
  "w. europe standard time": "Europe/Berlin",
  "romance standard time": "Europe/Paris",
  "central europe standard time": "Europe/Budapest",
  "central european standard time": "Europe/Warsaw",
  "e. europe standard time": "Europe/Chisinau",
  "fle standard time": "Europe/Kiev",
  "gtb standard time": "Europe/Bucharest",
  "russian standard time": "Europe/Moscow",
  "india standard time": "Asia/Kolkata",
  "china standard time": "Asia/Shanghai",
  "tokyo standard time": "Asia/Tokyo",
  "singapore standard time": "Asia/Singapore",
  "aus eastern standard time": "Australia/Sydney",
  "e. south america standard time": "America/Sao_Paulo",
  "utc": "UTC",
};

function zoneName(tzid: string): string | undefined {
  const t = tzid.trim().replace(/^\/+/, "");
  const candidates = [t, WINDOWS_ZONES[t.toLowerCase()]].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: c });
      return c;
    } catch {
      /* not a zone this runtime knows */
    }
  }
  return undefined;
}

/** Milliseconds the zone is ahead of UTC at the given instant. */
function zoneOffset(at: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - at;
}

/** A wall-clock time in a zone, as a UTC instant (handles daylight saving changes). */
function zonedToUtc(wall: number, zone: string): number {
  let t = wall - zoneOffset(wall, zone);
  const second = wall - zoneOffset(t, zone);
  if (second !== t) t = second;
  return t;
}

interface DateValue {
  value: string;
  allDay: boolean;
  timezone?: string;
  localTimeOnly?: boolean;
  /** UTC milliseconds, when known. */
  ms?: number;
}

function parseDateValue(p: Prop): DateValue | undefined {
  const v = p.value.trim();
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (d || p.params.VALUE?.toUpperCase() === "DATE") {
    if (!d) return undefined;
    return { value: `${d[1]}-${d[2]}-${d[3]}`, allDay: true, ms: Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!) };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return undefined;
  const wall = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  if (m[7]) return { value: new Date(wall).toISOString(), allDay: false, ms: wall };
  const tzid = p.params.TZID;
  const zone = tzid ? zoneName(tzid) : undefined;
  if (zone) {
    const ms = zonedToUtc(wall, zone);
    return { value: new Date(ms).toISOString(), allDay: false, timezone: tzid, ms };
  }
  const local = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  return { value: local, allDay: false, localTimeOnly: true, ...(tzid ? { timezone: tzid } : {}) };
}

/** A simple DURATION (P1D, PT1H30M, P1W) in milliseconds. */
function parseDuration(v: string): number | undefined {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return undefined;
  const [, sign, w, d, h, mi, s] = m;
  const ms = ((+(w ?? 0) * 7 + +(d ?? 0)) * 86400 + +(h ?? 0) * 3600 + +(mi ?? 0) * 60 + +(s ?? 0)) * 1000;
  return sign === "-" ? -ms : ms;
}

/**
 * Read an iCalendar text (the text/calendar part of an invite email).
 * Returns undefined when it holds no VCALENDAR. Never throws on odd input.
 */
export function parseCalendar(text: string): CalendarInfo | undefined {
  const lines = unfold(text.slice(0, 1_000_000));
  if (!lines.some((l) => /^BEGIN:VCALENDAR\s*$/i.test(l))) return undefined;
  const info: CalendarInfo = { events: [] };
  let depth: string[] = [];
  let ev: Prop[] | undefined;
  for (const line of lines) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === "BEGIN") {
      const what = p.value.trim().toUpperCase();
      depth.push(what);
      if (what === "VEVENT" && depth.length === 2) ev = [];
      continue;
    }
    if (p.name === "END") {
      const what = p.value.trim().toUpperCase();
      if (what === "VEVENT" && ev && depth.length === 2) {
        const e = eventFrom(ev);
        if (e && info.events.length < 50) info.events.push(e);
        ev = undefined;
      }
      depth = depth.slice(0, -1);
      continue;
    }
    if (depth.length === 1 && p.name === "METHOD") info.method = p.value.trim().toUpperCase();
    else if (ev && depth.length === 2) ev.push(p);
  }
  return info;
}

function eventFrom(props: Prop[]): CalendarEvent | undefined {
  const one = (n: string) => props.find((p) => p.name === n);
  const uid = one("UID")?.value.trim();
  if (!uid) return undefined;
  const e: CalendarEvent = { uid, sequence: parseInt(one("SEQUENCE")?.value ?? "0", 10) || 0, allDay: false, attendees: [] };
  const text = (n: string) => {
    const p = one(n);
    return p ? unescapeText(p.value) : undefined;
  };
  const summary = text("SUMMARY");
  if (summary !== undefined) e.summary = summary;
  const description = text("DESCRIPTION");
  if (description !== undefined) e.description = description;
  const location = text("LOCATION");
  if (location !== undefined) e.location = location;
  const comment = text("COMMENT");
  if (comment !== undefined) e.comment = comment;
  const status = one("STATUS")?.value.trim().toUpperCase();
  if (status) e.status = status;
  const url = one("URL")?.value.trim();
  if (url) e.url = url;
  const rrule = one("RRULE")?.value.trim();
  if (rrule) e.recurrence = rrule;
  const rid = one("RECURRENCE-ID");
  if (rid) e.recurrenceId = parseDateValue(rid)?.value ?? rid.value.trim();

  const startProp = one("DTSTART");
  const start = startProp ? parseDateValue(startProp) : undefined;
  if (start) {
    e.start = start.value;
    e.allDay = start.allDay;
    if (start.timezone) e.timezone = start.timezone;
    if (start.localTimeOnly) e.localTimeOnly = true;
  }
  const endProp = one("DTEND") ?? one("DUE");
  const end = endProp ? parseDateValue(endProp) : undefined;
  if (end) e.end = end.value;
  else if (start?.ms !== undefined && !start.localTimeOnly) {
    const dur = one("DURATION") ? parseDuration(one("DURATION")!.value) : undefined;
    const ms = dur ?? (start.allDay ? 86400000 : undefined);
    if (ms !== undefined) {
      const iso = new Date(start.ms + ms).toISOString();
      e.end = start.allDay ? iso.slice(0, 10) : iso;
    }
  }
  const org = one("ORGANIZER");
  const organizer = org ? personFrom(org) : undefined;
  if (organizer) e.organizer = organizer;
  for (const p of props) {
    if (p.name !== "ATTENDEE" || e.attendees.length >= 200) continue;
    const a = personFrom(p);
    if (a) e.attendees.push(a);
  }
  return e;
}

// ---------------------------------------------------------------------------
// Writing

/** Escape a TEXT value (RFC 5545 section 3.3.11). */
function escapeText(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n?|\n/g, "\\n");
}

/** A parameter value: always quoted, with characters a quoted value can't hold removed. */
function paramValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  return `"${v.replace(/["\u0000-\u001f\u007f]/g, "")}"`;
}

/** Fold a content line at 75 octets, never inside a UTF-8 character (RFC 5545 section 3.1). */
function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    if (bytes + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

function utcStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function toDate(v: Date | string, what: string): Date {
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`${what} is not a valid date and time`);
  return d;
}

function person(kind: "ORGANIZER" | "ATTENDEE", p: Address, extra: string[] = []): string {
  const params = [...(p.name ? [`CN=${paramValue(p.name)}`] : []), ...extra];
  if (/[\r\n]/.test(p.address)) throw new Error("addresses must be one line");
  return `${kind}${params.length ? `;${params.join(";")}` : ""}:mailto:${p.address}`;
}

function calendar(method: CalendarMethod, event: string[]): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "PRODID:-//Mailpact//Mailpact 0.1//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    `METHOD:${method}`,
    "BEGIN:VEVENT",
    ...event,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

export interface InviteOptions {
  /** Who sends the invite (usually the agent's own address). Answers go here. */
  organizer: AddressInput;
  attendees: AddressInput[];
  summary: string;
  start: Date | string;
  end: Date | string;
  /** All-day event: start and end are dates; end is the day after the last day. */
  allDay?: boolean;
  description?: string;
  location?: string;
  /** Keep the same uid to update or cancel an invite you sent before. Made for you when left out. */
  uid?: string;
  /** Raise it each time you change or cancel an invite you sent (0 for a new one). */
  sequence?: number;
  /** true makes a cancellation (METHOD:CANCEL) of the invite with this uid. */
  cancel?: boolean;
  now?: Date;
}

export interface BuiltCalendar {
  method: CalendarMethod;
  /** The iCalendar text, CRLF line endings. */
  ics: string;
  uid: string;
}

/** Make a new invite (METHOD:REQUEST), or a cancellation with `cancel: true`. Times are written in UTC. */
export function buildInvite(opts: InviteOptions): BuiltCalendar {
  const organizer = toAddress(opts.organizer);
  const attendees = opts.attendees.map(toAddress);
  if (!attendees.length) throw new Error("An invite needs at least one attendee");
  if (!opts.summary.trim()) throw new Error("An invite needs a title");
  const start = toDate(opts.start, "start");
  const end = toDate(opts.end, "end");
  if (end.getTime() <= start.getTime()) throw new Error("end must be after start");
  const uid = opts.uid ?? `${randomUUID()}@${domainOf(organizer.address) || "mailpact"}`;
  if (/[\r\n]/.test(uid)) throw new Error("uid must be one line");
  const method: CalendarMethod = opts.cancel ? "CANCEL" : "REQUEST";
  const when = opts.allDay
    ? [`DTSTART;VALUE=DATE:${utcStamp(start).slice(0, 8)}`, `DTEND;VALUE=DATE:${utcStamp(end).slice(0, 8)}`]
    : [`DTSTART:${utcStamp(start)}`, `DTEND:${utcStamp(end)}`];
  const event = [
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(opts.now ?? new Date())}`,
    `SEQUENCE:${opts.sequence ?? 0}`,
    ...when,
    `SUMMARY:${escapeText(opts.summary)}`,
    ...(opts.description ? [`DESCRIPTION:${escapeText(opts.description)}`] : []),
    ...(opts.location ? [`LOCATION:${escapeText(opts.location)}`] : []),
    person("ORGANIZER", organizer),
    ...attendees.map((a) => person("ATTENDEE", a, ["ROLE=REQ-PARTICIPANT", "PARTSTAT=NEEDS-ACTION", "RSVP=TRUE"])),
    `STATUS:${opts.cancel ? "CANCELLED" : "CONFIRMED"}`,
    "TRANSP:OPAQUE",
  ];
  return { method, ics: calendar(method, event), uid };
}

export type InviteAnswer = "accept" | "decline" | "tentative" | "propose";

export interface InviteResponseOptions {
  /** The invite being answered (from parseCalendar). */
  event: CalendarEvent;
  /** Who answers: the invited address (usually the agent's own). */
  attendee: AddressInput;
  answer: InviteAnswer;
  /** A short note shown to the organizer (COMMENT). */
  comment?: string;
  /** For "propose": the new time. */
  proposedStart?: Date | string;
  proposedEnd?: Date | string;
  now?: Date;
}

const PARTSTAT: Record<Exclude<InviteAnswer, "propose">, string> = { accept: "ACCEPTED", decline: "DECLINED", tentative: "TENTATIVE" };

function eventTime(name: "DTSTART" | "DTEND", v: string | undefined, allDay: boolean): string[] {
  if (!v) return [];
  if (allDay && /^\d{4}-\d{2}-\d{2}$/.test(v)) return [`${name};VALUE=DATE:${v.replace(/-/g, "")}`];
  const d = new Date(v);
  // Times we could not place in UTC are left out rather than written wrong; UID and SEQUENCE identify the event.
  if (/Z$/.test(v) && !Number.isNaN(d.getTime())) return [`${name}:${utcStamp(d)}`];
  return [];
}

/**
 * Answer an invite: accept, decline or "tentative" (METHOD:REPLY), or propose
 * another time (METHOD:COUNTER). Send it to the organizer.
 * Note: Outlook shows a proposed time with buttons to take it; Gmail and Google
 * Calendar mostly don't, so also say the new time in the email's text.
 */
export function buildInviteResponse(opts: InviteResponseOptions): BuiltCalendar {
  const e = opts.event;
  if (!e.organizer) throw new Error("This invite names no organizer to answer");
  const me = toAddress(opts.attendee);
  const listed = e.attendees.find((a) => sameAddress(a.address, me.address));
  const who: Address = { address: me.address, ...(me.name ? { name: me.name } : listed?.name ? { name: listed.name } : {}) };
  const common = [
    `UID:${e.uid}`,
    `DTSTAMP:${utcStamp(opts.now ?? new Date())}`,
    `SEQUENCE:${e.sequence}`,
    ...(e.recurrenceId ? eventTime("DTSTART", e.recurrenceId, e.allDay).map((l) => l.replace(/^DTSTART/, "RECURRENCE-ID")) : []),
  ];
  const tail = [
    ...(e.summary !== undefined ? [`SUMMARY:${escapeText(e.summary)}`] : []),
    person("ORGANIZER", e.organizer),
    ...(opts.comment ? [`COMMENT:${escapeText(opts.comment)}`] : []),
  ];
  if (opts.answer === "propose") {
    if (opts.proposedStart === undefined || opts.proposedEnd === undefined) throw new Error("Proposing a new time needs proposedStart and proposedEnd");
    const start = toDate(opts.proposedStart, "proposedStart");
    const end = toDate(opts.proposedEnd, "proposedEnd");
    if (end.getTime() <= start.getTime()) throw new Error("proposedEnd must be after proposedStart");
    const event = [
      ...common,
      `DTSTART:${utcStamp(start)}`,
      `DTEND:${utcStamp(end)}`,
      ...tail,
      person("ATTENDEE", who, ["PARTSTAT=TENTATIVE"]),
    ];
    return { method: "COUNTER", ics: calendar("COUNTER", event), uid: e.uid };
  }
  const event = [
    ...common,
    ...eventTime("DTSTART", e.start, e.allDay),
    ...eventTime("DTEND", e.end, e.allDay),
    ...tail,
    person("ATTENDEE", who, [`PARTSTAT=${PARTSTAT[opts.answer]}`]),
  ];
  return { method: "REPLY", ics: calendar("REPLY", event), uid: e.uid };
}

/** A one-line, human description of an event's time, e.g. for an email's text. */
export function describeEventTime(e: Pick<CalendarEvent, "start" | "end" | "allDay" | "timezone" | "localTimeOnly">): string {
  if (!e.start) return "time not given";
  if (e.allDay) {
    // DTEND of an all-day event is the day after the last day.
    const last = e.end && /^\d{4}-\d{2}-\d{2}$/.test(e.end) ? new Date(Date.parse(`${e.end}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : undefined;
    return last && last > e.start ? `all day, ${e.start} to ${last}` : `all day on ${e.start}`;
  }
  const fmt = (v: string) => (/Z$/.test(v) ? `${v.slice(0, 10)} ${v.slice(11, 16)} UTC` : `${v.replace("T", " ").slice(0, 16)}${e.timezone ? ` (${e.timezone})` : ""}`);
  return e.end ? `${fmt(e.start)} to ${fmt(e.end)}` : fmt(e.start);
}
