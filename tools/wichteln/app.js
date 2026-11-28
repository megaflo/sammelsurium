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

// Participant pages hide everything but the gift, so there is nothing else to tap.
function show(...nodes) {
  document.body.classList.remove("participant");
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
const people = (n) => `${n} ${n === 1 ? "Person" : "Personen"}`;
const newId = () => crypto.randomUUID?.() ?? String(Date.now());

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

function copyButton(label, getText, cls = "", onCopied) {
  const btn = h("button", { type: "button", class: cls }, label);
  btn.addEventListener("click", async () => {
    const ok = await copyText(await getText());
    btn.textContent = ok ? "Kopiert ✓" : "Hat nicht geklappt";
    setTimeout(() => { btn.textContent = label; }, 1800);
    if (ok) onCopied?.();
  });
  return btn;
}

// The greeting names the person the message goes to, so a paste into the wrong chat stands out.
const inviteText = (name, link) =>
  `Hallo ${name}, hier ist dein Wichtel-Los 🎁\nÖffne den Link erst, wenn niemand mitliest:\n${link}`;

const homeLink = (label) =>
  h("p", { class: "center" }, h("button", { type: "button", class: "link light", onclick: goHome }, label));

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

function showParticipantCard(...children) {
  show(h("section", { class: "card center" }, ...children));
  document.body.classList.add("participant");
}

const ASK_ORGANIZER = "Bitte fragen Sie die Person, die das Wichteln organisiert, nach einem neuen Link.";

async function showParticipant(blob) {
  let data;
  try {
    data = await openParticipant(blob);
  } catch (e) {
    const why = e instanceof LinkError && e.code === "version"
      ? "Der Link stammt aus einer älteren Version."
      : "Der Link ist unvollständig.";
    showParticipantCard(h("h2", {}, "Dieser Link funktioniert nicht"), h("p", {}, why), h("p", {}, ASK_ORGANIZER));
    return;
  }

  if (isExpired(data.expires)) {
    showParticipantCard(
      h("h2", {}, "Dieser Link ist abgelaufen"),
      h("p", {}, `Er war bis zum ${formatDate(data.expires)} gültig.`),
      h("p", {}, ASK_ORGANIZER));
    return;
  }

  const gift = giftSvg();
  const out = h("div", { "aria-live": "polite" });
  const revealBtn = h("button", { type: "button", class: "primary big" }, "Namen anzeigen");

  const intro = h("div", {},
    h("h2", {}, "Ihr Wichtel-Los"),
    h("p", {}, "Im Geschenk steht, wen Sie beschenken."),
    h("p", {}, "Achten Sie darauf, dass niemand mitliest. Tippen Sie dann auf den Knopf."),
    revealBtn);

  revealBtn.addEventListener("click", () => {
    gift.classList.remove("wobble");
    gift.classList.add("open");
    intro.hidden = true;
    out.replaceChildren(h("div", { class: "reveal" },
      h("p", {}, "Sie beschenken:"),
      h("span", { class: "name" }, data.name),
      h("p", {}, "Bitte verraten Sie es niemandem."),
      h("p", { class: "muted" }, `Sie können diesen Link bis zum ${formatDate(data.expires)} wieder öffnen.`),
      h("button", { type: "button", onclick: hide }, "Namen verdecken")));
  });

  function hide() {
    gift.classList.remove("open");
    gift.classList.add("wobble");
    out.replaceChildren();
    intro.hidden = false;
    revealBtn.focus();
  }

  showParticipantCard(gift, intro, out);
}

// ---------- organizer: setup ----------

function showSetup() {
  const state = load();
  const draft = state.draft ?? {};
  const names = Array.isArray(draft.names) ? draft.names : [];
  const today = dateString();
  const expires = draft.expires && draft.expires >= today ? draft.expires : defaultExpiry();

  const nameInput = h("input", { type: "text", placeholder: "Vorname", autocomplete: "off", maxLength: 400, "aria-label": "Vorname" });
  const chips = h("ul", { class: "chips", "aria-label": "Wer macht mit" });
  const count = h("p", { class: "muted" });
  const addError = h("p", { class: "error", role: "alert" });
  const expiryInput = h("input", { type: "date", id: "expires", min: today, value: expires, required: true });
  const pw1 = h("input", { type: "password", id: "pw1", autocomplete: "new-password", minLength: MIN_PASSWORD });
  const pw2 = h("input", { type: "password", id: "pw2", autocomplete: "new-password" });
  const drawError = h("p", { class: "error", role: "alert" });
  const drawLabel = "Namen auslosen 🎁";
  const drawBtn = h("button", { type: "submit", class: "primary big" }, drawLabel);

  const persist = () => {
    const s = load();
    s.draft = { names, expires: expiryInput.value };
    save(s);
  };

  function renderNames() {
    chips.replaceChildren(...names.map((n, i) => h("li", {}, n,
      h("button", { type: "button", "aria-label": `${n} entfernen`, onclick: () => { names.splice(i, 1); renderNames(); persist(); } }, "×"))));
    const missing = MIN_PEOPLE - names.length;
    count.textContent = names.length === 0
      ? `Mindestens ${MIN_PEOPLE} Personen. Mehrere Namen können Sie mit Komma trennen.`
      : `${people(names.length)}${missing > 0 ? `, es fehlen noch ${missing}` : ""}.`;
  }

  const addForm = h("form", {
    onsubmit: (e) => {
      e.preventDefault();
      addError.textContent = "";
      const incoming = splitNames(nameInput.value);
      if (!incoming.length) { addError.textContent = "Bitte einen Namen eingeben."; return; }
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
  }, h("div", { class: "row" }, nameInput, h("button", { type: "submit" }, "Hinzufügen")));

  expiryInput.addEventListener("change", persist);

  const drawForm = h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      drawError.textContent = "";
      if (nameInput.value.trim()) { drawError.textContent = "Im Namensfeld steht noch etwas. Bitte hinzufügen oder löschen."; return; }
      if (names.length < MIN_PEOPLE) { drawError.textContent = `Es müssen mindestens ${MIN_PEOPLE} Personen mitmachen.`; return; }
      if (!expiryInput.value || expiryInput.value < today) { drawError.textContent = "Bitte ein Datum ab heute wählen."; return; }
      if (pw1.value.length < MIN_PASSWORD) { drawError.textContent = `Das Passwort braucht mindestens ${MIN_PASSWORD} Zeichen.`; return; }
      if (pw1.value !== pw2.value) { drawError.textContent = "Die beiden Passwörter sind nicht gleich."; return; }

      drawBtn.disabled = true;
      drawBtn.textContent = "Wird ausgelost …";
      try {
        const data = { names: [...names], assignment: derangement(names.length), expires: expiryInput.value, created: today };
        const blob = await sealOrganizer(data, pw1.value);
        const s = load();
        s.saved = [{ id: newId(), blob, names: data.names, created: data.created, expires: data.expires }, ...(s.saved ?? [])];
        s.draft = { names: [], expires: data.expires };
        save(s);
        session(`o=${blob}`);
        showResults(data, blob);
      } catch (err) {
        drawError.textContent = `Etwas ist schiefgegangen: ${err.message}`;
        drawBtn.disabled = false;
        drawBtn.textContent = drawLabel;
      }
    },
  },
  h("label", { for: "expires" }, "Die Links gelten bis"),
  expiryInput,
  h("label", { for: "pw1" }, "Passwort für die Übersicht"),
  pw1,
  h("label", { for: "pw2" }, "Passwort wiederholen"),
  pw2,
  h("p", { class: "muted" }, "Mit dem Passwort öffnen Sie später die Übersicht, etwa um einen verlorenen Link neu zu schicken. Es lässt sich nicht wiederherstellen. Bitte schreiben Sie es auf."),
  drawError,
  drawBtn);

  renderNames();
  show(
    h("section", { class: "card" },
      h("h2", {}, "Wer macht mit?"),
      addForm, addError, chips, count,
      drawForm),
    savedCard(state.saved ?? []),
    h("section", { class: "card" },
      h("h2", {}, "So funktioniert’s"),
      h("p", {}, "Jede Person bekommt einen eigenen Link. Wer ihn öffnet und auf „Namen anzeigen“ tippt, sieht nur einen Namen: die Person, die er oder sie beschenkt."),
      h("p", {}, "Die Namen stecken verschlüsselt im Link. Nichts wird an einen Server geschickt. Auch wer auslost, sieht nicht, wer wen beschenkt."),
      h("p", { class: "muted" }, "Jeder, der einen Link bekommt, kann ihn öffnen. Schicken Sie jeden Link deshalb nur an die richtige Person.")),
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
        h("span", { class: "muted" }, `Ausgelost am ${formatDate(item.created)} · ${people(item.names.length)}`)),
      h("button", { type: "button", onclick: () => { session(`o=${item.blob}`); showUnlock(item.blob); } }, "Öffnen"),
      h("button", {
        type: "button",
        "aria-label": "Diese Auslosung entfernen",
        onclick: () => {
          if (!confirm("Diese Auslosung von diesem Gerät entfernen?\n\nVerschickte Links funktionieren weiter. Ohne den Link zur Übersicht können Sie sie aber nicht neu schicken.")) return;
          const s = load();
          s.saved = (s.saved ?? []).filter((x) => x.id !== item.id);
          save(s);
          render();
        },
      }, "Entfernen"))));
  };
  const card = h("section", { class: "card" },
    h("h2", {}, "Auslosungen auf diesem Gerät"),
    h("p", { class: "muted" }, "Mit dem Passwort öffnen, um Links neu zu schicken."),
    list);
  render();
  return card;
}

