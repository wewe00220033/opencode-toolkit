// دوال من غير واجهة، عشان تتجرّب لوحدها.
// الأساس من opencode-code-changes-accordion (MIT, rLukoyanov) مع إصلاحات وتعريب.

// نفس قايمة core.mjs: ملفات الأسرار محتواها مايظهرش حتى لو سجل Git بعته
const SECRET = /^(\.env(\..*)?|.*\.(pem|key|pfx|p12|jks|keystore|kdbx|ovpn)|id_(rsa|dsa|ecdsa|ed25519).*|\.netrc|\.npmrc|\.pypirc|.*(accounts?|credentials?|secrets?|tokens?|cookies?|passwords?|keys)([_.-].*)?\.(json|txt|ya?ml|toml|ini|csv))$/i;
const hideSecret = (f) => (SECRET.test(String(f.file).split(/[\\/]/).pop()) ? { file: f.file, status: f.status, additions: 0, deletions: 0, patch: "", note: "secret" } : f);

const filesText = (n) => (n === 1 ? "ملف واحد اتغيّر" : n === 2 ? "ملفين اتغيّروا" : n <= 10 ? `${n} ملفات اتغيّرت` : `${n} ملف اتغيّر`);
const howMany = (n) => (n === 1 ? "ملف واحد" : n === 2 ? "ملفين" : n <= 10 ? `${n} ملفات` : `${n} ملف`);
/** اسم كل ملف زي ما هيتعرض، ومن غير مسار: name الاسم بس، folder فولدره واسمه، off رقم بدل الاسم. ملفين بنفس الاسم بيتكتب معاهم فولدرهم. */
function fileLabels(files, mode) {
  const parts = files.map((f) => String(f).split(/[\\/]+/).filter(Boolean)), last = (p, n) => p.slice(-n).join("/"), seen = new Map();
  for (const p of parts) seen.set(last(p, 1), (seen.get(last(p, 1)) || 0) + 1);
  return parts.map((p, i) => (mode === "off" ? `ملف ${i + 1}` : last(p, mode === "folder" || seen.get(last(p, 1)) > 1 ? 2 : 1)));
}
/** أي مسار كامل جوه جملة بيتبدّل بآخر اسم فيه. الروابط والكسور مابتتلمسش. */
const noPaths = (s) => String(s).replace(/(["'`])((?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|root|mnt|usr|etc|var|tmp|opt|Users)\/)[^"'`\n]*)\1|(?<![\w/:.])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|root|mnt|usr|etc|var|tmp|opt|Users)\/)[^\s"'`،؛,;)\]]+/g, (m, q, inner) => (inner || m).split(/[\\/]+/).filter(Boolean).pop() || "");
const linesText = (n) => (n <= 10 ? `${n} سطور` : `${n} سطر`);

function countPatch(patch) {
  let additions = 0, deletions = 0, started = false;
  for (const line of String(patch || "").split("\n")) {
    if (line.startsWith("@@")) started = true;
    else if (!started) continue;                       // سطور العنوان قبل أول @@
    else if (line[0] === "+") additions++;
    else if (line[0] === "-") deletions++;
  }
  return { additions, deletions };
}

function parsePatch(patch, limit) {
  const lines = [];
  let total = 0, oldLine = 0, newLine = 0, started = false;
  for (const full of String(patch || "").split("\n")) {
    const raw = full.endsWith("\r") ? full.slice(0, -1) : full;
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (at) {
      if (started && lines.length < limit) lines.push({ kind: "gap", text: "⋯" });
      started = true; oldLine = Number(at[1]); newLine = Number(at[2]);
      continue;
    }
    if (/^(Index: |diff --git )/.test(raw)) { started = false; continue; }        // patch تاني لنفس الملف
    if (!started || raw === "" || raw[0] === "\\") continue;
    total++;
    const kind = raw[0] === "+" ? "add" : raw[0] === "-" ? "del" : "ctx";
    const line = { kind, text: raw.slice(1), oldNo: kind === "add" ? null : oldLine, newNo: kind === "del" ? null : newLine };
    if (kind !== "add") oldLine++;
    if (kind !== "del") newLine++;
    if (lines.length < limit) lines.push(line);
  }
  return { lines, hidden: Math.max(0, total - lines.filter((l) => l.kind !== "gap").length) };
}

function mergeFiles(files) {
  const merged = new Map();
  for (const f of files || []) {
    if (!f || typeof f.file !== "string" || typeof f.patch !== "string" || f.patch.trim() === "") continue;
    const n = { ...countPatch(f.patch), ...(typeof f.additions === "number" ? { additions: f.additions } : {}), ...(typeof f.deletions === "number" ? { deletions: f.deletions } : {}) };
    const old = merged.get(f.file);
    merged.set(f.file, old ? { ...old, patch: `${old.patch}\n${f.patch}`, additions: old.additions + n.additions, deletions: old.deletions + n.deletions } : { status: "modified", ...f, ...n });
  }
  return Array.from(merged.values());
}

/** كل رسايل الرد الواحد من الأقدم للأحدث: الرقم اللي بييجي من الشات ممكن يكون أول رسالة فيه أو آخرها. القايمة نفسها من الأحدث للأقدم. */
function replyOf(messages, messageId) {
  let a = messages.findIndex((m) => m && m.id === messageId), b = a;
  if (a < 0) return [];
  while (a > 0 && messages[a - 1].type !== "user") a--;
  while (b < messages.length && messages[b].type !== "user") b++;
  return messages.slice(a, b).reverse().filter((m) => m.type === "assistant" && Array.isArray(m.content));
}

/** خطة بديلة للمحادثات القديمة: التعديلات من سجل الأدوات نفسه، ولنفس الرد بس. */
function toolFiles(messages, messageId) {
  const found = [];
  for (const m of replyOf(messages, messageId)) {
    const step = [];
    for (const part of m.content) {
      const s = part && part.type === "tool" && part.state;
      if (!s || s.status !== "completed") continue;
      const input = s.input || {}, name = input.path || input.filePath;
      if (s.metadata && Array.isArray(s.metadata.files)) step.push(...s.metadata.files);
      else if (part.name === "write" && typeof input.content === "string" && name && /created/i.test(JSON.stringify(s.content || s.output || ""))) {
        const lines = input.content.replace(/\n$/, "").split("\n");
        step.push({ file: name, status: "added", patch: `@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => "+" + l).join("\n") });
      }
    }
    found.push(...step);
  }
  return mergeFiles(found);
}

