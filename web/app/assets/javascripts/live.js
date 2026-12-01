// Keeps an event page up to date over a WebSocket to the realtime service.
// The full protocol is described in services/realtime/README.md. In short:
//
//   -> { type: "subscribe", channel, epoch?, last_seq? }     (epoch/last_seq when resuming)
//   <- { type: "subscribed", channel, epoch, seq, members }
//   <- { type: "message", channel, seq, event, data }        (numbered per channel)
//   <- { type: "resync", channel }                           (missed too much: reload state)
//   <- { type: "presence", channel, joined, left, count }
//   <- { type: "token_expiring" }  ->  { type: "auth", token }
//   <- { type: "reconnect", after_ms }                       (the server is restarting)
//
// The page rendered by Rails is always the source of truth. Messages only save
// a reload; whenever we can't be sure we saw everything, we fetch the truth again.
(() => {
  const root = document.getElementById("event");
  if (!root || !root.dataset.realtimeToken) return;

  const { realtimeUrl, channel, rosterUrl, commentsUrl, tokenUrl } = root.dataset;
  const status = document.getElementById("live-status");
  const presence = document.getElementById("presence");

  const CLOSE_TOKEN_EXPIRED = 4401;

  let token = root.dataset.realtimeToken;
  let socket = null;
  let attempts = 0;
  let opened = false;
  // Where we are in the channel's stream; sent when re-subscribing so the server can replay what we missed.
  let position = null; // { epoch, seq }
  let reconnectDelay = null; // set when the server tells us when to come back

  function setStatus(live) {
    status.hidden = false;
    status.textContent = live ? "● live" : "○ offline";
    if (!live) presence.hidden = true;
  }

  function showPresence(count) {
    presence.hidden = count < 2;
    presence.textContent = `${count} here now`;
  }

  function appendComment(comment) {
    if (document.getElementById(`comment-${comment.id}`)) return;

    const item = document.createElement("li");
    item.id = `comment-${comment.id}`;
    item.className = "comment";

    const author = document.createElement("strong");
    author.textContent = comment.author.name;
    const time = document.createElement("time");
    time.className = "muted";
    time.textContent = " just now";
    const body = document.createElement("p");
    body.textContent = comment.body;

    item.append(author, time, body);
    document.getElementById("comments").append(item);
  }

  async function refresh(url, elementId) {
    const response = await fetch(url, { headers: { Accept: "text/html" } });
    if (response.ok) document.getElementById(elementId).innerHTML = await response.text();
  }

  const refreshRoster = () => refresh(rosterUrl, "roster");
  const refreshEverything = () => Promise.all([refreshRoster(), refresh(commentsUrl, "comments")]);

  const handlers = {
    "comment.created": appendComment,
    "roster.changed": refreshRoster,
    "event.cancelled": () => window.location.reload(),
  };

  async function fetchToken() {
    const response = await fetch(tokenUrl, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`Could not refresh the realtime token (${response.status})`);
    token = (await response.json()).token;
    return token;
  }

  function onFrame(frame) {
    switch (frame.type) {
      case "subscribed":
        attempts = 0;
        setStatus(true);
        showPresence(frame.members ? frame.members.length : 0);
        // First connection: the page is seconds old, but a comment or a roster change may
        // have slipped in between Rails rendering it and this subscription starting.
        if (!position) refreshEverything();
        // Replayed messages (if any) follow and move the position forward one by one.
        position = { epoch: frame.epoch, seq: position && position.epoch === frame.epoch ? position.seq : frame.seq };
        break;

      case "message":
        // Replays and live traffic can't overlap, but ignoring anything we have already seen costs nothing.
        if (position && frame.seq <= position.seq) return;
        if (position) position.seq = frame.seq;
        if (handlers[frame.event]) handlers[frame.event](frame.data);
        break;

      case "resync":
        // The server can't tell us what we missed. Ask Rails for the current state instead.
        refreshEverything();
        break;

      case "presence":
        showPresence(frame.count);
        break;

      case "token_expiring":
        fetchToken()
          .then((fresh) => socket.send(JSON.stringify({ type: "auth", token: fresh })))
          .catch(() => {}); // If this fails we are closed with 4401 and recover on reconnect.
        break;

      case "reconnect":
        reconnectDelay = frame.after_ms;
        break;
    }
  }

  function connect() {
    socket = new WebSocket(`${realtimeUrl}/ws?token=${encodeURIComponent(token)}`);

    opened = false;

    socket.addEventListener("open", () => {
      opened = true;
      const resume = position ? { epoch: position.epoch, last_seq: position.seq } : {};
      socket.send(JSON.stringify({ type: "subscribe", channel, ...resume }));
    });

    socket.addEventListener("message", (message) => onFrame(JSON.parse(message.data)));

    socket.addEventListener("close", async (event) => {
      setStatus(false);

      // Expired while connected, or refused outright (most likely a page that sat open past its token's lifetime).
      if (event.code === CLOSE_TOKEN_EXPIRED || !opened) await fetchToken().catch(() => {});

      // Exponential backoff with jitter, unless the server told us when to return.
      const backoff = Math.min(1000 * 2 ** attempts, 15000) * (0.5 + Math.random() / 2);
      const delay = reconnectDelay ?? backoff;
      reconnectDelay = null;
      attempts += 1;
      setTimeout(connect, delay);
    });
  }

  connect();
})();
