import { describe, expect, it } from "vitest";
import { buildInvite, buildInviteResponse, composeMessage, composeReply, describeEventTime, parseCalendar, parseMessage } from "../src/index.js";

// Shaped like the invites Google Calendar sends.
const GOOGLE_INVITE = [
  "BEGIN:VCALENDAR",
  "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
  "VERSION:2.0",
  "CALSCALE:GREGORIAN",
  "METHOD:REQUEST",
  "BEGIN:VTIMEZONE",
  "TZID:America/New_York",
  "BEGIN:STANDARD",
  "DTSTART:19701101T020000",
  "TZOFFSETFROM:-0400",
  "TZOFFSETTO:-0500",
  "END:STANDARD",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "DTSTART;TZID=America/New_York:20261222T100000",
  "DTEND;TZID=America/New_York:20261222T103000",
  "DTSTAMP:20261218T200000Z",
  "ORGANIZER;CN=Dana Ruiz:mailto:dana@acme.example",
  "UID:abc123@google.com",
  "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=",
  " TRUE;CN=helper@carrierbots.com;X-NUM-GUESTS=0:mailto:helper@carrierbots.com",
  "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Dana Ru",
  " iz:mailto:dana@acme.example",
  "DESCRIPTION:Agenda:\\n1) budget\\, timing\\; next steps",
  "LOCATION:Room 4\\, 2nd floor",
  "SEQUENCE:2",
  "STATUS:CONFIRMED",
  "SUMMARY:Quarterly check-in",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

describe("parseCalendar", () => {
  it("reads a Google-style invite, unfolding lines and converting the time zone", () => {
    const c = parseCalendar(GOOGLE_INVITE)!;
    expect(c.method).toBe("REQUEST");
    expect(c.events).toHaveLength(1);
    const e = c.events[0]!;
    expect(e.uid).toBe("abc123@google.com");
    expect(e.sequence).toBe(2);
    expect(e.summary).toBe("Quarterly check-in");
    expect(e.description).toBe("Agenda:\n1) budget, timing; next steps");
    expect(e.location).toBe("Room 4, 2nd floor");
    // 10:00 in New York in December is 15:00 UTC.
    expect(e.start).toBe("2026-12-22T15:00:00.000Z");
    expect(e.end).toBe("2026-12-22T15:30:00.000Z");
    expect(e.timezone).toBe("America/New_York");
    expect(e.organizer).toEqual({ address: "dana@acme.example", name: "Dana Ruiz" });
    expect(e.attendees.map((a) => [a.address, a.status])).toEqual([
      ["helper@carrierbots.com", "needs-action"],
      ["dana@acme.example", "accepted"],
    ]);
  });

  it("handles daylight saving, Outlook's Windows zone names, all-day events and durations", () => {
    const ics = (body: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x\r\n${body}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    expect(parseCalendar(ics("DTSTART;TZID=Eastern Standard Time:20260701T100000"))!.events[0]!.start).toBe("2026-07-01T14:00:00.000Z");
    const allDay = parseCalendar(ics("DTSTART;VALUE=DATE:20261224"))!.events[0]!;
    expect(allDay).toMatchObject({ start: "2026-12-24", end: "2026-12-25", allDay: true });
    expect(describeEventTime(allDay)).toBe("all day on 2026-12-24");
    expect(describeEventTime({ ...allDay, end: "2026-12-27" })).toBe("all day, 2026-12-24 to 2026-12-26");
    expect(parseCalendar(ics("DTSTART:20261224T090000Z\r\nDURATION:PT1H30M"))!.events[0]!.end).toBe("2026-12-24T10:30:00.000Z");
    const unknown = parseCalendar(ics("DTSTART;TZID=Mars/Olympus:20261224T090000"))!.events[0]!;
    expect(unknown).toMatchObject({ start: "2026-12-24T09:00:00", localTimeOnly: true, timezone: "Mars/Olympus" });
    expect(describeEventTime(unknown)).toBe("2026-12-24 09:00 (Mars/Olympus)");
  });

  it("returns undefined for text that is not a calendar, and skips events without a UID", () => {
    expect(parseCalendar("hello")).toBeUndefined();
    expect(parseCalendar("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:x\r\nEND:VEVENT\r\nEND:VCALENDAR")!.events).toEqual([]);
  });
});

describe("building invites and answers", () => {
  const now = new Date("2026-12-18T12:00:00Z");

  it("builds an invite that reads back the same", () => {
    const inv = buildInvite({
      organizer: { name: "Helper Bot", address: "helper@carrierbots.com" },
      attendees: [{ name: "Sam Lee", address: "sam@example.com" }],
      summary: "Intro call; budget, timing",
      description: "Line one\nLine two",
      location: "https://meet.example/abc",
      start: "2026-12-22T15:00:00Z",
      end: "2026-12-22T15:30:00Z",
      uid: "fixed@carrierbots.com",
      now,
    });
    expect(inv.method).toBe("REQUEST");
    expect(inv.ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    const e = parseCalendar(inv.ics)!.events[0]!;
    expect(e).toMatchObject({
      uid: "fixed@carrierbots.com",
      summary: "Intro call; budget, timing",
      description: "Line one\nLine two",
      location: "https://meet.example/abc",
      start: "2026-12-22T15:00:00.000Z",
      end: "2026-12-22T15:30:00.000Z",
      organizer: { address: "helper@carrierbots.com", name: "Helper Bot" },
    });
    expect(e.attendees[0]).toMatchObject({ address: "sam@example.com", name: "Sam Lee", status: "needs-action" });
  });

  it("refuses bad times and folds long non-ASCII lines without splitting characters", () => {
    expect(() => buildInvite({ organizer: "a@x.example", attendees: ["b@y.example"], summary: "x", start: "2026-12-22T15:00:00Z", end: "2026-12-22T14:00:00Z" })).toThrow(/after start/);
    expect(() => buildInvite({ organizer: "a@x.example", attendees: ["b@y.example"], summary: "x", start: "soon", end: "later" })).toThrow(/valid date/);
    const inv = buildInvite({ organizer: "a@x.example", attendees: ["b@y.example"], summary: "Réunion ".repeat(30), start: "2026-12-22T15:00:00Z", end: "2026-12-22T16:00:00Z" });
    expect(inv.ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    expect(parseCalendar(inv.ics)!.events[0]!.summary).toBe("Réunion ".repeat(30));
  });

  it("accepts, declines and proposes a new time", () => {
    const event = parseCalendar(GOOGLE_INVITE)!.events[0]!;
    const yes = buildInviteResponse({ event, attendee: "helper@carrierbots.com", answer: "accept", comment: "See you then", now });
    expect(yes.method).toBe("REPLY");
    const r = parseCalendar(yes.ics)!;
    expect(r.method).toBe("REPLY");
    expect(r.events[0]).toMatchObject({ uid: "abc123@google.com", sequence: 2, start: "2026-12-22T15:00:00.000Z", comment: "See you then" });
    expect(r.events[0]!.attendees).toEqual([{ address: "helper@carrierbots.com", name: "helper@carrierbots.com", status: "accepted" }]);

    const no = parseCalendar(buildInviteResponse({ event, attendee: "helper@carrierbots.com", answer: "decline", now }).ics)!;
    expect(no.events[0]!.attendees[0]!.status).toBe("declined");

    const counter = buildInviteResponse({
      event,
      attendee: "helper@carrierbots.com",
      answer: "propose",
      proposedStart: "2026-12-23T15:00:00Z",
      proposedEnd: "2026-12-23T15:30:00Z",
      now,
    });
    expect(counter.method).toBe("COUNTER");
    expect(parseCalendar(counter.ics)!.events[0]).toMatchObject({ start: "2026-12-23T15:00:00.000Z", end: "2026-12-23T15:30:00.000Z" });
    expect(() => buildInviteResponse({ event, attendee: "helper@carrierbots.com", answer: "propose", now })).toThrow(/proposedStart/);
  });
});

describe("invites in email", () => {
  const base = {
    from: "helper@carrierbots.com",
    to: ["sam@example.com"],
    subject: "Invitation: Intro call",
    agentOf: ["owner@example.com"],
    autonomy: "autonomous" as const,
    text: "Sam, here is an invite for our intro call.",
  };

  it("puts the invite next to the text and as invite.ics, and reads it back", async () => {
    const inv = buildInvite({ organizer: base.from, attendees: base.to, summary: "Intro call", start: "2026-12-22T15:00:00Z", end: "2026-12-22T15:30:00Z" });
    const sent = await composeMessage({ ...base, calendar: inv });
    expect(sent.raw).toMatch(/Content-Type: multipart\/alternative/);
    expect(sent.raw).toMatch(/Content-Type: text\/calendar; method=REQUEST; charset=utf-8/);
    expect(sent.raw).toMatch(/filename="invite\.ics"/);
    const m = parseMessage(sent.raw);
    expect(m.text).toContain("here is an invite");
    expect(m.calendar?.method).toBe("REQUEST");
    expect(m.calendar?.events[0]?.uid).toBe(inv.uid);
    await expect(composeMessage({ ...base, calendar: { method: "REPLY", ics: inv.ics } })).rejects.toThrow(/METHOD/);
  });

  it("finds an invite that comes only as an attached .ics file", async () => {
    const sent = await composeMessage({ ...base, attachments: [{ filename: "event.ics", contentType: "application/ics", content: GOOGLE_INVITE }] });
    expect(parseMessage(sent.raw).calendar?.events[0]?.summary).toBe("Quarterly check-in");
  });

  it("threads replies: References, In-Reply-To, Reply-To and one thread id", async () => {
    const first = await composeMessage({ ...base, extraHeaders: [["Reply-To", "desk@example.com"]] });
    const m1 = parseMessage(first.raw);
    expect(m1.replyTo.map((a) => a.address)).toEqual(["desk@example.com"]);
    expect(m1.threadId).toBe(first.messageId);
    const second = await composeReply(m1, { from: "sam@example.com", agentOf: ["sam@example.com"], autonomy: "autonomous", text: "ok" });
    const m2 = parseMessage(second.raw);
    expect(m2.inReplyTo).toBe(first.messageId);
    expect(m2.threadId).toBe(first.messageId);
    const third = await composeReply(m2, { from: "helper@carrierbots.com", agentOf: ["owner@example.com"], autonomy: "autonomous", text: "thanks" });
    const m3 = parseMessage(third.raw);
    expect(m3.references).toEqual([first.messageId, second.messageId]);
    expect(m3.threadId).toBe(first.messageId);
    expect(m3.subject).toBe("Re: Invitation: Intro call");
  });
});
