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

  const text = `Pickup: ${brief}`;
  return { subject: null, body: text.length > SMS_LIMIT ? `${text.slice(0, SMS_LIMIT - 1)}…` : text };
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

  const data = { recipient_name: notification.recipient.name, ...notification.data };
  return { address, ...renderFor(channel, notification.template, data) };
}