// ---------- organizer: unlock ----------

function showUnlock(blob) {
  const pw = h("input", { type: "password", id: "pw", autocomplete: "current-password", required: true });
  const err = h("p", { class: "error", role: "alert" });
  const btn = h("button", { type: "submit", class: "primary big" }, "Öffnen");

  const form = h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = "";
      btn.disabled = true;
      btn.textContent = "Wird geöffnet …";
      try {
        const data = await openOrganizer(blob, pw.value);
        const s = load();
        if (!(s.saved ?? []).some((x) => x.blob === blob)) {
          s.saved = [{ id: newId(), blob, names: data.names, created: data.created, expires: data.expires }, ...(s.saved ?? [])];
          save(s);
        }
        showResults(data, blob);
      } catch (e2) {
        err.textContent = e2 instanceof LinkError ? e2.message : `Etwas ist schiefgegangen: ${e2.message}`;
        btn.disabled = false;
        btn.textContent = "Öffnen";
        pw.select();
      }
    },
  },
  h("label", { for: "pw" }, "Passwort"),
  pw, err, btn);

  show(h("section", { class: "card" },
    h("h2", {}, "Übersicht öffnen"),
    h("p", {}, "Geben Sie das Passwort ein, das Sie beim Auslosen gewählt haben."),
    form),
  homeLink("Stattdessen neu auslosen"));
  pw.focus();
}

