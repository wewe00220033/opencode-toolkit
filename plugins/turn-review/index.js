// الجزء اللي جوه السيرفر: يسجّل الملفات اللي اتغيرت في كل رد، ومين اللي غيّرها: الرد نفسه، ولا حد تاني في نفس الوقت.
// لا يعدّل أي ملف ولا يتصل بالنت. الخطوات الإجبارية لوحدها في steps.mjs، وبتتقفل بـ "options": { "steps": "optional" }.
// أسماء الملفات في الكارت: "options": { "names": "name" } الاسم بس، أو "folder" فولدره واسمه، أو "off" من غير أسماء.
import fs from "node:fs";
import path from "node:path";
import { scan, readFile, compare, same, scanned, shownName, inside, LIMITS } from "./core.mjs";
import { enforce } from "./steps.mjs";
import logic from "./gui/logic.js";
const { WRITERS, READERS, writes } = logic;

const KEEP_TURNS = 60, FORGET_MS = 30 * 60_000, BIG_RETRY_MS = 10 * 60_000, KEEP_WORK_MS = 60 * 60_000, SLACK_MS = 20;
const any = { type: "object", additionalProperties: true };
const CONTRACT = { id: "turn-review", methods: { get: { input: any, output: any } }, events: {} };

export function hasGit(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return true;
    if (path.dirname(d) === d) return false;
  }
}
/** المسارات اللي الأداة هتكتب فيها، لو مكتوبة صريحة في طلبها. */
export function targets(tool, input, root) {
  if (!WRITERS.test(tool) || !input) return [];
  return [...new Set(writes(input).map((p) => path.resolve(root, p)))];
}

const key = process.platform === "win32" ? (f) => f.toLowerCase() : (f) => f;
/** شغل كل الأدوات في كل المحادثات: مين كان بيكتب، فين، ومن إمتى لإمتى. مشترك بين كل المجلدات المفتوحة. */
const WORK = [];
const OWN = { who: "own" };

/** مين غيّر الملف ده؟ بوقت الكتابة نفسه لو معروف، وإلا فبالفترة بين المرتين اللي بصينا فيهم. */
export function judge(work, family, file, state, from, to) {
  const m = state ? state.mtime : NaN, known = m >= from - SLACK_MS && m <= to + SLACK_MS;
  const a = known ? m - SLACK_MS : from, b = known ? m + SLACK_MS : to, name = path.basename(file).toLowerCase();
  const named = (w) => !w.files && w.text.includes(name);
  const hit = work.filter((w) => w.from <= b && w.to >= a && (w.files ? w.files.has(key(file)) : inside(w.root, file) || named(w)));
  const mine = hit.filter((w) => w.family === family), others = hit.filter((w) => w.family !== family);
  if (mine.some((w) => w.files) || (mine.length && !others.length)) return OWN;
  // اسم محادثة تانية مايتكتبش إلا لو كتبت الملف بالاسم، أو أمرها ذكره. غير كده «من برّه» وبس
  const me = mine.some(named), them = others.find((w) => w.files) || (me ? null : others.find(named));
  return them ? { who: "other", sid: them.sid } : me ? OWN : { who: mine.length ? "unsure" : "out" };         // out: محادثة أو برنامج تاني، أو حد بيعدّل بإيده
}

