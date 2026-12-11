import { hasLink } from "/linkcheck.js";

(() => {
  const $ = (id) => document.getElementById(id);
  const landing = $("landing");
  const chat = $("chat");
  const foot = $("foot");
  const log = $("log");
  const input = $("input");
  const sendBtn = $("send");
  const skipBtn = $("skip");
  const skipLabel = $("skip-label");
  const ringFill = $("ring-fill");
  const typingEl = $("typing");
  const onlineEl = $("online");
  const toastEl = $("toast");
  const statusEl = $("status");
  const checkEl = $("check");
  const agree = $("agree");
  const startBtn = $("start");
  const RING = 100.53; // circumference of the countdown ring

  // idle | verifying | searching | chatting | ended
  let state = "idle";
  let ws = null;
  let online = false; // socket open and the server said hello
  let sid = null; // our session; kept across reconnects so a chat survives them
  let freshSid = null;
  let verified = false;
  let siteKey = null;
  let wantStart = false;
  let stopped = false; // server refused us; don't reconnect
  let retryMs = 300;
  let pingTimer = 0;
  let reconnectTimer = 0;
  // Vercel freezes a connection's server at 5 minutes, so the page moves to a
  // fresh connection at 4.5 minutes, before anything is lost.
  const ROTATE_MS = 270000;
  let rotateTimer = 0;
  let rotating = false;
  let oldWs = null; // the connection being replaced; still used to send until the new one is ready

  let minStay = 15000;
  let lockEnd = 0;
  let rafId = 0;

  // ---------- connection ----------
  // A dropped connection (Vercel's 5-minute limit, a phone switching
  // networks or apps) reconnects and resumes the same chat. The server keeps
  // the chat open for a minute while that happens.
  function connect() {
    clearTimeout(reconnectTimer);
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(`${proto}//${location.host}/api/ws`);
    ws = sock;

    sock.onmessage = (e) => {
      if (sock !== ws) return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      handle(m);
    };

    sock.onclose = (e) => {
      if (sock !== ws) return; // an older connection we already replaced
      online = false;
      clearInterval(pingTimer);
      if (stopped || e.code === 4000 || e.code === 4009 || e.code === 4011 || e.code === 4012) return;
      if (state === "chatting" || state === "searching") {
        statusEl.textContent = "Reconnecting…";
        input.disabled = sendBtn.disabled = true;
      }
      reconnectTimer = setTimeout(connect, e.code === 4008 ? 60000 : retryMs);
      retryMs = Math.min(retryMs * 2, 5000);
    };
  }

  // Background tabs and sleeping phones delay timers, so reconnect at once
  // when the page is visible again or the network comes back.
  function reconnectNow() {
    if (stopped || (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN))) return;
    retryMs = 300;
    connect();
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) reconnectNow();
  });
  window.addEventListener("online", reconnectNow);

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
    else if (oldWs && oldWs.readyState === WebSocket.OPEN) oldWs.send(JSON.stringify(obj));
  }

  function rotate() {
    if (stopped || rotating || !ws || ws.readyState !== WebSocket.OPEN) return;
    rotating = true;
    oldWs = ws;
    ws = null;
    connect(); // the new connection takes over the same session on "hello"
  }

  function finishRotation() {
    rotating = false;
    if (oldWs) {
      try { oldWs.close(1000); } catch {}
      oldWs = null;
    }
  }

  // ---------- starting a chat ----------
  function begin() {
    if (!online) {
      wantStart = true;
      return;
    }
    wantStart = false;
    if (verified) return find();
    setState("verifying");
    if (!siteKey) return send({ type: "verify", agreed: true });
    checkEl.hidden = false;
    loadTurnstile(() => {
      const box = $("human-check-box");
      box.replaceChildren();
      window.turnstile.render(box, {
        sitekey: siteKey,
        theme: "dark",
        callback: (token) => send({ type: "verify", agreed: true, token }),
        "error-callback": () => toast("The check didn't load. Refresh and try again."),
      });
    });
  }

  let turnstileLoading = false;
  let turnstileWaiters = [];
  function loadTurnstile(done) {
    if (window.turnstile && typeof window.turnstile.render === "function") return done();
    turnstileWaiters.push(done);
    if (turnstileLoading) return;
    turnstileLoading = true;
    window.__lingerTurnstileReady = () => turnstileWaiters.splice(0).forEach((f) => f());
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__lingerTurnstileReady";
    s.async = true;
    s.onerror = () => toast("Couldn't load the human check. Check your connection.");
    document.head.appendChild(s);
  }

  function find() {
    log.replaceChildren();
    setState("searching");
    sys("Looking for a stranger…");
    send({ type: "find" });
  }

  // ---------- server events ----------
  function handle(m) {
    switch (m.type) {
      case "hello":
        online = true;
        retryMs = 300;
        freshSid = m.sid;
        siteKey = m.turnstileSiteKey;
        minStay = m.minStayMs;
        clearInterval(pingTimer);
        pingTimer = setInterval(() => send({ type: "ping" }), 20000);
        clearTimeout(rotateTimer);
        rotateTimer = setTimeout(rotate, ROTATE_MS);
        if (sid && (rotating || state === "chatting" || state === "searching")) {
          send({ type: "resume", sid }); // pick up the chat where it was
        } else {
          sid = freshSid;
          verified = false;
          if (state === "verifying" || wantStart) begin();
        }
        break;

      case "resumed": {
        sid = m.sid;
        verified = m.verified;
        const wasRotating = rotating;
        finishRotation();
        if (m.state === "chatting") {
          lockEnd = performance.now() + m.lockRemainingMs;
          setState("chatting");
        } else if (m.state === "searching") {
          setState("searching");
        } else if (state === "chatting" || !wasRotating) {
          sys("<strong>Stranger left.</strong>");
          setState("ended");
        }
        // A handover while idle or between chats changes nothing on screen.
        break;
      }

      case "resume_failed":
        finishRotation();
        sid = freshSid;
        verified = false;
        if (state === "chatting") sys("Connection lost. The chat ended.");
        setState("ended");
        break;

      case "verified":
        verified = true;
        checkEl.hidden = true;
        find();
        break;

      case "verify_failed":
        toast("The check failed. Try again.");
        if (window.turnstile) window.turnstile.reset();
        break;

      case "need_verify":
        verified = false;
        begin();
        break;

      case "online":
        // Shows "100+" until more than 100 people are really online, then the
        // real count.
        onlineEl.textContent = m.count > 100 ? m.count.toLocaleString() : "100+";
        break;

      case "searching":
      case "idle":
        break;

      case "matched":
        minStay = m.minStayMs;
        lockEnd = performance.now() + m.lockRemainingMs;
        log.replaceChildren();
        sys("<strong>You're chatting with a stranger.</strong> Say hi!");
        sys(`Neither of you can skip for ${Math.round(minStay / 1000)} seconds.`);
        setState("chatting");
        input.focus();
        notify("Stranger found");
        break;

      case "msg":
        showTyping(false);
        bubble(m.text, "them");
        notify("New message");
        break;

      case "typing":
        showTyping(m.on);
        break;

      case "skip_denied":
        lockEnd = performance.now() + m.remainingMs;
        denySkip();
        break;

      case "ended":
        showTyping(false);
        if (m.reason === "you_skipped") {
          find(); // straight on to the next stranger
          return;
        }
        sys(m.reason === "skipped" ? "<strong>Stranger skipped.</strong>" : "<strong>Stranger left.</strong>");
        setState("ended");
        notify("Stranger left");
        break;

      case "partner_away":
        statusEl.textContent = "Stranger's connection dropped…";
        sys("Stranger's connection dropped. Waiting up to a minute for them to come back…");
        break;

      case "partner_back":
        statusEl.textContent = "Chatting with a stranger";
        sys("Stranger is back.");
        break;

      case "fatal":
        if (m.retry) {
          // A passing problem: the connection closes and the page retries.
          statusEl.textContent = m.message;
          break;
        }
        stopped = true;
        checkEl.hidden = true;
        if (chat.hidden) showChat();
        sys(`<strong>${escapeHtml(m.message)}</strong>`);
        setState("ended");
        skipBtn.disabled = true;
        break;

      case "error":
        toast(m.message);
        break;
    }
  }

  // ---------- UI state ----------
  function setState(next) {
    state = next;
    const chatting = state === "chatting";
    input.disabled = !chatting;
    sendBtn.disabled = !chatting;
    input.placeholder = chatting
      ? "Say hi…"
      : state === "searching"
        ? "Waiting for a stranger…"
        : state === "verifying"
          ? "One moment…"
          : "Chat ended";
    statusEl.textContent = {
      verifying: "Checking you're a person…",
      searching: "Looking for a stranger…",
      chatting: "Chatting with a stranger",
      ended: "Chat ended",
      idle: "",
    }[state];
    cancelAnimationFrame(rafId);

    if (state === "searching" || state === "verifying") setSkip("cancel", "Cancel");
    else if (state === "ended") setSkip("new", "New");
    else if (chatting) tick();
  }

  function setSkip(dataState, label) {
    skipBtn.dataset.state = dataState;
    skipLabel.textContent = label;
    skipBtn.setAttribute("aria-label", dataState === "locked" ? `Skip available in ${label}` : label);
  }

  // Countdown ring on the skip button
  function tick() {
    const left = lockEnd - performance.now();
    if (left > 0) {
      ringFill.style.strokeDashoffset = String(RING * Math.min(1, left / minStay));
      const secs = Math.ceil(left / 1000) + "s";
      if (skipLabel.textContent !== secs) setSkip("locked", secs);
      rafId = requestAnimationFrame(tick);
    } else {
      setSkip("ready", "Skip");
    }
  }

  function denySkip() {
    const secs = Math.max(1, Math.ceil((lockEnd - performance.now()) / 1000));
    toast(`Give it a chance. You can skip in ${secs}s.`);
    skipBtn.classList.remove("shake");
    void skipBtn.offsetWidth; // restart the animation
    skipBtn.classList.add("shake");
  }

  function onSkip() {
    if (skipBtn.disabled) return;
    if (state === "searching" || state === "verifying") {
      send({ type: "cancel" });
      checkEl.hidden = true;
      sys("Stopped looking.");
      setState("ended");
    } else if (state === "ended") {
      begin();
    } else if (state === "chatting") {
      if (performance.now() < lockEnd) denySkip();
      else send({ type: "skip" });
    }
  }

  function showChat() {
    landing.hidden = true;
    foot.hidden = true;
    chat.hidden = false;
  }

  // ---------- log ----------
  function atBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  }
  function append(el) {
    const stick = atBottom();
    log.appendChild(el);
    if (stick) log.scrollTop = log.scrollHeight;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }
  // `html` is only ever our own fixed strings (server text goes through escapeHtml).
  function sys(html) {
    const el = document.createElement("div");
    el.className = "sys";
    el.innerHTML = html;
    append(el);
  }
  function bubble(text, who) {
    const el = document.createElement("div");
    el.className = `bubble ${who}`;
    el.textContent = text; // user text: never innerHTML
    append(el);
  }
  function showTyping(on) {
    typingEl.hidden = !on;
    if (on && atBottom()) log.scrollTop = log.scrollHeight;
  }

  let toastTimer = 0;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 2600);
  }

  // Tab title shows a count when something happens in another tab
  const baseTitle = document.title;
  let unseen = 0;
  function notify(what) {
    if (!document.hidden) return;
    unseen++;
    document.title = `(${unseen}) ${what} · linger`;
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { unseen = 0; document.title = baseTitle; }
  });

  // ---------- input ----------
  let typingOn = false;
  let typingTimer = 0;
  function setTyping(on) {
    if (on === typingOn) return;
    typingOn = on;
    send({ type: "typing", on });
  }

  input.addEventListener("input", () => {
    if (state !== "chatting") return;
    setTyping(input.value.trim().length > 0);
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => setTyping(false), 3000);
  });

  $("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || state !== "chatting" || !online) return;
    if (hasLink(text)) {
      // Not sent. The text stays so they can edit it.
      toast("Links aren't allowed here. Remove the link to send.");
      input.classList.remove("shake");
      void input.offsetWidth;
      input.classList.add("shake");
      return;
    }
    send({ type: "msg", text });
    bubble(text, "me");
    input.value = "";
    setTyping(false);
    clearTimeout(typingTimer);
    log.scrollTop = log.scrollHeight;
  });

  skipBtn.addEventListener("click", onSkip);

  // Esc = skip / new chat
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !chat.hidden) {
      e.preventDefault();
      onSkip();
    }
  });

  agree.addEventListener("change", () => (startBtn.disabled = !agree.checked));
  startBtn.addEventListener("click", () => {
    if (!agree.checked) return;
    showChat();
    begin();
  });

  // Leaving the page ends the chat right away for the other person.
  window.addEventListener("pagehide", () => send({ type: "bye" }));

  connect();
})();