// ---------- organizer: results ----------

async function showResults(data, blob) {
  const { names, assignment, expires } = data;
  const links = await Promise.all(names.map((_, i) =>
    sealParticipant({ name: names[assignment[i]], expires }).then(participantUrl)));

  // Who is marked as done is kept with the saved draw, so the marks survive a reload.
  const savedDone = (load().saved ?? []).find((x) => x.blob === blob)?.done;
  const done = new Set(Array.isArray(savedDone) ? savedDone.filter((i) => i >= 0 && i < names.length) : []);
  const persistDone = () => {
    const s = load();
    const item = (s.saved ?? []).find((x) => x.blob === blob);
    if (!item) return;
    item.done = [...done].sort((a, b) => a - b);
    save(s);
  };

  const progress = h("p", { class: "progress", "aria-live": "polite" });
  const marks = [];
  const renderDone = () => {
    names.forEach((n, i) => {
      const on = done.has(i);
      marks[i].textContent = on ? "✓" : "";
      marks[i].setAttribute("aria-pressed", String(on));
      marks[i].closest("li").classList.toggle("done", on);
    });
    const open = names.filter((_, i) => !done.has(i));
    progress.textContent = open.length === 0
      ? `Alle ${names.length} erledigt ✓`
      : `${done.size} von ${names.length} erledigt. Noch offen: ${open.join(", ")}`;
  };
  const setDone = (i, on) => {
    if (on) done.add(i); else done.delete(i);
    persistDone();
    renderDone();
  };

  const canShare = typeof navigator.share === "function";
  const list = h("ul", { class: "people" }, names.map((n, i) => {
    marks[i] = h("button", {
      type: "button",
      class: "mark",
      "aria-label": `${n} erledigt`,
      title: "Abhaken oder Haken entfernen",
      onclick: () => setDone(i, !done.has(i)),
    });
    return h("li", {},
      marks[i],
      h("span", { class: "who" }, n),
      h("span", { class: "actions" },
        copyButton("Nachricht kopieren", () => inviteText(n, links[i]), "", () => setDone(i, true)),
        canShare && h("button", {
          type: "button",
          onclick: () => navigator.share({ text: inviteText(n, links[i]) }).then(() => setDone(i, true), () => {}),
        }, "Teilen")));
  }));
  renderDone();

  const orgLink = organizerUrl(blob);

  show(
    h("section", { class: "card" },
      h("h2", {}, "Die Namen sind ausgelost 🎄"),
      h("p", {}, "Schicken Sie jeder Person ihre eigene Nachricht mit Link, zum Beispiel per WhatsApp oder E-Mail. Die Nachricht beginnt mit dem Namen der Person, an die sie geht. Wer wen beschenkt, bleibt geheim."),
      h("p", { class: "muted" }, "Kopierte Nachrichten werden abgehakt. Mit einem Tipp auf das Kästchen setzen oder entfernen Sie den Haken selbst."),
      isExpired(expires) && h("p", { class: "note" }, `Diese Links galten bis zum ${formatDate(expires)} und zeigen keine Namen mehr.`),
      progress,
      list,
      h("p", { class: "muted" }, `Die Links gelten bis zum ${formatDate(expires)}.`)),
    h("section", { class: "card" },
      h("h2", {}, "Link zur Übersicht aufheben"),
      h("p", {}, "Mit diesem Link und Ihrem Passwort öffnen Sie diese Seite auf jedem Gerät wieder. So können Sie einen verlorenen Link neu schicken."),
      h("div", { class: "row" },
        h("input", { type: "text", readOnly: true, value: orgLink, "aria-label": "Link zur Übersicht", onfocus: (e) => e.target.select() }),
        copyButton("Kopieren", () => orgLink, "primary")),
      h("p", { class: "muted" }, "Er ist auch in diesem Browser gespeichert. Öffnen Sie die Links der anderen nicht selbst, sonst ist die Überraschung weg.")),
    homeLink("Neu auslosen"),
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