export function recorder(root, store, limits = LIMITS, work = WORK, familyOf = async (sid) => sid) {
  const open = new Map(), saving = new Map(), git = hasGit(root);
  let cache = new Map(), bigUntil = 0, forget = null;

  async function folder() {
    if (Date.now() < bigUntil) return null;
    const files = await scan(root, cache, limits);
    if (!files) { bigUntil = Date.now() + BIG_RETRY_MS; cache = new Map(); return null; }
    cache = files;
    clearTimeout(forget); forget = setTimeout(() => { cache = new Map(); }, FORGET_MS); forget.unref?.();
    return files;
  }
  function begin(sid) {
    let t = open.get(sid);
    if (!t) {
      t = { sid, family: sid, ids: new Set(), at: Date.now(), scanAt: Date.now(), files: new Map(), seen: new Map(), runs: new Map(), jobs: new Map(), whole: false, ran: false };
      t.line = (async () => {
        const [files, family] = await Promise.all([folder().catch(() => null), familyOf(sid).catch(() => sid)]);
        t.whole = !!files; t.files = new Map(files || []); t.family = family || sid;
      })();
      open.set(sid, t);
    }
    return t;
  }
  /** شغل الرد الواحد بالدور: الأدوات اللي شغالة مع بعض ماتلخبطش الحساب. */
  const queue = (t, job) => (t.line = t.line.then(job).catch(() => {}));

  function note(t, file, now, from) {
    const was = t.files.get(file) || null;
    t.files.set(file, now);
    if (same(was, now)) return;
    const by = judge(work, t.family, file, now, from, Date.now()), runs = t.runs.get(file) || [], last = runs.at(-1);
    if (last && last.who === by.who && last.sid === by.sid) last.after = now; else runs.push({ ...by, before: was, after: now });
    t.runs.set(file, runs);
  }
  /** بصّة على ملفات معينة، أو على المجلد كله. كل فرق عن البصّة اللي قبلها بيتنسب للي عمله. */
  async function look(t, only) {
    const at = Date.now();
    if (only) {
      for (const file of only) {
        const now = await readFile(file, limits);
        if (!t.files.has(file) && !(t.whole && scanned(root, file))) t.files.set(file, now);               // أول مرة نشوفه
        else note(t, file, now, Math.max(t.scanAt, t.seen.get(file) || 0));
        t.seen.set(file, at);
      }
    } else if (t.whole) {
      const all = await folder();
      if (!all) { t.whole = false; return; }
      for (const file of new Set([...t.files.keys(), ...all.keys()])) if (all.has(file) || scanned(root, file)) note(t, file, all.get(file) || null, Math.max(t.scanAt, t.seen.get(file) || 0));
      t.scanAt = at;
    }
  }
  /** الاسم زي ما هو على القرص، لو الموديل كتبه بحروف كبيرة أو صغيرة مختلفة. */
  const real = (t, file) => (t.files.has(file) || process.platform !== "win32" ? file : [...t.files.keys()].find((f) => key(f) === key(file)) || file);
  function total(name, runs) {
    const parts = runs.map((r) => compare(name, r.before, r.after, limits)).filter(Boolean);
    if (parts.length < 2) return parts[0] || null;
    const sum = (k) => parts.reduce((n, p) => n + p[k], 0), noted = parts.find((p) => p.note);
    return { file: name, status: !runs[0].before ? "added" : !runs.at(-1).after ? "deleted" : "modified", additions: sum("additions"), deletions: sum("deletions"),
      patch: parts.map((p) => p.patch).filter(Boolean).join("\n"), ...(noted ? { note: noted.note } : {}), ...(parts.some((p) => p.cut) ? { cut: true } : {}) };
  }
  function report(t) {
    const files = [], outside = [];
    for (const [file, runs] of t.runs) {
      const name = shownName(root, file), own = total(name, runs.filter((r) => r.who === "own")), rest = runs.filter((r) => r.who !== "own"), out = total(name, rest);
      if (own) files.push({ ...own, ...(t.direct?.has(file) ? { direct: true } : {}) });
      if (out) outside.push({ file: name, status: out.status, additions: out.additions, deletions: out.deletions, who: rest.at(-1).who, ...(rest.at(-1).sid ? { sid: rest.at(-1).sid } : {}) });    // من غير المحتوى
    }
    const order = (a, b) => a.file.localeCompare(b.file);
    let room = limits.turnChars;
    for (const f of files.sort(order)) { if (f.patch.length > room) { f.patch = ""; f.cut = true; } room -= f.patch.length; }
    return { files, outside: outside.sort(order) };
  }
  return {
    /** قبل كل نداء للموديل: الصورة الأولى للمجلد لازم تكون جاهزة. */
    async ready(sid, mid) { const t = begin(sid); if (mid) t.ids.add(mid); await t.line; return t; },
    step(sid, mid) { open.get(sid)?.ids.add(mid); },
    /** قبل الأداة: اللي اتغيّر لحد هنا مش منها. وبعدها: اللي اتغيّر أثناء شغلها منها. */
    async before(sid, mid, id, tool, input) {
      const t = begin(sid);
      if (mid) t.ids.add(mid);
      if (READERS.test(tool)) return t.line;
      return queue(t, async () => {
        const files = targets(tool, input, root).map((f) => real(t, f));
        t.direct ||= new Set(); for (const f of files) t.direct.add(f);
        await look(t, files.length ? files : null);
        if (!files.length) t.ran = true;
        const w = { sid, family: t.family, root, from: Date.now(), to: Infinity, files: files.length ? new Set(files.map(key)) : null, text: files.length ? "" : (JSON.stringify(input) || "").toLowerCase() };
        t.jobs.set(id, { w, files }); work.push(w);
      });
    },
    async after(sid, id, stays = false) {
      const t = open.get(sid), now = Date.now();
      if (!t) return;
      return queue(t, async () => {
        const job = t.jobs.get(id);
        if (!job) return;
        if (!stays) { job.w.to = now; t.jobs.delete(id); }                            // الأمر اللي كمّل في الخلفية بيفضل محسوب على الرد لحد آخره
        await look(t, job.files.length ? job.files : null);
      });
    },
    finish(sid) {
      const t = open.get(sid);
      if (!t) return saving.get(sid);
      open.delete(sid);
      const job = (async () => {
        await queue(t, async () => { await look(t, null); await look(t, [...(t.direct || [])]); });
        for (const { w } of t.jobs.values()) w.to = Date.now();
        for (let i = work.length - 1; i >= 0; i--) if (work[i].to < Date.now() - KEEP_WORK_MS) work.splice(i, 1);
        const { files, outside } = report(t), partial = !t.whole && !git;               // مجلد كبير: اللي اتعمل بأوامر مش متسجل
        if (!files.length && !outside.length && !partial && !(git && !t.whole)) return;
        const name = "session/" + sid, list = (await store.get(name)) || [];
        list.push({ v: 2, ids: [...t.ids], at: t.at, files: files.slice(0, 300), more: Math.max(0, files.length - 300), outside: outside.slice(0, 100), moreOutside: Math.max(0, outside.length - 100), partial, git, whole: t.whole, ran: t.ran });
        await store.set(name, list.slice(-KEEP_TURNS));
      })().catch(() => {}).finally(() => { if (saving.get(sid) === job) saving.delete(sid); });
      saving.set(sid, job);
      return job;
    },
    async pending(sid, mid) { await saving.get(sid); return !!open.get(sid)?.ids.has(mid); },
    async get(sid, mid) {
      await saving.get(sid);
      const list = (await store.get("session/" + sid)) || [], hit = list.findLast((r) => r.ids.includes(mid));
      if (!hit) return { files: [], pending: !!open.get(sid)?.ids.has(mid) };
      const { ids, at, ...rest } = hit;
      return rest;
    },
  };
}

