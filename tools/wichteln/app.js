import { sealParticipant, openParticipant, sealOrganizer, openOrganizer, LinkError } from "./crypto.js";
import {
  derangement, splitNames, nameProblem, dateString, isExpired, defaultExpiry, formatDate, MIN_PEOPLE,
} from "./draw.js";

const app = document.getElementById("app");
const STORE_KEY = "wichteln:v1";      // localStorage: draft names, expiry, saved organizer links
const SESSION_KEY = "wichteln:link";  // sessionStorage: the fragment of the link opened in this tab
const MIN_PASSWORD = 8;

// ---------- small helpers ----------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

function show(...nodes) {
  app.replaceChildren(...nodes.filter(Boolean));
  window.scrollTo(0, 0);
}

function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) ?? {}; } catch { return {}; }
}
function save(state) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch { /* private mode: nothing persists */ }
}
function session(value) {
  try {
    if (value === undefined) return sessionStorage.getItem(SESSION_KEY) ?? "";
    if (value === null) sessionStorage.removeItem(SESSION_KEY);
    else sessionStorage.setItem(SESSION_KEY, value);
  } catch { return ""; }
}

const pageUrl = () => location.href.split("#")[0];
const participantUrl = (blob) => `${pageUrl()}#g=${blob}`;
const organizerUrl = (blob) => `${pageUrl()}#o=${blob}`;

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h("textarea", { value: text, style: "position:fixed;opacity:0" });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function copyButton(label, getText, cls = "") {
  const btn = h("button", { type: "button", class: cls }, label);
  btn.addEventListener("click", async () => {
    const ok = await copyText(await getText());
    btn.textContent = ok ? "Copied ✓" : "Copy failed";
    setTimeout(() => { btn.textContent = label; }, 1800);
  });
  return btn;
}

// ---------- routing ----------

// The fragment is removed from the address bar (and the current history entry) right away.
// sessionStorage keeps it so a reload in the same tab still works.
function route() {
  let hash = location.hash.slice(1);
  if (hash) {
    session(hash);
    history.replaceState(null, "", pageUrl());
  } else {
    hash = session();
  }
  if (hash.startsWith("g=")) showParticipant(hash.slice(2));
  else if (hash.startsWith("o=")) showUnlock(hash.slice(2));
  else showSetup();
}

function goHome() {
  session(null);
  showSetup();
}

// ---------- participant ----------

function giftSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 120 120");
  svg.setAttribute("class", "gift wobble");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = `
    <rect x="18" y="54" width="84" height="56" rx="4" fill="#b3202a"/>
    <rect x="18" y="54" width="84" height="8" fill="#000" opacity=".12"/>
    <rect x="54" y="54" width="12" height="56" fill="#d9a441"/>
    <g class="lid">
      <path d="M60 40 C44 18 26 26 40 40 Z" fill="#e8b85a" stroke="#b9862c" stroke-width="1.5"/>
      <path d="M60 40 C76 18 94 26 80 40 Z" fill="#e8b85a" stroke="#b9862c" stroke-width="1.5"/>
      <rect x="12" y="38" width="96" height="18" rx="4" fill="#c92a35"/>
      <rect x="54" y="38" width="12" height="18" fill="#d9a441"/>
    </g>`;
  return svg;
}

