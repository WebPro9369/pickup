// Keeps an event page up to date over a WebSocket to the realtime service.
//
// Protocol (see services/realtime/README.md):
//   -> { type: "subscribe", channel: "event:42" }
//   <- { type: "subscribed", channel: "event:42" }
//   <- { type: "message", channel: "event:42", event: "comment.created", data: {...} }
(() => {
  const root = document.getElementById("event");
  if (!root || !root.dataset.realtimeToken) return;

  const { realtimeUrl, realtimeToken, channel, rosterUrl } = root.dataset;
  const status = document.getElementById("live-status");
  let attempts = 0;

  function setStatus(live) {
    status.hidden = false;
    status.textContent = live ? "● live" : "○ offline";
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

  async function refreshRoster() {
    const response = await fetch(rosterUrl, { headers: { Accept: "text/html" } });
    if (response.ok) document.getElementById("roster").innerHTML = await response.text();
  }

  const handlers = {
    "comment.created": appendComment,
    "roster.changed": refreshRoster,
    "event.cancelled": () => window.location.reload(),
  };

  function connect() {
    const socket = new WebSocket(`${realtimeUrl}/ws?token=${encodeURIComponent(realtimeToken)}`);

    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ type: "subscribe", channel }));
    });

    socket.addEventListener("message", (message) => {
      const frame = JSON.parse(message.data);
      if (frame.type === "subscribed") {
        attempts = 0;
        setStatus(true);
        // We may have missed changes while disconnected.
        refreshRoster();
      } else if (frame.type === "message" && handlers[frame.event]) {
        handlers[frame.event](frame.data);
      }
    });

    socket.addEventListener("close", () => {
      setStatus(false);
      // The token expires after an hour; a page reload gets a fresh one.
      setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000));
    });
  }

  connect();
})();
