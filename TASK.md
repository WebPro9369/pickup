# Your task: a waitlist with held spots

Thanks for taking the time. This exercise is meant to look like a real piece of work on a small,
young codebase: a feature that crosses service boundaries, where the happy path is easy and the
interesting part is everything else.

**Time.** Plan for one full working day, about 8 hours, and please don't go beyond it. A smaller
feature that is correct beats a bigger one that mostly works — cut scope when you need to and tell
us what you cut (see [If you run short of time](#if-you-run-short-of-time)).

Start with [README.md](README.md): it explains the system and how to run it (`bin/dev`). Then read
the two service READMEs. The Node services are small but not simple — a leased job queue with
retries, a rate limiter and a circuit breaker in one; sequence numbers, replay and presence in the
other — and this feature has to work *with* that machinery, not around it. Budget time to understand
it before you change it.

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
   - **in the app**, immediately, on whatever Pickup page they have open — through the realtime
     service. This prompt is private: other users must not be able to receive it.

   Everyone looking at the event page should see the roster and the waitlist change live, the same
   way the roster does today.

4. **Loose ends.** Decide what happens to the waitlist and to held spots when an event is cancelled,
   when it starts, and when the organizer edits it. Nobody should be left holding an offer for a
   game that isn't going to happen.

The UI can be as plain as the rest of the app. We are not assessing visual design.

## What this needs from the Node services

The offer e-mail and the private prompt are different from anything the services carry today: they
are **urgent**, they **expire**, and one of them is **private**. Neither service was built for
that. We expect real changes in both.

**Notifier**

- **A retry is not a new request.** Rails retries `POST /notifications` when it gets no answer.
  Today that queues the notification twice. Make the request safely repeatable, durably (it has to
  survive a notifier restart), and decide what happens when the same key arrives with different
  content.
- **An offer e-mail has a deadline.** If it has not been sent by the time the offer ends, it must
  not be sent at all — and Rails must be told that it wasn't, the same way it is told about `sent`
  and `failed`.
- **An offer e-mail is urgent.** The provider is rate limited. An offer must not sit behind a
  backlog of two hundred "new comment" e-mails, and the backlog must still drain.
- **A timeout is ambiguous.** The provider sometimes delivers and never answers, and the worker
  retries. Decide what that should mean for an offer e-mail, and make the pipeline able to express
  your decision per notification rather than globally.

**Realtime**

- **A channel that belongs to one person**, enforced by the gateway from the connection's token —
  on subscribe *and* on everything subscribing triggers.
- **Replay has to stay correct for it.** A user who reconnects, or moves from one page to another,
  inside the history window is replayed what they missed. That is what you want for an offer made
  ten seconds ago, and not what you want for one that expired or was accepted in the meantime.
- **Presence must not leak.** Who is listening on a private channel is nobody else's business.

How much of the remaining logic lives in Rails and how much in Node is your decision, and one of
the things we are interested in.

## What must always be true

These matter more to us than feature completeness.

- **Capacity is never exceeded.** Participants plus held spots never outnumber the event's capacity,
  no matter how many people click at the same moment. (Is that true of the code you were given?)
- **One place per person.** For a given event a user is a participant, or has a spot held, or is
  waiting — never two of those.
- **A freed spot is never lost.** If someone is waiting and the event is still open, the spot ends
  up offered to somebody. This has to survive a process being killed at the worst possible moment —
  in Rails or in Node — and either Node service being down for ten minutes.
- **Outages don't reach the user.** Joining, leaving, accepting and declining keep working, and stay
  fast, when either Node service is slow or down.
- **No e-mail storms.** One held spot should produce one e-mail. Tell us exactly what you guarantee
  here, under which failures, and what you don't.
- **The clock is fair — by your definition.** Rails now learns when an e-mail was actually sent. If
  the offer e-mail could not be sent for ten of the fifteen minutes, what should happen? There is no
  single right answer; pick one and defend it.

## Ground rules

- **Everything in the repository is yours to change.** Not everything in it is right. If you find
  something that undermines the feature, fix it or tell us about it — whichever is the better use of
  your time.
- Work with the services' existing designs. Extending the queue, the lease protocol, the channel
  kinds or the wire protocol is expected; replacing them wholesale needs a very good reason in your
  write-up.
- Treat the fake e-mail provider (`services/notifier/src/provider.ts`) as the outside world: its
  API is `send(email)` and its behaviour is what it is. Build around it; don't make it more
  reliable or give it new abilities.
- **No new infrastructure.** Postgres is what we have. Libraries are fine. If you think the right
  answer needs Redis, a message broker or something else, build what you can without it and make the
  case in your write-up.
- **Tests.** Add them where they buy the most confidence, in Rails and in both Node services.
  `bin/test` must pass when you are done. We care about which behaviours you chose to pin down far
  more than about coverage. Two existing Node tests are named `KNOWN LIMITATION: …`; if you remove a
  limitation, change its test to say what is true now.
- Use the tools you normally use, AI assistants included. You own every line you submit, and we
  will ask you to explain and change it in the follow-up conversation.

## What to send back

1. **The code**, as a git repository with your commit history. Commit the way you normally would.
2. **[DECISIONS.md](DECISIONS.md)**, filled in. One to two pages. The template has the headings; the
   parts we read most closely are how the invariants hold, what happens when things fail, and the
   trade-offs you rejected.

## If you run short of time

Roughly in this order of importance:

1. Rails: the data model and the invariants — waitlist, held spots, accept / decline / expire,
   correct under concurrency.
2. Notifier: the offer e-mail, with repeat-safe requests and a deadline.
3. Realtime: the private channel, correct under replay, and the in-app prompt.
4. Notifier: urgency (priorities) and your per-notification answer to ambiguous timeouts.
5. Live updates of the waitlist for everyone, and UI polish.

Stopping after 3 with a clear, specific note on how you would do 4 and 5 is a good submission.
Skipping 1 to get to 5 is not.

## Trying out failures

You don't need extra tooling:

- Stop and start individual processes — the four commands are at the bottom of [`bin/dev`](bin/dev).
- Make the provider worse or better while everything runs with `PUT /chaos`, and check what users
  actually received with `GET /outbox` (both described in the [README](README.md#watching-and-breaking-things)).
- `GET /stats` on either Node service shows queue depth, breaker state, replays and drops.
- Rails jobs are rows in Postgres (`solid_queue_*`); so is the notifier's queue
  (`psql pickup_notifier_development`).

## What happens next

We read your code and write-up, run it, and try to break it. Then we talk for about 45 minutes: you
walk us through the design, we ask about the decisions, and we change a requirement together to see
how the design bends.

Questions about the task are welcome at any point — asking is not held against you. If something is
ambiguous and you would rather keep going, make an assumption and write it down.