async function showParticipant(blob) {
  let data;
  try {
    data = await openParticipant(blob);
  } catch (e) {
    const msg = e instanceof LinkError && e.code === "version"
      ? "This link was made with a different version of this tool."
      : "This link is incomplete or damaged. Check that you copied all of it, or ask the organizer to send it again.";
    show(h("section", { class: "card center" },
      h("h2", {}, "This link doesn't work"),
      h("p", {}, msg)), otherDrawLink());
    return;
  }

  if (isExpired(data.expires)) {
    show(h("section", { class: "card center" },
      h("h2", {}, "This link has expired"),
      h("p", {}, `It was valid until ${formatDate(data.expires)}. The organizer can send you a new one if needed.`)),
    otherDrawLink());
    return;
  }

  const gift = giftSvg();
  const out = h("div", { "aria-live": "polite" });
  const revealBtn = h("button", { type: "button", class: "primary big" }, "Reveal");

  const intro = h("div", {},
    h("h2", {}, "You've drawn a name!"),
    h("p", {}, "Make sure nobody is looking over your shoulder, then open your gift."),
    revealBtn);

  revealBtn.addEventListener("click", () => {
    gift.classList.remove("wobble");
    gift.classList.add("open");
    intro.hidden = true;
    out.replaceChildren(h("div", { class: "reveal" },
      h("p", {}, "You are the Wichtel for"),
      h("span", { class: "name" }, data.name),
      h("p", { class: "muted" }, `This link works until ${formatDate(data.expires)}. Keep it if you want to look again.`),
      h("button", { type: "button", onclick: hide }, "Hide name")));
  });

  function hide() {
    gift.classList.remove("open");
    gift.classList.add("wobble");
    out.replaceChildren();
    intro.hidden = false;
    revealBtn.focus();
  }

  show(h("section", { class: "card center" }, gift, intro, out), otherDrawLink());
}

function otherDrawLink() {
  return h("p", { class: "center" },
    h("button", { type: "button", class: "link", style: "color:#cfe3d8", onclick: goHome }, "Organize your own draw"));
}

// ---------- organizer: setup ----------

function showSetup() {
  const state = load();
  const draft = state.draft ?? {};
  let names = Array.isArray(draft.names) ? draft.names : [];
  const today = dateString();
  const expires = draft.expires && draft.expires >= today ? draft.expires : defaultExpiry();

  const nameInput = h("input", { type: "text", placeholder: "First name", autocomplete: "off", maxLength: 400, "aria-label": "First name" });
  const chips = h("ul", { class: "chips", "aria-label": "Participants" });
  const count = h("p", { class: "muted" });
  const addError = h("p", { class: "error", role: "alert" });
  const expiryInput = h("input", { type: "date", id: "expires", min: today, value: expires, required: true });
  const pw1 = h("input", { type: "password", id: "pw1", autocomplete: "new-password", minLength: MIN_PASSWORD });
  const pw2 = h("input", { type: "password", id: "pw2", autocomplete: "new-password" });
  const drawError = h("p", { class: "error", role: "alert" });
  const drawBtn = h("button", { type: "submit", class: "primary big" }, "Draw names 🎁");

  const persist = () => {
    const s = load();
    s.draft = { names, expires: expiryInput.value };
    save(s);
  };

  function renderNames() {
    chips.replaceChildren(...names.map((n, i) => h("li", {}, n,
      h("button", { type: "button", "aria-label": `Remove ${n}`, onclick: () => { names.splice(i, 1); renderNames(); persist(); } }, "×"))));
    const missing = MIN_PEOPLE - names.length;
    count.textContent = names.length === 0
      ? `Add at least ${MIN_PEOPLE} people. You can paste a list separated by commas.`
      : `${names.length} ${names.length === 1 ? "person" : "people"}${missing > 0 ? `, ${missing} more needed` : ""}.`;
  }

  const addForm = h("form", {
    onsubmit: (e) => {
      e.preventDefault();
      addError.textContent = "";
      const incoming = splitNames(nameInput.value);
      if (!incoming.length) { addError.textContent = "Enter a name."; return; }
      for (const n of incoming) {
        const problem = nameProblem(n, names);
        if (problem) { addError.textContent = problem; break; }
        names.push(n);
      }
      nameInput.value = "";
      renderNames();
      persist();
      nameInput.focus();
    },
  }, h("div", { class: "row" }, nameInput, h("button", { type: "submit" }, "Add")));

  expiryInput.addEventListener("change", persist);

  const drawForm = h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      drawError.textContent = "";
      if (nameInput.value.trim()) { drawError.textContent = "Add or clear the name in the name field first."; return; }
      if (names.length < MIN_PEOPLE) { drawError.textContent = `At least ${MIN_PEOPLE} people are needed.`; return; }
      if (!expiryInput.value || expiryInput.value < today) { drawError.textContent = "Pick an expiry date from today on."; return; }
      if (pw1.value.length < MIN_PASSWORD) { drawError.textContent = `The password needs at least ${MIN_PASSWORD} characters.`; return; }
      if (pw1.value !== pw2.value) { drawError.textContent = "The passwords don't match."; return; }

      drawBtn.disabled = true;
      drawBtn.textContent = "Drawing…";
      try {
        const data = { names: [...names], assignment: derangement(names.length), expires: expiryInput.value, created: today };
        const blob = await sealOrganizer(data, pw1.value);
        const s = load();
        s.saved = [{ id: crypto.randomUUID?.() ?? String(Date.now()), blob, names: data.names, created: data.created, expires: data.expires }, ...(s.saved ?? [])];
        s.draft = { names: [], expires: data.expires };
        save(s);
        session(`o=${blob}`);
        showResults(data, blob);
      } catch (err) {
        drawError.textContent = `Something went wrong: ${err.message}`;
        drawBtn.disabled = false;
        drawBtn.textContent = "Draw names 🎁";
      }
    },
  },
  h("label", { for: "expires" }, "Links stop working after"),
  expiryInput,
  h("label", { for: "pw1" }, "Organizer password"),
  pw1,
  h("label", { for: "pw2" }, "Repeat password"),
  pw2,
  h("p", { class: "muted" }, "The password protects the organizer list, which you need to resend a lost link. It can't be recovered, so write it down."),
  drawError,
  drawBtn);

  renderNames();
  show(
    h("section", { class: "card" },
      h("h2", {}, "Who's taking part?"),
      addForm, addError, chips, count,
      drawForm),
    savedCard(state.saved ?? []),
    h("section", { class: "card" },
      h("h2", {}, "How it works"),
      h("p", {}, "Everyone gets their own link. Opening it and tapping “Reveal” shows the one name they drew, nothing else."),
      h("p", {}, "The names are encrypted inside the links themselves. Nothing is sent to a server, and nobody, including you as the organizer, sees the full list of who drew whom."),
      h("p", { class: "muted" }, "Anyone who gets hold of someone's link can open it, so send each link privately.")),
  );
}