/** الأمر كمّل في الخلفية بعد ما الأداة ردّت؟ */
export function wentOn(e) {
  const r = e.result || {}, meta = r.metadata || {};
  return meta.status === "running" || meta.background === true || /moved to the background|running in the background/i.test(JSON.stringify(r.content || r.output || "").slice(0, 400));
}

const all = new Set();              // نسخة لكل مجلد مفتوح. الواجهة ممكن تسأل نسخة غير اللي سجّلت، والتخزين مشترك بينهم
export default {
  id: "turn-review",
  async setup(ctx) {
    const quiet = async (work) => { try { await work(); } catch { /* المراجعة عمرها ماتوقف شغل الموديل */ } };
    const parents = new Map();
    /** الوكيل الفرعي وأبوه عيلة واحدة: شغله محسوب على رد أبوه. */
    async function familyOf(sid) {
      let top = sid;
      for (let i = 0; i < 6; i++) {
        if (!parents.has(top)) { const s = await ctx.session.get({ sessionID: top }); parents.set(top, (s && (s.parentID || (s.data && s.data.parentID))) || null); }
        if (!parents.get(top)) return top;
        top = parents.get(top);
      }
      return top;
    }
    const rec = recorder(ctx.location.directory, ctx.storage, LIMITS, WORK, familyOf);
    await ctx.session.hook("context", (e) => quiet(() => rec.ready(e.sessionID)));
    const steps = (ctx.options || {}).steps === "optional" ? null : await enforce(ctx, async (sid) => (await familyOf(sid)) !== sid, quiet);
    await ctx.tool.hook("execute.before", async (e) => {
      let refused = null;
      await quiet(() => { refused = steps && steps.check(e); });
      if (refused) throw new Error(refused);                             // OpenCode بيبعت النص ده للموديل كنتيجة الأداة
      await quiet(() => rec.before(e.sessionID, e.messageID, e.id, e.tool, e.input));
    });
    await ctx.tool.hook("execute.after", (e) => quiet(() => rec.after(e.sessionID, e.id, wentOn(e))));
    await ctx.rpc.register(CONTRACT, { get: async ({ sessionId, messageId }) => {
      const waiting = await Promise.all([...all].map((r) => r.pending(sessionId, messageId))), got = await rec.get(sessionId, messageId);
      return { ...(waiting.some(Boolean) ? { files: [], pending: true } : got), names: ["folder", "off"].includes((ctx.options || {}).names) ? ctx.options.names : "name" };
    } });
    all.add(rec);
    const stop = new AbortController();
    void (async () => {
      const types = ["session.step.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];
      for await (const e of ctx.event.subscribe({ types, signal: stop.signal })) {
        if (e.type === "session.step.started") rec.step(e.data.sessionID, e.data.assistantMessageID); else { if (steps) steps.stopped(e.data.sessionID, e.type); void rec.finish(e.data.sessionID); }
      }
    })().catch(() => {});
    return () => { all.delete(rec); stop.abort(); };
  },
};
