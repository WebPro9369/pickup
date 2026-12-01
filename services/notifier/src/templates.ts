export interface RenderedEmail {
  subject: string;
  body: string;
}

export class TemplateError extends Error {}

type Data = Record<string, unknown>;

interface Template {
  /** Keys that must be present (as non-empty strings or numbers) in `data`. */
  requires: string[];
  render(data: Record<string, string>): RenderedEmail;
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
  },
  comment_created: {
    requires: ["author_name", "event_title", "excerpt"],
    render: (d) => ({
      subject: `New comment on ${d.event_title}`,
      body: `${d.author_name} wrote: "${d.excerpt}"`,
    }),
  },
  event_cancelled: {
    requires: ["event_title"],
    render: (d) => ({
      subject: `Cancelled: ${d.event_title}`,
      body: `Sorry - "${d.event_title}" has been cancelled by the organizer.`,
    }),
  },
};

export function templateNames(): string[] {
  return Object.keys(templates);
}

/** Renders `name` with `data`. Throws TemplateError for unknown templates or missing data. */
export function render(name: string, data: Data): RenderedEmail {
  const template = Object.hasOwn(templates, name) ? templates[name] : undefined;
  if (!template) throw new TemplateError(`Unknown template "${name}"`);

  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string" || typeof value === "number") values[key] = String(value);
  }

  const missing = template.requires.filter((key) => !values[key]);
  if (missing.length > 0) throw new TemplateError(`Template "${name}" needs: ${missing.join(", ")}`);

  return template.render(values);
}