// أدوات الكتابة، وأدوات مابتكتبش. أي أداة مش معروفة تتعامل كأنها ممكن تكتب، عشان أي أداة جديدة في OpenCode تتحسب لوحدها. السيرفر بيستخدم نفس القايمتين
const WRITERS = /^(edit|write|patch|apply_patch|multiedit|multi_edit)$/i;
const READERS = /^(read|grep|glob|list|ls|find|search|web_?fetch|web_?search|todo_?(write|read)|question|skill|lsp)$/i;
const slashes = (f) => String(f).replace(/\\/g, "/").toLowerCase();
const sameFile = (a, b) => { const x = slashes(a), y = slashes(b); return x === y || x.endsWith("/" + y) || y.endsWith("/" + x); };

/** أدوات الرد لمست أنهي ملفات بالاسم؟ وهل شغّل أمر ممكن يغيّر أي ملف؟ null = الرد مش في القايمة. */
function touched(messages, messageId) {
  const reply = replyOf(messages, messageId), names = [];
  if (!reply.length) return null;
  let ran = false;
  for (const p of reply.flatMap((m) => m.content)) {
    if (!p || p.type !== "tool" || !p.state || READERS.test(p.name)) continue;
    const i = p.state.input || {}, meta = p.state.metadata || {};
    if (!WRITERS.test(p.name)) { ran = true; continue; }
    names.push(...writes(i), ...(Array.isArray(meta.files) ? meta.files.map((x) => x && x.file).filter((f) => typeof f === "string" && f) : []));
  }
  return { names, ran };
}

/**
 * ملفات الرد نفسه لوحدها، واللي اتغيّر من برّه في نفس الوقت لوحده.
 * git: سجل OpenCode للمجلد كله. rec: اللي الإضافة سجّلته ونسبته للي عمله. tools: من touched.
 */
