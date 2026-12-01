import assert from "node:assert/strict";
import { test } from "node:test";
import { render, TemplateError, templateNames } from "../src/templates.ts";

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