function savedCard(saved) {
  if (!saved.length) return null;
  const list = h("ul", { class: "saved" });
  const render = () => {
    const items = load().saved ?? [];
    if (!items.length) { list.closest(".card")?.remove(); return; }
    list.replaceChildren(...items.map((item) => h("li", {},
      h("div", { class: "what" },
        h("span", {}, item.names.join(", ")),
        h("span", { class: "muted" }, `Drawn ${formatDate(item.created)} · ${item.names.length} people`)),
      h("button", { type: "button", onclick: () => { session(`o=${item.blob}`); showUnlock(item.blob); } }, "Open"),
      h("button", {
        type: "button",
        "aria-label": "Forget this draw",
        onclick: () => {
          if (!confirm("Remove this draw from this device? Links you already sent keep working. Without the organizer link you can't resend them.")) return;
          const s = load();
          s.saved = (s.saved ?? []).filter((x) => x.id !== item.id);
          save(s);
          render();
        },
      }, "Forget"))));
  };
  const card = h("section", { class: "card" },
    h("h2", {}, "Draws on this device"),
    h("p", { class: "muted" }, "Open one with its password to resend links."),
    list);
  render();
  return card;
}

// ---------- organizer: unlock ----------

function showUnlock(blob) {
  const pw = h("input", { type: "password", id: "pw", autocomplete: "current-password", required: true });
  const err = h("p", { class: "error", role: "alert" });
  const btn = h("button", { type: "submit", class: "primary big" }, "Open");

  const form = h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = "";
      btn.disabled = true;
      btn.textContent = "Unlocking…";
      try {
        const data = await openOrganizer(blob, pw.value);
        const s = load();
        if (!(s.saved ?? []).some((x) => x.blob === blob)) {
          s.saved = [{ id: crypto.randomUUID?.() ?? String(Date.now()), blob, names: data.names, created: data.created, expires: data.expires }, ...(s.saved ?? [])];
          save(s);
        }
        showResults(data, blob);
      } catch (e2) {
        err.textContent = e2 instanceof LinkError ? e2.message : `Something went wrong: ${e2.message}`;
        btn.disabled = false;
        btn.textContent = "Open";
        pw.select();
      }
    },
  },
  h("label", { for: "pw" }, "Password"),
  pw, err, btn);

  show(h("section", { class: "card" },
    h("h2", {}, "Open organizer list"),
    h("p", {}, "Enter the password you chose when drawing names."),
    form),
  h("p", { class: "center" }, h("button", { type: "button", class: "link", style: "color:#cfe3d8", onclick: goHome }, "Start a new draw instead")));
  pw.focus();
}