function sortOut(git, rec, tools) {
  const mine = (f) => !tools || tools.ran || tools.names.some((n) => sameFile(n, f.file)), own = (rec && rec.files) || [];
  if (!rec || !(rec.v >= 2)) {                               // تسجيل قديم من غير أسماء أصحاب التعديلات: نحكم بأدوات الرد
    const all = git.concat(own.filter((f) => !git.some((g) => sameFile(g.file, f.file))));
    return { files: all.filter(mine), outside: all.filter((f) => !mine(f)).map((f) => ({ file: f.file, status: f.status, additions: f.additions, deletions: f.deletions, who: "out" })) };
  }
  const strange = rec.outside || [];
  if (!rec.git || !git.length) return { files: rec.git ? own.filter((f) => f.direct || !rec.whole) : own, outside: rec.git ? [] : strange };
  const files = [], outside = [];                             // مع Git: ملفات .gitignore مابتظهرش إلا لو الرد كتبها بنفسه
  for (const g of git) {
    const a = own.find((f) => sameFile(f.file, g.file)), b = strange.find((f) => sameFile(f.file, g.file));
    if (a) files.push(a.patch || a.note === "secret" ? { ...a, file: g.file } : g);
    if (b) outside.push({ ...b, file: g.file });
    if (!a && !b) (rec.ran || (tools && tools.names.some((n) => sameFile(n, g.file))) ? files : outside).push(g);
  }
  return { files: files.concat(own.filter((f) => f.direct && !git.some((g) => sameFile(g.file, f.file)))), outside };
}

/** قايمة الخطوات من طلب أي أداة خطوات، مهما كان اسمها: todos أو plan، وكل خطوة نص وحالة. */
function todosOf(input) {
  const list = input && [input.todos, input.plan, input.items].find((x) => Array.isArray(x) && x.length && x.every((t) => t && typeof t === "object" && typeof t.status === "string"));
  return list ? list.map((t) => ({ text: noPaths(t.content || t.step || t.text || t.title || "").trim(), state: t.status })).filter((t) => t.text && !/^cancel/.test(t.state)) : null;
}
/** lists: [{ at, steps }] بالترتيب. آخر قايمة هي اللي بتتعرض، والأوقات من وقت كل تحديث. end: وقت نهاية الرد، أو دلوقتي لو live. */
function stepsFrom(lists, end, live) {
  if (!lists.length) return null;
  const times = new Map();
  for (const c of lists) for (const s of c.steps) {
    const x = times.get(s.text) || {};
    if (s.state === "in_progress") x.from = x.from || c.at;
    if (s.state === "completed") x.to = x.to || c.at; else x.to = null;                 // خطوة اترجعت مفتوحة
    times.set(s.text, x);
  }
  const last = lists[lists.length - 1], over = last.steps.every((s) => s.state === "completed");
  return planFrom(last.steps.map((s) => { const { from, to } = times.get(s.text); return timed(s, from, to || (live && s.state === "in_progress" ? end : null)); }), lists[0].at, over ? last.at : end);
}
const timed = (s, from, to) => ({ ...s, ms: from && to && to > from ? to - from : 0, took: lasted(from, to) });
function planFrom(steps, from, to, extra) {
  const done = steps.filter((s) => s.state === "completed").length;
  return steps.length ? { steps, done, percent: Math.round((done / steps.length) * 100), took: lasted(from, to), ...extra } : null;
}

