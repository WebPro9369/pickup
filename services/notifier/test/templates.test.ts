import assert from "node:assert/strict";
import { test } from "node:test";
import { compose, DIGEST_TEMPLATE, render, renderDigest, renderFor, TemplateError, templateNames } from "../src/templates.ts";

const comment = (author: string, excerpt: string, event = "Sunday basketball") => ({
  template: "comment_created",
  data: { author_name: author, event_title: event, excerpt },
});

test("renders every known template", () => {
  const data = { participant_name: "Sam", author_name: "Leo", event_title: "Sunday basketball", excerpt: "I'll bring a ball" };

  for (const name of templateNames()) {
    const email = render(name, data);
    assert.ok(email.subject.includes("Sunday basketball"), name);
    assert.ok(email.body.length > 0, name);
  }
});

test("participant_joined names the participant and the event", () => {
  assert.deepEqual(render("participant_joined", { participant_name: "Sam", event_title: "Sunday basketball" }), {
    subject: "Sam joined Sunday basketball",
    body: 'Sam is in for "Sunday basketball".',
  });
});

test("unknown templates are rejected", () => {
  assert.throws(() => render("free_bitcoin", {}), TemplateError);
  assert.throws(() => render("toString", {}), TemplateError);
});

test("missing data is rejected and named", () => {
  assert.throws(() => render("comment_created", { author_name: "Leo" }), /needs: event_title, excerpt/);
});

test("each channel gets its own form of a template", () => {
  const data = { author_name: "Leo", event_title: "Sunday basketball", excerpt: "I can bring a ball" };

  assert.deepEqual(renderFor("email", "comment_created", data), { subject: "New comment on Sunday basketball", body: 'Leo wrote: "I can bring a ball"' });
  assert.deepEqual(renderFor("push", "comment_created", data), { subject: "New comment on Sunday basketball", body: "Leo on Sunday basketball: I can bring a ball" });
  assert.deepEqual(renderFor("sms", "comment_created", data), { subject: null, body: "Pickup: Leo on Sunday basketball: I can bring a ball" });
});

test("a text message never exceeds one segment", () => {
  const sms = renderFor("sms", "comment_created", { author_name: "Leo", event_title: "Sunday basketball", excerpt: "x".repeat(400) });

  assert.equal(sms.body.length, 160);
  assert.ok(sms.body.endsWith("…"));
});

test("a digest lists its items oldest first, and says which event when they share one", () => {
  const items = [comment("Leo", "I can bring a ball"), comment("Sam", "Running late"), comment("Priya", "See you there")];

  assert.deepEqual(renderDigest("email", items), {
    subject: "3 updates on Sunday basketball",
    body: "- Leo on Sunday basketball: I can bring a ball\n- Sam on Sunday basketball: Running late\n- Priya on Sunday basketball: See you there",
  });
  assert.deepEqual(renderDigest("push", items), { subject: "3 updates on Sunday basketball", body: "Priya on Sunday basketball: See you there (+2 more)" });
  assert.deepEqual(renderDigest("sms", items), { subject: null, body: "Pickup: 3 updates on Sunday basketball. Latest: Priya on Sunday basketball: See you there" });
});

test("a digest across several events, or of mixed templates, says so more generally", () => {
  const items = [comment("Leo", "hi"), comment("Sam", "hello", "Doubles tennis"), { template: "event_cancelled", data: { event_title: "Doubles tennis" } }];

  const email = renderDigest("email", items);

  assert.equal(email.subject, "3 updates from Pickup");
  assert.match(email.body, /- Doubles tennis has been cancelled by the organizer\.$/);
  assert.ok(renderDigest("sms", items.concat(items, items)).body.length <= 160);
});

test("compose builds a delivery for a channel, or nothing when the recipient has no such address", () => {
  const recipient = { user_id: 1, email: "Maya@Example.com", name: "Maya" };
  const notification = { recipient, template: "event_cancelled", data: { event_title: "Sunday basketball" } };

  assert.deepEqual(compose(notification, "email"), {
    address: "maya@example.com",
    subject: "Cancelled: Sunday basketball",
    body: 'Sorry - "Sunday basketball" has been cancelled by the organizer.',
  });
  assert.equal(compose(notification, "sms"), null);

  const digest = { recipient, template: DIGEST_TEMPLATE, data: { items: [comment("Leo", "hi"), comment("Sam", "hello")] } };
  assert.equal(compose(digest, "email")?.subject, "2 updates on Sunday basketball");
});

test("the digest template cannot be requested by name", () => {
  assert.throws(() => render(DIGEST_TEMPLATE, {}), TemplateError);
  assert.equal(templateNames().includes(DIGEST_TEMPLATE), false);
});
