/**
 * Mailpact reference library.
 *
 * Layer 1 (disclosure): headers.ts
 * Layer 2 (dual-readable content): intent.ts, message.ts, calendar.ts (invites)
 * Layer 3 (discovery): discovery.ts
 * Layer 4 (trust and safety): signature.ts, safety.ts
 */
export * from "./address.js";
export * from "./headers.js";
export * from "./intent.js";
export * from "./message.js";
export * from "./calendar.js";
export * from "./signature.js";
export * from "./discovery.js";
export * from "./safety.js";
export * from "./recipients.js";
export { parseEntity, walkParts, type Header, type MimePart } from "./mime.js";