const base = (f) => String(f).split(/[\\/]/).pop();
const some = (names, one, many) => { const n = new Set(names); return n.size && n.size <= 2 ? `${one} ${[...n].join(" و ")}` : n.size ? `${many} (${n.size})` : many; };
const short = (s) => { const x = noPaths(String(s || "").split("\n")[0]).trim(); return x.length > 60 ? x.slice(0, 59) + "…" : x; };
/** نوع الأداة، والجملة اللي تتكتب لكذا نداء ورا بعض من نفس النوع. أي أداة جديدة بتتكتب باسمها. */
const KINDS = [
  [/^todo_?(write|read)$/i, null],
  [WRITERS, (c) => some(c.flatMap((x) => writes(x.input).map(base)), "عدّل", "عدّل ملفات")],
  [/^(read|list|ls)$/i, (c) => some(c.map((x) => x.input && (x.input.path || x.input.filePath)).filter((f) => f && f !== ".").map(base), "قرا", "قرا ملفات")],
  [/^(grep|glob|find|search|lsp|skill)$/i, () => "دوّر في الملفات"],
  [/^web_?(fetch|search)$/i, () => "دوّر على النت"],
  [/^(shell|bash|powershell|terminal)$/i, (c) => (c.length === 1 ? `شغّل ${short(c[0].input && c[0].input.command) || "أمر"}` : `شغّل أوامر (${c.length})`)],
  [/^(subagent|task|agent)$/i, (c) => (c.length === 1 && short(c[0].input && c[0].input.description) ? `وكيل مساعد: ${short(c[0].input.description)}` : c.length === 1 ? "شغّل وكيل مساعد" : `شغّل وكلاء مساعدين (${c.length})`)],
  [/^question$/i, () => "سألك سؤال"],
];
function writes(input) {
  const i = input || {}, names = [i.path, i.filePath, i.file_path].filter((f) => typeof f === "string" && f);
  for (const m of String(typeof input === "string" ? input : i.patchText || i.patch || "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) names.push((m[1] || m[2]).trim());
  return names;
}
/** الموديل ماكتبش خطوات: نكتبها من اللي عمله فعلاً. كل شغل من نفس النوع ورا بعضه خطوة. */
function autoFrom(calls, end, live) {
  const groups = [];
  for (const c of calls) {
    const at = KINDS.findIndex(([re]) => re.test(c.name || "")), say = at < 0 ? (g) => `استخدم ${short(g[0].name) || "أداة"}` : KINDS[at][1], kind = at < 0 ? c.name : at, last = groups[groups.length - 1];
    if (!say) continue;
    if (last && last.kind === kind) last.calls.push(c); else groups.push({ kind, say, calls: [c] });
  }
  if (!groups.length) return null;
  const from = (g) => g.calls[0].at;
  return planFrom(groups.map((g, i) => timed({ text: g.say(g.calls), state: live && i === groups.length - 1 ? "in_progress" : "completed" }, from(g), i < groups.length - 1 ? from(groups[i + 1]) : end)), from(groups[0]), end, { auto: true });
}
/** calls: [{ at, name, input, failed }] بترتيب ما حصلت. خطوات الموديل نفسه لو كتبها، وإلا من شغله. */
function planOf(calls, end, live) {
  const ok = calls.filter((c) => !c.failed), lists = ok.map((c) => ({ at: c.at, steps: todosOf(c.input) })).filter((c) => c.steps && c.steps.length);
  return lists.length ? stepsFrom(lists, end, live) : autoFrom(ok, end, live);
}
const callsOf = (reply) => reply.flatMap((m) => m.content).filter((p) => p && p.type === "tool" && p.state).map((p) => ({ id: p.id, at: (p.time && (p.time.ran || p.time.created)) || null, name: p.name, input: p.state.input, failed: p.state.status === "error" }));
/** خطوات رد خلص. */
function turnSteps(messages, messageId) {
  const reply = replyOf(messages, messageId);
  return reply.length ? planOf(callsOf(reply), (reply[reply.length - 1].time || {}).completed) : null;
}
/** نداءات الرد اللي شغال دلوقتي، لو الشات اتفتح في نصه. */
const runningCalls = (messages) => { const n = messages.find((m) => m && m.type === "assistant"); return n ? callsOf(replyOf(messages, n.id)) : []; };
/** حجم كل قطعة في الشريط على قد وقت خطوتها. اللي وقتها مش معروف بتاخد المتوسط، والشغالة مابتقلش عنه. */
function weights(steps) {
  const known = steps.filter((s) => s.state === "completed" && s.ms > 0).map((s) => s.ms), mid = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1000;
  return steps.map((s) => Math.max(1, Math.round((s.state === "completed" ? s.ms || mid : s.state === "in_progress" ? Math.max(s.ms || 0, mid) : mid) / 100)));
}
/** قايمة طويلة في مكان ضيق: الشغالة وحواليها، والباقي رقم. */
function fold(steps, max) {
  if (steps.length <= max) return { above: 0, shown: steps, below: 0 };
  let at = steps.findIndex((s) => s.state === "in_progress");
  if (at < 0) at = steps.filter((s) => s.state === "completed").length;
  const above = Math.max(0, Math.min(at - 2, steps.length - max));
  return { above, shown: steps.slice(above, above + max), below: steps.length - above - max };
}
/** المدة بالإنجليزي دايماً: <1s ثم 11s ثم 1m 5s ثم 1h 2m. */
function lasted(from, to) {
  if (!from || !to || to <= from) return "";
  const s = Math.round((to - from) / 1000), two = (a, x, b, y) => (b ? `${a}${x} ${b}${y}` : `${a}${x}`);
  return s < 1 ? "<1s" : s < 60 ? `${s}s` : s < 3600 ? two(Math.floor(s / 60), "m", s % 60, "s") : two(Math.floor(s / 3600), "h", Math.floor((s % 3600) / 60), "m");
}

/** ملفات داخلية بتكتبها أدوات المزودين نفسها، مش تعديلات الموديل. */
const isInternal = (file) => /(^|[\\/])\.agent-state[\\/]/.test(String(file));

module.exports = { isInternal, SECRET, hideSecret, filesText, howMany, fileLabels, noPaths, linesText, countPatch, parsePatch, mergeFiles, toolFiles, WRITERS, READERS, writes, touched, sortOut, todosOf, planOf, turnSteps, runningCalls, weights, fold, lasted };
