# Your task: a waitlist with held spots

Thanks for taking the time. This exercise is meant to look like a real piece of work on a small,
young codebase: a feature that crosses service boundaries, where the happy path is easy and the
interesting part is everything else.

**Time.** Plan for about 6–8 hours. Please don't spend more than one working day. A smaller feature
that is correct beats a bigger one that mostly works — cut scope when you need to and tell us what
you cut (see [If you run short of time](#if-you-run-short-of-time)).

Start with [README.md](README.md): it explains the system and how to run it (`bin/dev`).

## The problem

Popular games fill up within minutes. Everyone who arrives later sees "Full" and leaves — and when
a player drops out the evening before, the spot usually stays empty because nobody who wanted it
finds out.

We want a waitlist. And because people on a waitlist tend to make other plans, a freed spot should
not be silently assigned to them: it should be **held** for them for a short time while we ask.

## What to build

1. **Waitlist.** When an event is full, a signed-in user can join its waitlist instead of the event.
   They can see their position and can leave the waitlist. First come, first served.

2. **Held spots.** When a spot frees up — a participant leaves, or the organizer raises the
   capacity — it is offered to the first person on the waitlist and held for them for a limited
   time: 15 minutes by default, configurable (you will want seconds when you demo it).
   - If they **accept**, they become a participant.
   - If they **decline**, or the time runs out, the spot goes to the next person in line.
   - While a spot is held, nobody else can take it. Clicking "Join" must not jump the queue.

3. **Telling people.** The person a spot is held for needs to find out quickly:
   - by **e-mail**, through the notifier, saying which event and until when the spot is theirs;
   - **in the app**, immediately, if they have Pickup open — through the realtime service. This
     prompt is private: other users must not be able to receive it.

   Everyone looking at the event page should see the roster and the waitlist change live, the same
   way the roster does today.

4. **Loose ends.** Decide what happens to the waitlist and to held spots when an event is cancelled,
   when it starts, and when the organizer edits it. Nobody should be left holding an offer for a
   game that isn't going to happen.

The UI can be as plain as the rest of the app. We are not assessing visual design.

## What must always be true

These matter more to us than feature completeness.

- **Capacity is never exceeded.** Participants plus held spots never outnumber the event's capacity,
  no matter how many people click at the same moment. (Is that true of the code you were given?)
- **One place per person.** For a given event a user is a participant, or has a spot held, or is
  waiting — never two of those.
- **A freed spot is never lost.** If someone is waiting and the event is still open, the spot ends
  up offered to somebody. This has to survive a process being killed at the worst possible moment,
  and the notifier or the realtime service being down for ten minutes.
- **Outages don't reach the user.** Joining, leaving, accepting and declining keep working, and stay
  fast, when either Node service is slow or down.
- **No e-mail storms.** One held spot should produce one e-mail. The provider behind the notifier
  fails, is slow, and sometimes delivers without answering (see
  [services/notifier/README.md](services/notifier/README.md)). Tell us exactly what you guarantee
  here, and what you don't.
- **The clock is fair — by your definition.** If the e-mail could not be sent for ten of the fifteen
  minutes, what should happen? There is no single right answer; pick one and defend it.

## Ground rules

- The feature needs changes in **Rails and in Node**. We expect you to touch both services; how much
  logic goes where is your decision and one of the things we are interested in.
- **Everything in the repository is yours to change.** Not everything in it is right. If you find
  something that undermines the feature, fix it or tell us about it — whichever is the better use of
  your time.
- Treat the fake e-mail provider's behaviour (`services/notifier/src/provider.ts`) as the outside
  world: you can build around it, but don't make it more reliable.
- **No new infrastructure.** Postgres is what we have. Libraries are fine. If you think the right
  answer needs Redis, a message broker or something else, build what you can without it and make the
  case in your write-up.
- **Tests.** Add them where they buy the most confidence, in both Rails and Node. `bin/test` must
  pass when you are done. We care about which behaviours you chose to pin down far more than about
  coverage.
- Use the tools you normally use, AI assistants included. You own every line you submit, and we
  will ask you to explain and change it in the follow-up conversation.

## What to send back

1. **The code**, as a git repository with your commit history. Commit the way you normally would.
2. **[DECISIONS.md](DECISIONS.md)**, filled in. One to two pages. The template has the headings; the
   parts we read most closely are how the invariants hold, what happens when things fail, and the
   trade-offs you rejected.

## If you run short of time

Roughly in this order of importance:

1. The data model and the invariants: waitlist, held spots, accept / decline / expire, correct under
   concurrency.
2. The e-mail, without duplicates, surviving notifier outages.
3. The private in-app prompt.
4. Live updates of the waitlist for everyone, and UI polish.

Stopping after 2 with a clear note on how you would do 3 and 4 is a perfectly good submission.
Skipping 1 to get to 4 is not.

## Trying out failures

You don't need extra tooling:

- Stop and start individual processes — the four commands are at the bottom of [`bin/dev`](bin/dev).
- Make the provider worse or better while everything runs with `PUT /chaos`, and check what users
  actually received with `GET /outbox` (both described in the [README](README.md#watching-and-breaking-things)).
- Jobs are rows in Postgres; inspect them from `bin/rails console`.

## What happens next

We read your code and write-up, run it, and try to break it. Then we talk for about 45 minutes: you
walk us through the design, we ask about the decisions, and we change a requirement together to see
how the design bends.

Questions about the task are welcome at any point — asking is not held against you. If something is
ambiguous and you would rather keep going, make an assumption and write it down.
