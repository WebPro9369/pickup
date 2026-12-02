import { addressFor, type Channel, type Recipient } from "./channels.ts";

export interface RenderedEmail {
  subject: string;
  body: string;
}

/** What goes to the provider for one channel. `subject` is the e-mail subject or push title; SMS has none. */
export interface Content {
  subject: string | null;
  body: string;
}

export class TemplateError extends Error {}

type Data = Record<string, unknown>;

interface Template {
  /** Keys that must be present (as non-empty strings or numbers) in `data`. */
  requires: string[];
  render(data: Record<string, string>): RenderedEmail;
  /** One short line for a lock screen or a text message. Defaults to the e-mail subject. */
  brief?(data: Record<string, string>): string;
}

const templates: Record<string, Template> = {
  participant_joined: {
    requires: ["participant_name", "event_title"],
    render: (d) => ({
      subject: `${d.participant_name} joined ${d.event_title}`,
      body: `${d.participant_name} is in for "${d.event_title}".`,
    }),
  },
  participant_left: {
    requires: ["participant_name", "event_title"],
    render: (d) => ({
      subject: `${d.participant_name} left ${d.event_title}`,
      body: `${d.participant_name} can't make it to "${d.event_title}" any more. A spot just opened up.`,
    }),
    brief: (d) => `${d.participant_name} left ${d.event_title} - a spot just opened up.`,
  },
  comment_created: {
    requires: ["author_name", "event_title", "excerpt"],
    render: (d) => ({
      subject: `New comment on ${d.event_title}`,
      body: `${d.author_name} wrote: "${d.excerpt}"`,
    }),
    brief: (d) => `${d.author_name} on ${d.event_title}: ${d.excerpt}`,
  },
  event_cancelled: {
    requires: ["event_title"],
    render: (d) => ({
      subject: `Cancelled: ${d.event_title}`,
      body: `Sorry - "${d.event_title}" has been cancelled by the organizer.`,
    }),
    brief: (d) => `${d.event_title} has been cancelled by the organizer.`,
  },
};

// A text message is billed per 160 characters. One segment is plenty.
const SMS_LIMIT = 160;

/**
 * The template of a digest: one message standing for several notifications.
 * It is created by the notifier itself and cannot be requested by a caller;
 * its `data.items` are the template and data of each notification it carries.
 */
export const DIGEST_TEMPLATE = "digest";

export interface DigestItem {
  template: string;
  data: Data;
}

export function templateNames(): string[] {
  return Object.keys(templates);
}

function prepare(name: string, data: Data): { template: Template; values: Record<string, string> } {
  const template = Object.hasOwn(templates, name) ? templates[name] : undefined;
  if (!template) throw new TemplateError(`Unknown template "${name}"`);

  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string" || typeof value === "number") values[key] = String(value);
  }

  const missing = template.requires.filter((key) => !values[key]);
  if (missing.length > 0) throw new TemplateError(`Template "${name}" needs: ${missing.join(", ")}`);

  return { template, values };
}

/** Renders `name` with `data` as an e-mail. Throws TemplateError for unknown templates or missing data. */
export function render(name: string, data: Data): RenderedEmail {
  const { template, values } = prepare(name, data);
  return template.render(values);
}

/**
 * Renders `name` for one channel:
 *   email  subject + full body
 *   push   the subject as title, one short line as body
 *   sms    one short line, cut to a single segment
 */
export function renderFor(channel: Channel, name: string, data: Data): Content {
  const { template, values } = prepare(name, data);
  const email = template.render(values);
  if (channel === "email") return email;

  const brief = template.brief?.(values) ?? email.subject;
  if (channel === "push") return { subject: email.subject, body: brief };

  return { subject: null, body: clip(`Pickup: ${brief}`, SMS_LIMIT) };
}

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

/** The one-line version of a notification, as used for push, SMS and digest entries. */
export function brief(name: string, data: Data): string {
  const { template, values } = prepare(name, data);
  return template.brief?.(values) ?? template.render(values).subject;
}

/**
 * Renders several notifications as one message:
 *   email  a subject counting them, and one line each, oldest first
 *   push   the same title, the latest line, and how many more there are
 *   sms    the count and the latest line, in a single segment
 * If they are all about the same event, the subject says which.
 */
export function renderDigest(channel: Channel, items: DigestItem[], recipientName?: string): Content {
  const lines = items.map((item) => brief(item.template, { recipient_name: recipientName, ...item.data }));
  const events = new Set(items.map((item) => item.data.event_title).filter((title) => typeof title === "string" && title !== ""));
  const about = events.size === 1 ? ` on ${[...events][0] as string}` : " from Pickup";
  const subject = `${lines.length} updates${about}`;
  const latest = lines.at(-1) ?? "";

  switch (channel) {
    case "email":
      return { subject, body: lines.map((line) => `- ${line}`).join("\n") };
    case "push":
      return { subject, body: lines.length > 1 ? `${latest} (+${lines.length - 1} more)` : latest };
    case "sms":
      return { subject: null, body: clip(`Pickup: ${subject}. Latest: ${latest}`, SMS_LIMIT) };
  }
}

export interface Composed extends Content {
  address: string;
}

/**
 * Everything needed to create a delivery of this notification on `channel`,
 * or null when the recipient cannot be reached that way.
 */
export function compose(notification: { recipient: Recipient; template: string; data: Data }, channel: Channel): Composed | null {
  const address = addressFor(notification.recipient, channel);
  if (!address) return null;

  if (notification.template === DIGEST_TEMPLATE) {
    const items = (notification.data.items ?? []) as DigestItem[];
    return { address, ...renderDigest(channel, items, notification.recipient.name) };
  }

  const data = { recipient_name: notification.recipient.name, ...notification.data };
  return { address, ...renderFor(channel, notification.template, data) };
}