// ---------- organizer: results ----------

async function showResults(data, blob) {
  const { names, assignment, expires } = data;
  const expired = isExpired(expires);
  const links = await Promise.all(names.map((_, i) =>
    sealParticipant({ name: names[assignment[i]], expires }).then(participantUrl)));

  const canShare = typeof navigator.share === "function";
  const people = h("ul", { class: "people" }, names.map((n, i) => h("li", {},
    h("span", { class: "who" }, n),
    copyButton("Copy link", () => links[i]),
    canShare && h("button", {
      type: "button",
      onclick: () => navigator.share({ text: `🎁 Your Wichtel link. Open it when nobody is watching:\n${links[i]}` }).catch(() => {}),
    }, "Share"))));

  const orgLink = organizerUrl(blob);

  show(
    h("section", { class: "card" },
      h("h2", {}, "Names are drawn 🎄"),
      h("p", {}, "Send each person their own link, privately. The list below only shows who gets which link, not whom they drew."),
      expired && h("p", { class: "note" }, `These links expired on ${formatDate(expires)} and will no longer reveal names.`),
      people,
      h("p", { class: "muted" }, `Links work until ${formatDate(expires)}.`)),
    h("section", { class: "card" },
      h("h2", {}, "Keep your organizer link"),
      h("p", {}, "With this link and your password you can reopen this page on any device and resend a lost link."),
      h("div", { class: "row" },
        h("input", { type: "text", readOnly: true, value: orgLink, "aria-label": "Organizer link", onfocus: (e) => e.target.select() }),
        copyButton("Copy", () => orgLink, "primary")),
      h("p", { class: "muted" }, "It's also saved in this browser. Don't open participants' links yourself, or you'll spoil the surprise.")),
    h("p", { class: "center" }, h("button", { type: "button", class: "link", style: "color:#cfe3d8", onclick: goHome }, "Start a new draw")),
  );
}

// ---------- decoration ----------

function lights() {
  const row = document.querySelector(".lights");
  const n = Math.max(8, Math.min(18, Math.floor(row.clientWidth / 30)));
  row.replaceChildren(...Array.from({ length: n }, () => document.createElement("i")));
}

function snow() {
  const canvas = document.getElementById("snow");
  const ctx = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let w, h2, flakes;
  const resize = () => {
    const dpr = devicePixelRatio || 1;
    w = innerWidth; h2 = innerHeight;
    canvas.width = w * dpr; canvas.height = h2 * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    flakes = Array.from({ length: Math.round(Math.min(120, (w * h2) / 9000)) }, () => ({
      x: Math.random() * w, y: Math.random() * h2, r: 0.8 + Math.random() * 2.2,
      s: 0.3 + Math.random() * 0.9, d: Math.random() * Math.PI * 2,
    }));
    if (still) draw();
  };
  const draw = () => {
    ctx.clearRect(0, 0, w, h2);
    ctx.fillStyle = "rgba(255,255,255,.8)";
    for (const f of flakes) {
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
  };
  const tick = () => {
    for (const f of flakes) {
      f.d += 0.01;
      f.y += f.s;
      f.x += Math.sin(f.d) * 0.4;
      if (f.y > h2 + 5) { f.y = -5; f.x = Math.random() * w; }
    }
    draw();
    requestAnimationFrame(tick);
  };
  addEventListener("resize", resize);
  resize();
  if (!still) requestAnimationFrame(tick);
}

lights();
snow();
addEventListener("hashchange", route);
route();
