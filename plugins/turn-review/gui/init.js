// كارت «الخطوات والتعديلات» تحت كل رد: خطوات الرد بالدواير، والملفات (جديد أخضر، اتعدّل أصفر، اتمسح أحمر)، ومراجعة كل ملف في نفس الشات.
// ولوحة الخطوات كلها فوق مربع الكتابة طول ما الرد شغال.
// بيستخدم أماكن OpenCode الرسمية للإضافات بس. لو تحديث شال مكان منها، الجزء ده بيختفي لوحده والباقي بيكمّل.
// الأساس من opencode-code-changes-accordion (MIT, rLukoyanov). السطور بتترسم كنص عادي لأن ui.diffView بيقفل البرنامج مع المقارنات المخصصة.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const { isInternal, hideSecret, filesText, howMany, fileLabels, linesText, parsePatch, mergeFiles, toolFiles, touched, sortOut, planOf, turnSteps, runningCalls, weights, fold } = require("./logic");

const MAX_CACHED = 40, MAX_TURNS = 40, MAX_LINES = 400, RETRIES = 16, LIVE_ROWS = 14, MAX_OUTSIDE = 12;
// الشارة: الكلمة ولونها وخلفيتها
const MARK = { added: ["جديد", "status-success", "status-success-bg"], modified: ["اتعدّل", "status-warning", "status-warning-bg"], deleted: ["اتمسح", "status-danger", "status-danger-bg"], renamed: ["اتنقل", "status-info", "status-info-bg"] };
const SHORT = { secret: "ملف أسرار", binary: "مش نصي", large: "ملف كبير", unreadable: "ماتقراش" };
// الخطوة: أيقونتها (من مجلد icons) ولونها ولون كلامها
const STEP = { completed: ["step-done", "status-success", "text-strong", "خلصت"], in_progress: ["step-doing", "status-warning", "text-strong", "شغالة دلوقتي"], pending: ["step-wait", "icon-weak", "text-base", "لسه"] };
const NOTE = { secret: "ملف أسرار: اتعدّل، ومحتواه مش معروض عن قصد.", binary: "ملف مش نصي (صورة أو برنامج مثلاً)، فمافيش سطور تتعرض.", large: "الملف كبير، فاتسجّل إنه اتعدّل بس.", unreadable: "الملف ماقدرتش أقراه." };

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server"), Timeline = ctx.GetService("Timeline"), Sessions = ctx.GetService("Sessions"), Workspace = ctx.GetService("Workspace");
  const changed = ctx.CreateSignal(), cache = new Map(), openFiles = new Map();
  const keyOf = (sid, mid) => `${sid}:${mid}`;
  const list = (body) => (Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : []);
  const rpcValue = (res) => (res && res.ok && res.json ? res.json.output || res.json.data || res.json : null);

  async function load(sid, mid, userId, last) {
    const enc = (s) => Server.EncodeUri(s);
    const [git, own, msgs] = await Promise.all([
      Server.RequestAsync("GET", `/api/session/${enc(sid)}/diff?from=${enc(userId)}`, null).catch(() => null),
      Server.RpcAsync("turn-review", "get", { sessionId: sid, messageId: mid }).then(rpcValue).catch(() => null),
      Server.RequestAsync("GET", `/api/session/${enc(sid)}/message?limit=200`, null).then((r) => (r && r.ok ? list(r.json) : [])).catch(() => []),
    ]);
    const all = git && git.ok ? mergeFiles(list(git.json)) : [], recorded = own && Array.isArray(own.files), tools = touched(msgs, mid);
    if (all.length === 0 && !(recorded && (own.files.length || (own.outside || []).length)) && (own ? own.pending : !last)) return null;       // السيرفر لسه بيحمّل الإضافة أو بيقفل تسجيل الرد
    const { files, outside } = sortOut(all, recorded ? own : null, tools);
    if (files.length === 0 && outside.length === 0 && !(own && own.partial)) files.push(...toolFiles(msgs, mid));
    const shown = (f) => !isInternal(f.file);
    return { plan: turnSteps(msgs, mid), files: files.filter(shown).map(hideSecret).map((f) => ({ ...f, ...parsePatch(f.patch, MAX_LINES) })), outside: outside.filter(shown), more: (own && own.more) || 0, moreOutside: (own && own.moreOutside) || 0, partial: !!(own && own.partial), names: own && own.names };
  }

  function fetchTurn(sid, mid, userId, entry, attempt) {
    task.spawn(async () => {
      try {
        const got = await load(sid, mid, userId, attempt >= RETRIES);
        if (!got && attempt < RETRIES) return task.delay(0.5, () => fetchTurn(sid, mid, userId, entry, attempt + 1));
        Object.assign(entry, got || { files: [], outside: [] }, { status: "ready" });
      } catch { entry.status = "error"; }
      changed.Fire();
    });
  }

  function ensure(sid, mid, userId) {
    const key = keyOf(sid, mid);
    if (cache.has(key) || !Server.IsLive()) return;
    const entry = { status: "loading", files: [], outside: [] };
    cache.set(key, entry);
    for (const old of cache.keys()) { if (cache.size <= MAX_CACHED) break; cache.delete(old); openFiles.delete(old); }
    fetchTurn(sid, mid, userId, entry, 0);
  }

  function sync() {
    let turns = [], sid = null;
    try { const s = Sessions.Routed(); sid = s && s.id; if (sid) turns = Timeline.Turns(sid) || []; } catch { return; }
    let userId = null;
    const jobs = [];
    for (const t of turns) {
      if (t.role === "user") userId = t.messageId;
      else if (t.role === "assistant" && t.completed && userId) jobs.push([t.messageId, userId]);
    }
    for (const [mid, uid] of jobs.slice(-MAX_TURNS)) ensure(sid, mid, uid);
  }
  Timeline.Changed.Connect(sync);
  Sessions.RoutedChanged.Connect(sync);
  Server.Connected.Connect(() => {
    for (const [key, e] of [...cache]) if (e.status === "error") cache.delete(key);
    sync();
    changed.Fire();
  });

  const number = (n, key) => ui.row({ key, w: 38, justify: "end", pr: 8 }, [ui.text(n == null ? "" : String(n), { size: 10, lineHeight: 18, color: "text-faint", mono: true, tabular: true })]);
  function lineNode(line, key) {
    if (line.kind === "gap") return ui.row({ key, w: "full", px: 12, py: 1, fill: "surface-1" }, [ui.text(line.text, { size: 11, color: "text-faint" })]);
    const add = line.kind === "add", del = line.kind === "del";
    return ui.row({ key, w: "full", align: "start", dir: "ltr", ...(add ? { fill: "status-success-bg" } : del ? { fill: "status-danger-bg" } : {}) }, [
      number(line.oldNo, key + "o"), number(line.newNo, key + "n"),
      ui.text(add ? "+" : del ? "−" : " ", { size: 12, lineHeight: 18, w: 14, mono: true, color: add ? "status-success" : del ? "status-danger" : "text-faint" }),
      ui.col({ key: key + "t", grow: 1, shrink: true, minW: 0, pr: 12 }, [ui.text(line.text || " ", { w: "full", size: 12, lineHeight: 18, mono: true, wrap: true, selectable: true, color: add ? "status-success" : del ? "status-danger" : "text-base" })]),
    ]);
  }
  const note = (key, text) => ui.row({ key, w: "full", px: 12, py: 6 }, [ui.text(text, { size: 12, color: "text-weak", dir: "rtl", wrap: true })]);
  // الصفر مابيتكتبش، ومكانه بيفضل فاضي عشان الأرقام تبقى تحت بعضها
  const counts = (f, key, minW) => [["a", "+", f.additions, "status-success"], ["d", "−", f.deletions, "status-danger"]].filter((x) => minW || x[2]).map(([k, sign, n, color]) => ui.row({ key: key + k, minW, justify: "end", align: "center" }, n ? [ui.text(sign + n, { size: 12, weight: "medium", color, mono: true, tabular: true, noWrap: true })] : []));

  const pill = (view, key, [word, color, fill]) => ui.row({ key, h: 18, px: 6, align: "center", radius: 5, fill, border: color }, [ui.text(word, { size: 11, lineHeight: 16, weight: "medium", color: color === "status-warning" && !view.dark ? ui.hex("#8A5A00") : color, noWrap: true })]);      // الأصفر على أبيض مابيتقريش، فكلامه أغمق في الفاتح
  const PLAN = " plan", OUT = " outside", FILES = " files";                   // مفاتيح وسط أسماء الملفات المفتوحة. مافيش ملفات بالأسماء دي

  /** شريط زي فصول YouTube: قطعة لكل خطوة، حجمها على قد وقتها ولونها لون حالتها. الماوس عليها بيقول اسمها ووقتها. */
  function chapters(key, steps) {
    const size = weights(steps), many = steps.length > LIVE_ROWS;
    return ui.row({ key: key + ":bar", grow: 1, minW: 40, h: 16, align: "center", gap: many ? 2 : 3 }, steps.map((s, i) => {
      const [, color, , word] = STEP[s.state] || STEP.pending;
      return ui.col({ key: `${key}:bar${i}`, grow: size[i], minW: many ? 3 : 8, h: 16, justify: "center", help: `${s.text} · ${s.took || word}` }, [ui.box({ w: "full", h: 6, radius: 3, fill: s.state === "pending" ? "border-strong" : color }, [])]);
    }));
  }
  /** سطر الخطوات: كام من كام، والشريط. الخطوات التلقائية مالهاش نسبة وهي شغالة، لأن محدش عارف فاضل كام. */
  function planHead(key, plan, isOpen, toggle) {
    const { steps, done, percent, took, auto } = plan, all = done === steps.length, [icon, color] = STEP[all ? "completed" : "in_progress"], count = auto ? `${steps.length}` : `${done}/${steps.length}`;
    return ui.row({ key: key + ":plan", w: "full", align: "center", gap: 8, px: 8, h: 32, radius: 6, dir: "ltr", hover: "surface-hover", cursor: "pointer", focusable: true, role: "button", label: `الخطوات: ${count}`, onPress: toggle }, [
      ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
      ui.icon(icon, { size: 16, color }),
      ui.text(auto ? "اللي اتعمل" : "الخطوات", { size: 13, weight: "medium", color: "text-strong", dir: "rtl", noWrap: true, ...(auto ? { help: "الموديل ماكتبش خطوات، فدي مكتوبة من شغله الفعلي" } : {}) }),
      ui.text(count, { size: 12, color: "text-base", tabular: true, noWrap: true }),
      chapters(key, steps),
      ...(auto ? [] : [ui.text(`${percent}%`, { size: 12, color: "text-base", tabular: true, noWrap: true })]),
      ...(took ? [ui.text(took, { size: 12, color: "text-base", tabular: true, noWrap: true })] : []),
    ]);
  }
  /** الخطوات كلها فوق بعض: أخضر خلص، أصفر شغال، ورمادي فاضي لسه دوره. */
  function planRows(key, steps, max, ended, showAll) {
    const { above, shown, below } = fold(steps, max), rest = (k, text) => ui.row({ key: `${key}:${k}`, w: "full", pl: 32, pr: 8, py: 3, radius: 6, dir: "ltr", hover: "surface-hover", cursor: "pointer", focusable: true, role: "button", label: text, onPress: showAll }, [ui.text(text, { size: 12, lineHeight: 18, color: "text-base", dir: "rtl" })]);
    return [
      ...(above ? [rest("above", `قبلهم ${above} · اضغط تشوفهم كلهم`)] : []),
      ...shown.map((s, i) => {
        const [icon, color, ink] = STEP[s.state] || STEP.pending, now = s.state === "in_progress";
        return ui.row({ key: `${key}:step${above + i}`, w: "full", align: "start", gap: 8, pl: 8, pr: 8, py: ended ? 4 : 3, radius: 6, dir: "ltr", ...(now ? { fill: "status-warning-bg" } : {}) }, [
          ui.row({ h: 20, w: 16, align: "center" }, [ui.icon(icon, { size: 16, color })]),
          ui.text(s.text, { size: 13, lineHeight: 20, wrap: true, shrink: true, minW: 0, color: ink, ...(now ? { weight: "medium" } : {}) }),                                            // الكلام جنب دايرته على طول
          ui.box({ grow: 1 }, []),
          ...(now && ended ? [ui.text("الرد وقف هنا", { size: 12, lineHeight: 20, weight: "medium", color: "status-warning", dir: "rtl", noWrap: true })] : s.took ? [ui.text(s.took, { size: 12, lineHeight: 20, color: "text-base", tabular: true, noWrap: true })] : []),
        ]);
      }),
      ...(below ? [rest("below", `بعدهم ${below} · اضغط تشوفهم كلهم`)] : []),
    ];
  }

  /** اللي اتغيّر في الفولدر وقت الرد، بس مش هو اللي غيّره. سطر واحد هادي، ومش محسوب مع ملفات الرد. */
  function outsideNodes(key, entry, isOpen, toggle) {
    const list = entry.outside, names = fileLabels(list.map((f) => f.file), entry.names), n = list.length + entry.moreOutside, what = `من برّه الرد ده: ${filesText(n)} (محادثة أو برنامج تاني)`;
    const who = (f) => {
      if (f.who === "unsure") return "مش متأكد مين";
      if (f.who !== "other") return "من برّه المحادثة";
      const s = f.sid && Sessions.Get(f.sid);
      return s && s.title ? `محادثة: ${s.title}` : "محادثة تانية";
    };
    return [
      ...(entry.files.length ? [ui.divider({ key: key + ":outline", my: 4 })] : [ui.row({ key: key + ":none", w: "full", align: "center", px: 8, h: 32, dir: "ltr" }, [ui.text("الرد ده ماعدّلش ملفات", { size: 13, weight: "medium", color: "text-strong", dir: "rtl" })])]),
      ui.row({ key: key + ":out", w: "full", align: "center", gap: 8, px: 8, h: 32, radius: 6, dir: "ltr", hover: "surface-hover", cursor: "pointer", focusable: true, role: "button", label: what, onPress: toggle }, [
        ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
        ui.text(what, { size: 12, color: "text-base", dir: "rtl", truncate: true, shrink: true, minW: 0 }),
      ]),
      ...(isOpen ? [
        ...list.slice(0, MAX_OUTSIDE).map((f, i) => ui.row({ key: `${key}:out:${f.file}`, w: "full", align: "center", gap: 8, pl: 30, pr: 8, h: 24, dir: "ltr" }, [
          ui.text(names[i], { size: 12, mono: true, color: "text-base", dir: entry.names === "off" ? "rtl" : "ltr", truncate: true, shrink: true, minW: 0 }),
          ui.text((MARK[f.status] || MARK.modified)[0], { size: 12, color: "text-base", noWrap: true }),
          ui.box({ grow: 1 }, []),
          ui.text(who(f), { size: 12, color: "text-base", dir: "rtl", truncate: true, shrink: true, minW: 0 }),
        ])),
        ...(n > MAX_OUTSIDE ? [note(key + ":outmore", `… و${filesText(n - MAX_OUTSIDE)} كمان`)] : []),
      ] : []),
    ];
  }

  /** سطر الملفات وهو مقفول بيقول كل حاجة: كام ملف، كام جديد واتعدّل واتمسح، وكام سطر. */
  function filesHead(view, key, entry, isOpen, toggle, button) {
    const files = entry.files, n = files.length + (entry.more || 0), sum = (k) => files.reduce((t, f) => t + (f[k] || 0), 0), of = (s) => files.filter((f) => (MARK[f.status] ? f.status : "modified") === s).length;
    const kinds = ["added", "modified", "deleted", "renamed"].map((s) => [of(s), s]).filter(([c, s]) => c || s !== "renamed"), ink = (c) => (c === "status-warning" && !view.dark ? ui.hex("#8A5A00") : c);
    return ui.row({ key: key + ":files", w: "full", align: "center", gap: 8, px: 8, h: 32, radius: 6, dir: "ltr", hover: "surface-hover", cursor: "pointer", focusable: true, role: "button", label: `${howMany(n)}: ${kinds.map(([c, s]) => `${c} ${MARK[s][0]}`).join("، ")}`, onPress: toggle }, [
      ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
      ui.text(howMany(n), { size: 13, weight: "medium", color: "text-strong", dir: "rtl", noWrap: true }),
      ...kinds.map(([c, s]) => ui.text(`${c} ${MARK[s][0]}`, { size: 12, weight: c ? "medium" : "regular", color: c ? ink(MARK[s][1]) : "text-faint", dir: "rtl", noWrap: true })),
      ...counts({ additions: sum("additions"), deletions: sum("deletions") }, key),
      ui.box({ grow: 1 }, []),
      button,
    ]);
  }

  function card(view, sid, key, entry) {
    const open = openFiles.get(key) || new Set(), files = entry.files, all = files.length > 0 && files.every((f) => open.has(f.file));
    const set = (fn) => view.Handler(() => { fn(); openFiles.set(key, open); changed.Fire(); }), flip = (name) => set(() => (open.has(name) ? open.delete(name) : open.add(name)));
    const names = fileLabels(files.map((f) => f.file), entry.names), full = fileLabels(files.map((f) => f.file), entry.names === "off" ? "off" : "folder"), listed = open.has(FILES);
    const rows = !listed ? [] : files.map((f, i) => {
      const k = `${key}:${f.file}`, isOpen = open.has(f.file), mark = MARK[f.status] || MARK.modified;
      return ui.col({ key: k, w: "full" }, [
        ui.row({ key: k + ":row", w: "full", align: "center", gap: 8, px: 8, h: 32, radius: 6, dir: "ltr", hover: "surface-hover", cursor: "pointer", focusable: true, role: "button", label: `${names[i]} +${f.additions || 0} −${f.deletions || 0}`,
          onPress: flip(f.file) }, [
          ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 14, color: "icon-weak" }),
          ui.text(names[i], { size: 12, mono: true, color: "text-strong", dir: entry.names === "off" ? "rtl" : "ltr", truncate: true, shrink: true, minW: 0, help: full[i] }),      // ltr عشان الاسم العربي مايقلبش .md لأوله
          pill(view, k + ":mark", mark),
          ui.box({ grow: 1 }, []),
          ...(f.note ? [ui.text(SHORT[f.note] || "", { size: 11, color: "text-weak", dir: "rtl" })] : counts(f, k, 32)),
          ui.row({ key: k + ":slot", w: 48, justify: "end" }, f.status === "deleted" ? [] : [ui.button({ key: k + ":open", text: "افتح", size: "small", variant: "ghost-muted", help: "افتح الملف في OpenCode", onPress: view.Handler(() => { try { Workspace.OpenFile(sid, f.file, { preview: false }); } catch {} }) })]),
        ]),
        ...(isOpen ? [ui.col({ key: k + ":body", w: "full", mt: 2, mb: 6, py: 4, fill: "bg-base", border: "border-weak", radius: 6, clip: true }, [
          ...(NOTE[f.note] ? [note(k + ":note", NOTE[f.note])] : f.lines.map((l, i) => lineNode(l, `${k}:${i}`))),
          ...(f.hidden || f.cut ? [note(k + ":more", f.hidden ? `… فاضل ${linesText(f.hidden)}. دوس «افتح» عشان تشوف الملف كله.` : "… باقي التعديل كبير. دوس «افتح» عشان تشوف الملف كله.")] : []),
        ])] : []),
      ]);
    });
    return ui.col({ w: "full", mt: 8, px: 6, py: 6, gap: 2, fill: "surface-1", border: "border-weak", radius: 10 }, [
      ...(entry.plan ? [planHead(key, entry.plan, open.has(PLAN), flip(PLAN)), ...(open.has(PLAN) ? planRows(key, entry.plan.steps, Infinity, true) : []), ...(files.length || entry.outside.length ? [ui.divider({ key: key + ":line", my: 4 })] : [])] : []),      // الخطوات والملفات مقفولين من نفسهم، وسطر كل واحد فيهم بيقول الخلاصة
      ...(files.length ? [filesHead(view, key, entry, listed, flip(FILES),
        ui.button({ key: key + ":all", text: listed && all ? "اقفل الكل" : "راجع التعديلات", size: "small", variant: listed && all ? "ghost" : "neutral", onPress: set(() => { const shut = listed && all; if (shut) open.delete(FILES); else open.add(FILES); files.forEach((f) => (shut ? open.delete(f.file) : open.add(f.file))); }) }))] : []),
      ...rows,
      ...(entry.outside.length ? outsideNodes(key, entry, open.has(OUT), flip(OUT)) : []),
      ...(entry.partial ? [note(key + ":partial", "المجلد ده كبير، فأي ملف اتعدّل بأمر Terminal مش هيظهر هنا.")] : []),
    ]);
  }

  /** جزء وقع بسبب تحديث أو بيانات غريبة: يختفي لوحده، والشات والباقي يكمّلوا. */
  const guard = (name, work) => (...args) => { try { return work(...args); } catch (e) { try { console.warn(`turn-review ${name}: ${e}`); } catch {} return null; } };

  // الخطوات الحية: من نداءات الأدوات نفسها أول ما الموديل يبعتها
  const live = new Map(), beat = ctx.CreateSignal(), folded = guard("store", () => ctx.GetService("Store").Value("steps-folded", false))();
  let foldedHere = false, beating = false;
  const isFolded = () => (folded ? folded.Get() : foldedHere), setFolded = (v) => { if (folded) folded.Set(v); else foldedHere = v; beat.Fire(); };
  const running = (sid) => { let e = live.get(sid); if (!e) { e = { calls: [], names: new Map() }; live.set(sid, e); for (const old of live.keys()) { if (live.size <= MAX_CACHED) break; live.delete(old); } } return e; };
  /** عدّاد الثواني: دقة كل ثانية طول ما المحادثة المفتوحة شغالة، وبيقف لوحده. */
  function tick() {
    const s = Sessions.Routed();
    if (!s || !live.has(s.id) || s.busy === false) { beating = false; return; }
    beating = true; beat.Fire(); task.delay(1, guard("tick", tick));
  }
  const wake = () => { beat.Fire(); if (!beating) guard("tick", tick)(); };
  guard("live", () => {
    const on = (type, work) => Server.OnEvent(type).Connect(guard(type, (e) => { const d = e.data || {}; if (d.sessionID) work(d, e); }));
    on("session.tool.input.started", (d) => running(d.sessionID).names.set(d.id, d.name));
    on("session.tool.called", (d) => { const e = running(d.sessionID); e.calls.push({ id: d.id, at: Date.now(), name: e.names.get(d.id) || d.name || d.tool || "", input: d.input }); wake(); });
    on("session.tool.failed", (d) => { const c = running(d.sessionID).calls.find((x) => x.id === d.id); if (c) { c.failed = true; wake(); } });
    on("session.execution.", (d, e) => { if (/started$/.test(e.type)) live.set(d.sessionID, { calls: [], names: new Map() }); else live.delete(d.sessionID); wake(); });
  })();
  /** الشات اتفتح والرد شغال من بدري: نجيب خطواته من السجل مرة واحدة. */
  const catchUp = guard("catch up", (s) => {
    if (!s || !s.busy || live.has(s.id) || !Server.IsLive()) return;
    const entry = running(s.id);
    task.spawn(async () => {
      try {
        const r = await Server.RequestAsync("GET", `/api/session/${Server.EncodeUri(s.id)}/message?limit=200`, null);
        if (r && r.ok && live.get(s.id) === entry) { const old = runningCalls(list(r.json)); entry.calls = old.concat(entry.calls.filter((c) => !old.some((o) => o.id === c.id))); wake(); }
      } catch { /* هتيجي مع أول تحديث للخطوات */ }
    });
  });
  const routed = () => { catchUp(Sessions.Routed()); wake(); };
  Sessions.RoutedChanged.Connect(routed);
  Server.Connected.Connect(() => { live.clear(); routed(); });

  guard("panel", () => ctx.AddSlot({
    id: "turn-steps", at: "composer.before", order: 50,
    render: guard("panel", (view, props) => {
      const version = `${beat.Version()}:${folded ? folded.Version() : 0}`, sid = props && props.sessionId, entry = sid && live.get(sid), s = entry && Sessions.Get(sid);
      if (!entry || !entry.calls.length || (s && s.busy === false)) return null;
      const plan = planOf(entry.calls, Date.now(), true), closed = isFolded(), key = "live-" + sid;
      if (!plan) return null;
      return view.Memo(key, version, () => ui.col({ w: "full", mb: 8, px: 6, py: 6, gap: 2, fill: "surface-1", border: "border-weak", radius: 10 }, [
        planHead(key, plan, !closed, view.Handler(() => setFolded(!closed))),
        ...(closed ? [] : entry.all ? [ui.col({ key: key + ":all", w: "full", gap: 2, maxH: 380, scrollY: true }, planRows(key, plan.steps, Infinity))] : planRows(key, plan.steps, LIVE_ROWS, false, view.Handler(() => { entry.all = true; beat.Fire(); }))),
      ]));
    }),
  }))();

  ctx.AddSlot({
    id: "turn-review", at: "session.message.footer", order: 50,
    render: guard("card", (view, props) => {
      const version = changed.Version();
      if (!props || !props.completed || !props.sessionId || !props.messageId) return null;
      const key = keyOf(props.sessionId, props.messageId), entry = cache.get(key);
      if (!entry || entry.status !== "ready" || !(entry.files.length || entry.outside.length || entry.plan)) return null;
      return view.Memo("turn-review-" + key, version, () => card(view, props.sessionId, key, entry));
    }),
  });
  routed();
  sync();
});
