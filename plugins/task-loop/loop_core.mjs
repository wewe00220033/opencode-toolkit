import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PLUGIN_ID = "universal-task-loop";
export const PLUGIN_BUILD_ID = "v6.8-2026-12-23";
export const DEFAULT_MAX_ROUNDS_PER_TASK = 5;
export const DEFAULT_MAX_PARTIAL_RESUMES = 3;
export const DEFAULT_MAX_CONTINUATIONS = 25;
export const DEFAULT_HARD_MAX_CONTINUATIONS = 100;
export const DEFAULT_NO_PROGRESS_LIMIT = 2;
export const DEFAULT_SAME_TASK_LIMIT = DEFAULT_MAX_ROUNDS_PER_TASK;
export const DEFAULT_REPEATED_ERROR_LIMIT = 2;
export const DEFAULT_COMPACTION_LIMIT = 3;

const ARABIC_RE = /[\u0600-\u06FF]/;
const CHAT_ONLY_RE = /(?:^|[\s،,.!?:؛\-\(\)])(?:ما\s*تعدلش|متعدلش|بدون\s*تعديل|من\s*غير\s*تعديل|دردش[ةه]\s*بس|سؤال\s*بس|اشرح\s*(?:لي\s*)?بس|وضح\s*(?:لي\s*)?بس|فحص\s*بس|تقرير\s*بس|لا\s*تعدل|ممنوع\s*التعديل|\bdo\s+not\s+edit\b|\bdon'?t\s+edit\b|\bdon'?t\s+modify\b|\bno\s+edits?\b|\bexplain\s+only\b|\bread[- ]?only\b|\bchat\s+only\b|\bjust\s+a?\s*question\b|\bstop\b|\bcancel\b|قف|توقف\s+(?:عن|تماماً|فوراً)|الغي\s+(?:التنفيذ|المهمة|اللوب))(?=$|[\s،,.!?:؛\-\(\)])/i;
const ACTION_VERB_RE = /(نف[ّذ]|نفذ|اعمل|انجز|كمل|كم[ّ]?ل|ابد[أا]|اشتغل|خل[ّص]|خلص|حد[ّث]|حدث|صح[ّح]|صل[ّح]|عدل|عد[ّ]?ل|اختبر|اتبع|اعتمد|execute|implement|finish|complete|continue|proceed|build|create|fix|run|start|work\s+through|do\s+all)/i;
const EXPLICIT_EXEC_VERB_RE = /(نف[ّذ]|نفذ|انجز|كمل|كم[ّ]?ل|ابد[أا]|اشتغل|خل[ّص]|خلص|execute|implement|finish|complete|continue|proceed|run\s+(?:the\s+|all\s+)?tasks?|work\s+through|do\s+all)/i;
const AUTHORING_OBJECT_RE = /(?:اعمل|انش[ئأ]|اكتب|أكتب|حط|جه[ّز]|صم[ّم]|رت[ّب]|سج[ّل]|create|write|draft|make|author|generate|prepare)\s+(?:\S+\s+){0,3}?(?:تاسكات|التاسكات|مهام|المهام|خطة|الخطة|TASKS\.md|\btasks?\b|\bchecklist\b|\bplan\b|\btodo\b)/i;
const LEDGER_REF_RE = /(TASKS\.md|تاسكات|التاسكات|مهام|المهام|الخط[ةه]|بلان|بنود|\btasks?\b|\bplan\b|\bchecklist\b|\ball\s+tasks\b|من\s*اوله\s*(?:للاخر|لآخره)|لل[اآ]خر|للنهاية)/i;
const ASSISTANT_STOP_RE = /(?:^|\n)\s*(?:\*{0,2}(?:BLOCKED|محظور|عائق\s*بشري|بانتظار\s*قرارك|محتاج\s*تدخلك|waiting\s+for\s+user)\s*[:：]|تحب\s*(?:أكمل|نكمل)\s+ولا\s+نوقف)/i;
const PROGRESS_CARD_RE = /(الملفات\s*المتأثرة|Affected\s*Files|نسبة\s*الإنجاز|Completion\s*[:：])/i;

export function unwrapData(res) {
  return res && typeof res === "object" && "data" in res && res.data !== undefined ? res.data : res;
}

export function extractTextFromMessage(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.text === "string" && msg.text.trim()) return msg.text.trim();
  if (Array.isArray(msg.content)) {
    const joined = msg.content
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (joined) return joined;
  }
  if (typeof msg.metadata?.displayText === "string" && msg.metadata.displayText.trim()) {
    return msg.metadata.displayText.trim();
  }
  return "";
}

export function hasToolCalls(msg) {
  if (!msg || !Array.isArray(msg.content)) return false;
  return msg.content.some((p) => p && (p.type === "tool" || p.type === "tool-call"));
}

export function conversationPrefersArabic(messages, session = null) {
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (msg?.type === "user" && ARABIC_RE.test(extractTextFromMessage(msg))) return true;
    }
  }
  return typeof session?.title === "string" && ARABIC_RE.test(session.title);
}

export function sha256Short(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

const ARABIC_WORD_NUMS = new Map([
  ["واحدة", 1], ["واحد", 1], ["جولة", 1], ["مرة", 1],
  ["اتنين", 2], ["اثنين", 2], ["جولتين", 2], ["مرتين", 2],
  ["تلات", 3], ["تلاتة", 3], ["ثلاث", 3], ["ثلاثة", 3],
  ["اربع", 4], ["أربع", 4], ["اربعة", 4], ["أربعة", 4],
  ["خمس", 5], ["خمسة", 5],
  ["ست", 6], ["ستة", 6],
  ["سبع", 7], ["سبعة", 7],
  ["تمان", 8], ["تمانية", 8], ["ثمان", 8], ["ثمانية", 8],
  ["تسع", 9], ["تسعة", 9],
  ["عشر", 10], ["عشرة", 10],
]);

function parseArabicOrDigitCount(token) {
  if (!token) return NaN;
  const clean = String(token).trim();
  if (/^\d{1,2}$/.test(clean)) return Number(clean);
  return ARABIC_WORD_NUMS.get(clean) ?? NaN;
}

export function extractUserRoundsPerTask(userText) {
  if (!userText || typeof userText !== "string") return null;
  const numTok = String.raw`(\d{1,2}|جولتين|مرتين|جولة|مرة|واحدة|واحد|اتنين|اثنين|تلاتة?|ثلاثة?|أربعة?|اربعة?|خمسة?|ستة?|سبعة?|تمانية?|ثمانية?|تسعة?|عشرة?)`;
  const patterns = [
    new RegExp(String.raw`(?:لكل|كل)\s+(?:مهمة|تاسك)\s+(?:بـ?\s*)?${numTok}(?:\s*(?:جولات?|مرات?))?`, "i"),
    new RegExp(String.raw`${numTok}\s*(?:جولات?|مرات?|rounds?)?\s*(?:لكل|في|لـ)\s*(?:كل\s+)?(?:مهمة|تاسك|task)|(\d{1,2})\s*rounds?\s*per\s*task`, "i"),
    new RegExp(String.raw`حد\s+الجولات\s*(?:لكل\s+(?:مهمة|تاسك)\s*)?[:：=]?\s*${numTok}`, "i"),
  ];
  for (const re of patterns) {
    const m = userText.match(re);
    if (!m) continue;
    const raw = parseArabicOrDigitCount(m[1] || m[2]);
    if (Number.isFinite(raw) && raw >= 1) return Math.min(20, Math.floor(raw));
  }
  return null;
}

export function parseTasksLedger(mdText) {
  if (typeof mdText !== "string") {
    return {
      exists: false,
      loopMarker: null,
      roundsPerTask: null,
      doneCount: 0,
      openAutomatable: [],
      manualOrBlockedCount: 0,
      firstOpenTask: "",
      ledgerHash: "",
    };
  }
  const hasOff = /<!--\s*loop\s*:\s*off\s*-->/i.test(mdText);
  const hasOn = /<!--\s*loop\s*:\s*on\s*-->/i.test(mdText);
  const loopMarker = hasOff ? "off" : (hasOn ? "on" : null);
  const rptMatch = mdText.match(/<!--\s*rounds_per_task\s*:\s*(\d{1,2})\s*-->/i);
  const roundsPerTask = rptMatch ? Math.max(1, Math.min(20, Number(rptMatch[1]))) : null;

  const TASK_H_RE = /^(#{2,3})\s+([A-Z]{1,10}-\d+)\b(?:\s*[—\-–:]\s*(.+))?/;
  const ANY_H_RE = /^(#{1,6})\s/;
  const ACC_H_RE = /^\s*(?:\*\*|#{2,4})\s*(?:معايير القبول|Acceptance Criteria)\b/i;
  const MANUAL_RE = /(\[manual\]|\[blocked\]|\bBLOCKED\b|\bMANUAL\b|يدوي|يتبقى اختبار الاستخدام البشري|ينتظر اختبارا?ً?\s*بشري|human usability test)/i;

  const lines = mdText.split(/\r?\n/);
  const fenced = new Array(lines.length).fill(false);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const trim = lines[i].trim();
    if (/^(?:```|~~~)/.test(trim)) {
      fenced[i] = true;
      inFence = !inFence;
      continue;
    }
    fenced[i] = inFence;
  }

  const taskStarts = [];
  for (let i = 0; i < lines.length; i++) {
    if (!fenced[i] && TASK_H_RE.test(lines[i].trim())) taskStarts.push(i);
  }

  let doneCount = 0;
  let manualOrBlockedCount = 0;
  const openAutomatable = [];

  if (taskStarts.length >= 1) {
    for (const s of taskStarts) {
      const tm = TASK_H_RE.exec(lines[s].trim());
      const lvl = tm[1].length;
      const tid = tm[2];
      const ttitle = (tm[3] || "").trim();
      const fullTitle = (ttitle ? `${tid} — ${ttitle}` : tid).slice(0, 160);

      let end = lines.length;
      for (let j = s + 1; j < lines.length; j++) {
        if (fenced[j]) continue;
        const hm = ANY_H_RE.exec(lines[j].trim());
        if (hm && hm[1].length <= lvl) {
          end = j;
          break;
        }
      }

      const body = [];
      let inAcc = false;
      for (let j = s + 1; j < end; j++) {
        if (fenced[j]) continue;
        const ln = lines[j].trim();
        if (ACC_H_RE.test(ln)) {
          inAcc = true;
          continue;
        }
        if (!inAcc) body.push(ln);
      }

      const firstCb = body.find((ln) => /^[-*]\s+\[[ xX]\]/.test(ln)) || "";
      if (/^[-*]\s+\[[xX]\]/.test(firstCb)) {
        doneCount++;
        continue;
      }
      // C2: restrict manual/blocked/يدوي check ONLY to heading + status line + primary checkbox
      const statusLines = [lines[s].trim()];
      for (const bl of body) {
        if (/^(?:\*\*)?حالة\s+التنفيذ|\bStatus\s*[:：]/i.test(bl)) statusLines.push(bl);
      }
      if (firstCb) statusLines.push(firstCb);
      if (MANUAL_RE.test(statusLines.join("\n"))) {
        manualOrBlockedCount++;
      } else {
        openAutomatable.push(fullTitle);
      }
    }
  } else {
    let inAcc = false;
    for (let i = 0; i < lines.length; i++) {
      if (fenced[i]) continue;
      const line = lines[i].trim();
      if (ACC_H_RE.test(line)) {
        inAcc = true;
        continue;
      }
      if (ANY_H_RE.test(line)) inAcc = false;
      if (inAcc) continue;
      if (/^[-*]\s+\[[xX]\]/.test(line)) {
        doneCount++;
      } else if (/^[-*]\s+\[\s\]/.test(line)) {
        if (MANUAL_RE.test(line)) {
          manualOrBlockedCount++;
        } else {
          openAutomatable.push(line.replace(/^[-*]\s+\[\s\]\s*/, "").trim().slice(0, 160));
        }
      } else if (/^[-*]\s+\[(?:manual|blocked)\]/i.test(line)) {
        manualOrBlockedCount++;
      }
    }
  }

  return {
    exists: true,
    loopMarker,
    roundsPerTask,
    doneCount,
    openAutomatable,
    manualOrBlockedCount,
    firstOpenTask: openAutomatable[0] || "",
    ledgerHash: sha256Short(mdText),
  };
}

export function isChatOnlyRestriction(userText) {
  if (!userText || typeof userText !== "string") return false;
  return CHAT_ONLY_RE.test(userText) || isReadOnlyOrNoLoopRequest(userText);
}

// v6.8 (T-88): «قراءة فقط» / «ممنوع تعديل أي ملف» / «ممنوع تشغيل حلقة TASKS.md» used to slip through.
// Matching runs on normalized text, so markdown (**..**), tashkeel and hamza variants do not hide the restriction.
// Tuned against the owner's real prompts: when in doubt the loop stays off, but a restriction on ONE named file,
// on a delegated critic, or a pasted report that merely mentions read-only must not switch the loop off.
const AR0 = "(?<![\\u0621-\\u064A])";
const AR1 = "(?![\\u0621-\\u064A])";
const EDIT_AR = "(?:اي )?(?:ال)?(?:تعديل|تعديلات|تغيير|تغييرات|كتابه|لمس)(?: (?:او|و) ?(?:ال)?(?:انشاء|حذف|كتابه|تعديل|تغيير))*";
const ANY_FILE_AR = "(?: في| علي)? (?:اي (?:ملف|ملفات|حاجه|شيء|شئ|كود|سطر)|(?:ال)?ملفات|الكود)";
const GLOBAL_END = "(?= ?(?:$|[^\\u0621-\\u064Aa-z0-9 ]|و|او |قبل |نهائيا|خالص|ابدا|دلوقتي|الان|حاليا|مهما))";
const HARD_NEG = "(?:ممنوع|يمنع)(?: منعا باتا| نهائيا| تماما)?";
const SOFT_NEG = "(?:بدون|بلا|دون|من غير)";

const ALWAYS_OFF_RES = [
  new RegExp(`${AR0}و?${HARD_NEG} ${EDIT_AR}${ANY_FILE_AR}${AR1}${GLOBAL_END}`),
  new RegExp(`${AR0}و?(?:${HARD_NEG}|${SOFT_NEG}) (?:اي )?(?:تشغيل|تفعيل) (?:اي )?(?:ال)?(?:حلقه|حلقات|لوب|loop)${AR1}`),
  new RegExp(`${AR0}و?(?:${HARD_NEG}|${SOFT_NEG}) (?:ال)?(?:لوب|loop)${AR1}`),
  new RegExp(`${AR0}و?(?:ما ?تشغلش|لا تشغل|ما ?تفعلش|لا تفعل|وقف|اقفل|اوقف) (?:ال)?(?:لوب|loop)${AR1}`),
  new RegExp(`${AR0}يتجاوز القراءه فقط${AR1}`),
  /\b(?:review|inspect|look)[- ]only\b/,
  /\b(?:no|without(?: the)?|do not (?:run|start|use)(?: the)?|don'?t (?:run|start|use)(?: the)?) (?:auto[- ]?|task[- ]?)*loop\b/,
  /\b(?:do not|don'?t|never) (?:edit|modify|change|write|touch) (?:any(?:thing| files?| code)|files|code)\b(?! (?:outside|except|other|in|under|from|unless|but))/,
];
const READ_ONLY_G = new RegExp(`${AR0}(?:قراءه|قرايه|مراجعه|معاينه|اطلاع) (?:فقط|بس)${AR1}`, "g");
const FOR_READ_ONLY_G = new RegExp(`(?:^|[\\n(:،,\\-—]|${AR0}(?:سؤال|سؤال سريع|مهمه|المهمه|مراجعه|طلب|الوضع|جلسه|الجلسه) ?) ?للقراءه (?:فقط|بس)${AR1}`, "g");
const SOFT_NO_EDIT_G = new RegExp(`${AR0}و?${SOFT_NEG} ${EDIT_AR}${ANY_FILE_AR}${AR1}${GLOBAL_END}`, "g");
// "راجعت ... (قراءة بس)" describes finished work inside a pasted report; it is not an instruction.
const DESCRIBES_PAST_RE = new RegExp(`${AR0}(?:راجعت|فحصت|عملت|عملته|عملتها|تعاملت|كان|كانت|هيفحص|اتعملت|اتعمل)${AR1}`);
const DIRECT_ORDER_RE = new RegExp(`${AR0}(?:المطلوب|مطلوب|مهمه|المهمه|دورك)${AR1}`);
const OPENING_CHARS = 300;

function lineBefore(t, index, max = 90) {
  const from = Math.max(t.lastIndexOf("\n", index - 1) + 1, index - max);
  return t.slice(from, index);
}

export function normalizeForIntent(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[*_`~"'«»“”]/g, (c) => (c === "'" ? "'" : ""))
    .replace(/[^\S\n]+/g, " ");
}

export function isReadOnlyOrNoLoopRequest(userText) {
  if (!userText || typeof userText !== "string") return false;
  const t = normalizeForIntent(userText);
  if (ALWAYS_OFF_RES.some((re) => re.test(t))) return true;
  for (const re of [READ_ONLY_G, FOR_READ_ONLY_G]) {
    for (const m of t.matchAll(re)) {
      if (!DESCRIBES_PAST_RE.test(lineBefore(t, m.index))) return true;
    }
  }
  // «بدون تعديل أي ملف» deep inside a long brief usually limits one delegated critic, so it only counts as the main order.
  for (const m of t.matchAll(SOFT_NO_EDIT_G)) {
    const before = lineBefore(t, m.index);
    if (DESCRIBES_PAST_RE.test(before) || /(?:executor|critic|subagent|reviewer)/.test(before)) continue;
    if (m.index < OPENING_CHARS || DIRECT_ORDER_RE.test(before)) return true;
  }
  return false;
}

export function recordCompactionEvent(st, ev = null, nowMs = Date.now(), dedupWindowMs = 2000) {
  if (!st || typeof st !== "object") return false;
  const evId = String(ev?.id || ev?.eventID || ev?.data?.id || ev?.data?.eventID || "");
  if (evId && st.lastCompactionEvId && st.lastCompactionEvId === evId) {
    return false;
  }
  const lastTs = Number(st.lastCompactionTs || 0);
  if (lastTs > 0 && nowMs - lastTs < dedupWindowMs && nowMs >= lastTs) {
    return false;
  }
  st.compactions = Number(st.compactions || 0) + 1;
  st.lastCompactionTs = nowMs;
  if (evId) st.lastCompactionEvId = evId;
  return true;
}

export function isAuthorizedForTaskLoop(userText, ledger) {
  if (!ledger?.exists || ledger.loopMarker === "off") return false;
  if (!userText || typeof userText !== "string") return false;
  if (isChatOnlyRestriction(userText)) return false;

  // Reject authoring-only requests ("اعمل تاسكات" / "اكتب ملف مهام" / "create TASKS.md") unless paired with an explicit execution verb
  const hasExplicitExecVerb = EXPLICIT_EXEC_VERB_RE.test(userText);
  if (AUTHORING_OBJECT_RE.test(userText) && !hasExplicitExecVerb) return false;

  // Require real current-user action intent even if <!-- loop: on --> is present (prevents untrusted repo auto-execution on passive questions)
  if (!ACTION_VERB_RE.test(userText) && !hasExplicitExecVerb) return false;

  if (ledger.loopMarker === "on") return true;
  return LEDGER_REF_RE.test(userText);
}

export function isAssistantBlocked(text) {
  if (!text || typeof text !== "string") return false;
  return ASSISTANT_STOP_RE.test(text);
}

export function hasProgressCard(text) {
  if (!text || typeof text !== "string") return false;
  return PROGRESS_CARD_RE.test(text);
}

export function extractErrorSignature(text) {
  if (!text || typeof text !== "string") return "";
  const m = text.match(/(?:Error|FAIL|AssertionError|Exception|PermissionError|FileNotFoundError|HTTP\s*[45]\d\d)[^\r\n]{0,120}/i);
  return m ? m[0].replace(/\s+/g, " ").trim().toLowerCase() : "";
}

const TASKS_SUBDIR_SKIP = new Set(["node_modules", "__pycache__", "backups", "backup", "scratch", "dist", "build", "venv"]);

export function resolveTasksPath(workspaceDir, maxSubdirs = 30) {
  if (!workspaceDir || typeof workspaceDir !== "string") return null;
  const rootPath = path.join(workspaceDir, "TASKS.md");
  try {
    const st = fs.statSync(rootPath);
    if (st.isFile() && st.size <= 128 * 1024) return rootPath;
  } catch {}
  try {
    const entries = fs.readdirSync(workspaceDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !TASKS_SUBDIR_SKIP.has(d.name.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, maxSubdirs);
    const hits = [];
    for (const d of entries) {
      const subPath = path.join(workspaceDir, d.name, "TASKS.md");
      try {
        const st = fs.statSync(subPath);
        if (st.isFile() && st.size <= 128 * 1024) hits.push(subPath);
      } catch {}
    }
    if (hits.length === 1) return hits[0];
  } catch {}
  return null;
}

export function resolveProjectDirForTasks(workspaceDir, maxSubdirs = 30) {
  const resolved = resolveTasksPath(workspaceDir, maxSubdirs);
  return resolved ? path.dirname(resolved) : workspaceDir;
}

export function readTasksFile(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") return null;
  const tasksPath = resolveTasksPath(workspaceDir);
  if (!tasksPath) return null;
  try {
    const st = fs.statSync(tasksPath);
    if (!st.isFile() || st.size > 128 * 1024) return null;
    return fs.readFileSync(tasksPath, "utf8");
  } catch {
    return null;
  }
}

export function computeWorkspaceFingerprint(workspaceDir, ledgerText) {
  const ledgerHash = sha256Short(ledgerText || "");
  if (!workspaceDir || typeof workspaceDir !== "string") return ledgerHash;
  const ignored = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".pytest_cache", "dist", "build"]);
  const rows = [];
  const stack = [workspaceDir];
  let visited = 0;

  try {
    while (stack.length > 0 && visited < 600) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (visited >= 600) break;
        if (ignored.has(ent.name) || ent.name.startsWith(".")) continue;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (ent.isFile()) {
          visited++;
          try {
            const st = fs.statSync(full);
            const rel = path.relative(workspaceDir, full).replace(/\\/g, "/");
            rows.push(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}`);
          } catch { /* skip transient file */ }
        }
      }
    }
    rows.sort();
    return `${ledgerHash}|${sha256Short(rows.join("\n"))}`;
  } catch {
    return ledgerHash;
  }
}

export function normalizeDirectory(dir) {
  if (!dir || typeof dir !== "string") return "";
  try {
    return path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  } catch {
    return dir.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }
}

export function evaluateIdleDecision({
  session,
  messages,
  ledgerText,
  workspaceFingerprint = "",
  sessionState = null,
  handledMsgIds = null,
  config = {},
}) {
  const noProgressLimit = Math.max(1, Number(config.noProgressLimit ?? DEFAULT_NO_PROGRESS_LIMIT));
  const repeatedErrorLimit = Math.max(2, Number(config.repeatedErrorLimit ?? DEFAULT_REPEATED_ERROR_LIMIT));
  const compactionLimit = Math.max(1, Number(config.compactionLimit ?? DEFAULT_COMPACTION_LIMIT));

  if (session?.parentID) return { action: "skip", reason: "child_session" };
  if (!Array.isArray(messages) || messages.length === 0) return { action: "skip", reason: "empty_context" };

  const lastMsg = messages[messages.length - 1];
  if (!lastMsg || lastMsg.type !== "assistant") return { action: "skip", reason: "last_not_assistant" };
  if (lastMsg.error) return { action: "skip", reason: "assistant_error" };
  if (hasToolCalls(lastMsg)) return { action: "skip", reason: "has_tool_calls" };

  const msgId = String(lastMsg.id || "");
  if (msgId && handledMsgIds && handledMsgIds.has(msgId)) {
    return { action: "skip", reason: "duplicate_msg" };
  }

  // Locate last REAL user message (synthetic prompts never reset user generation)
  let lastRealUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === "user") {
      lastRealUserIdx = i;
      break;
    }
  }
  const st = sessionState || {};
  const postCompactionResume = lastRealUserIdx < 0 && st.authorizedForTaskLoop === true;
  if (lastRealUserIdx < 0 && !postCompactionResume) {
    return { action: "skip", reason: "no_user_turn" };
  }

  const lastUserMsg = lastRealUserIdx >= 0 ? messages[lastRealUserIdx] : null;
  const lastRealUserMsgId = lastRealUserIdx >= 0
    ? String(lastUserMsg.id || `idx:${lastRealUserIdx}`)
    : String(st.lastRealUserMsgId || "post_compaction");
  const lastUserText = lastUserMsg ? extractTextFromMessage(lastUserMsg) : "";
  const preferArabic = conversationPrefersArabic(messages, session) || Boolean(st.preferArabic);

  // Generation-scoped runtime checks (aborts, execution errors, compactions)
  const isSameGen = postCompactionResume || st.lastRealUserMsgId === lastRealUserMsgId;
  if (isSameGen && st.abortedAtGen) return { action: "skip", reason: "user_aborted" };
  if (isSameGen && st.failedAtGen) return { action: "skip", reason: "execution_failed" };
  if (isSameGen && st.formAtGen) return { action: "skip", reason: "waiting_on_form" };

  const ledger = parseTasksLedger(ledgerText);
  if (!ledger.exists) return { action: "skip", reason: "no_tasks_file" };
  if (ledger.loopMarker === "off") return { action: "skip", reason: "loop_explicitly_off" };
  if (!postCompactionResume && !isAuthorizedForTaskLoop(lastUserText, ledger)) {
    return { action: "skip", reason: "not_authorized_task_run" };
  }

  const sameTaskLimit = Math.max(
    1,
    Number(
      config.sameTaskLimit
      ?? ledger.roundsPerTask
      ?? extractUserRoundsPerTask(lastUserText)
      ?? DEFAULT_SAME_TASK_LIMIT,
    ),
  );
  const peakOpenTasks = Math.max(
    Number(isSameGen ? (st.peakOpenTasks || 0) : 0),
    ledger.openAutomatable.length,
  );
  const computedBudget = Math.min(
    DEFAULT_HARD_MAX_CONTINUATIONS,
    Math.max(DEFAULT_MAX_CONTINUATIONS, peakOpenTasks * sameTaskLimit),
  );
  const maxContinuations = Math.max(
    1,
    Number(config.maxContinuations ?? computedBudget),
  );

  const sliceAfterUser = messages.slice(lastRealUserIdx + 1);
  const priorContinuations = sliceAfterUser.filter(
    (m) => m?.type === "synthetic" && m?.metadata?.source === PLUGIN_ID && m?.metadata?.kind === "continue",
  ).length;
  const priorFinalCards = sliceAfterUser.filter(
    (m) => m?.type === "synthetic" && m?.metadata?.source === PLUGIN_ID && m?.metadata?.kind === "final_card",
  ).length;

  const lastAssistantText = extractTextFromMessage(lastMsg);
  const nonEmptyLines = lastAssistantText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lastNonEmptyLine = nonEmptyLines.length ? nonEmptyLines[nonEmptyLines.length - 1] : "";
  if (
    /^\s*\[البروكسي\]:/.test(lastAssistantText) ||
    /^\[البروكسي\]:\s*\[stop_reason=/.test(lastNonEmptyLine)
  ) {
    return { action: "skip", reason: "proxy_terminal_notice", msgId, lastRealUserMsgId, preferArabic };
  }
  if (isAssistantBlocked(lastAssistantText)) {
    return { action: "skip", reason: "assistant_reported_blocked", msgId, lastRealUserMsgId, preferArabic };
  }

  if (priorContinuations >= maxContinuations) {
    return {
      action: "notice_stop",
      reason: "max_continuations",
      msgId,
      lastRealUserMsgId,
      preferArabic,
      round: priorContinuations,
      maxContinuations,
    };
  }

  if (isSameGen && Number(st.compactions || 0) >= compactionLimit) {
    return {
      action: "notice_stop",
      reason: "compaction_breaker",
      msgId,
      lastRealUserMsgId,
      preferArabic,
      round: priorContinuations,
      maxContinuations,
    };
  }

  // All automatable tasks complete!
  if (ledger.openAutomatable.length === 0) {
    if (priorContinuations >= 1 && priorFinalCards === 0 && !hasProgressCard(lastAssistantText)) {
      return {
        action: "final_card",
        reason: "missing_final_card",
        msgId,
        lastRealUserMsgId,
        preferArabic,
        doneCount: ledger.doneCount,
        manualOrBlockedCount: ledger.manualOrBlockedCount,
      };
    }
    return { action: "skip", reason: "all_tasks_done", msgId, lastRealUserMsgId, preferArabic };
  }

  // Progress & failure circuit breakers (only when prior state in same generation exists)
  const fp = workspaceFingerprint || ledger.ledgerHash;
  const consecutiveNoProgress = isSameGen && st.lastFingerprint === fp ? (st.noProgressTicks || 0) + 1 : 0;
  if (consecutiveNoProgress >= noProgressLimit) {
    return {
      action: "notice_stop",
      reason: "no_progress",
      msgId,
      lastRealUserMsgId,
      preferArabic,
      nextTask: ledger.firstOpenTask,
      round: priorContinuations,
      maxContinuations,
    };
  }

  const sameTaskTicks = isSameGen && st.lastFirstOpenTask === ledger.firstOpenTask
    ? (st.sameTaskTicks || 0) + 1
    : 1;
  if (sameTaskTicks > sameTaskLimit && priorContinuations >= sameTaskLimit) {
    return {
      action: "notice_stop",
      reason: "same_task_stuck",
      msgId,
      lastRealUserMsgId,
      preferArabic,
      nextTask: ledger.firstOpenTask,
      round: priorContinuations,
      maxContinuations,
      sameTaskLimit,
    };
  }

  const errSig = extractErrorSignature(lastAssistantText);
  const errorTicks = errSig && isSameGen && st.lastErrorSig === errSig ? (st.errorTicks || 0) + 1 : (errSig ? 1 : 0);
  if (errSig && errorTicks >= repeatedErrorLimit) {
    return {
      action: "notice_stop",
      reason: "repeated_error",
      msgId,
      lastRealUserMsgId,
      preferArabic,
      errSig,
      round: priorContinuations,
      maxContinuations,
    };
  }

  return {
    action: "continue",
    reason: "open_tasks_remain",
    msgId,
    lastRealUserMsgId,
    preferArabic,
    nextTask: ledger.firstOpenTask,
    remainingCount: ledger.openAutomatable.length,
    doneCount: ledger.doneCount,
    round: priorContinuations + 1,
    maxContinuations,
    sameTaskLimit,
    peakOpenTasks,
    fingerprint: fp,
    noProgressTicks: consecutiveNoProgress,
    sameTaskTicks,
    errSig,
    errorTicks,
  };
}

export function buildContinuationPrompt(decision) {
  const {
    round,
    maxContinuations,
    sameTaskTicks = 1,
    sameTaskLimit = DEFAULT_MAX_ROUNDS_PER_TASK,
    nextTask,
    remainingCount,
    preferArabic,
    activeTraceSummary = "",
  } = decision;
  const traceTag = activeTraceSummary ? ` | النشط الآن: ${activeTraceSummary}` : "";
  if (preferArabic) {
    return `🔴 [متابعة اللوب ${round}/${maxContinuations} | جولة المهمة ${sameTaskTicks}/${sameTaskLimit}${traceTag}]: لسه في \`${remainingCount}\` مهام آلية مفتوحة في \`TASKS.md\`. كمّل فوراً بالمهمة التالية: «${nextTask}» — نفّذها بالأدوات، شغّل اختباراتها، وحدّث \`TASKS.md\` ثم استمر دون سؤال «أكمل؟». لو المهمة متوقفة على شرط بشري أو عائق لا يُحل آلياً (بعد حد 3 محاولات)، علّمها \`[blocked]\` واذكر \`BLOCKED:\`.`;
  }
  const traceEn = activeTraceSummary ? ` | active: ${activeTraceSummary}` : "";
  return `🔴 [Task Loop ${round}/${maxContinuations} | task round ${sameTaskTicks}/${sameTaskLimit}${traceEn}]: ${remainingCount} automatable task(s) remain unchecked in \`TASKS.md\`. Continue immediately with: "${nextTask}" — implement, run verification, update \`TASKS.md\`, and keep going without asking to continue. After up to 3 retry attempts on any hard blocker, mark \`[blocked]\` and report \`BLOCKED:\`.`;
}

export function buildFinalCardPrompt(decision) {
  if (decision.preferArabic) {
    return `كل المهام الآلية في \`TASKS.md\` خلصت (المنجز: ${decision.doneCount}، المتبقي البشري/المعلق: ${decision.manualOrBlockedCount}). اعرض الآن «بطاقة التقدم النهائية» بالصيغة المطلوبة: ✅ اللي اتنفذ + 🧪 نتائج الاختبارات + 📁 الملفات المتأثرة (مع backticks للملفات) + 📊 نسبة الإنجاز وشريط التقدم + ⏭️ المتبقي.`;
  }
  return `All automatable tasks in \`TASKS.md\` are complete (done=${decision.doneCount}, manual/blocked=${decision.manualOrBlockedCount}). Emit the Final Progress Card now: Done, Tests table, Affected Files table (backticked paths), Completion % bar, and Remaining/Next.`;
}

export function buildStopNotice(decision) {
  const taskCap = decision.sameTaskLimit || DEFAULT_MAX_ROUNDS_PER_TASK;
  const mapAr = {
    max_continuations: `⏹️ توقف اللوب التلقائي عند الحد الأقصى (${decision.maxContinuations} جولة) حفاظاً على الأمان. راجع \`TASKS.md\` أو ابعت أمر جديد لو عايز تكمل.`,
    compaction_breaker: `⏹️ توقف اللوب التلقائي بعد ${decision.round} جولات بسبب تكرار ضغط السياق عدة مرات في نفس الجلسة. يُفضل فتح محادثة جديدة — التقدم محفوظ في \`TASKS.md\`.`,
    no_progress: `⏹️ توقف اللوب التلقائي لأن الملفات و\`TASKS.md\` لم تتغير في جولتين متتاليتين عند المهمة: «${decision.nextTask || ""}». تحقق يدوياً أو عدّل المهمة.`,
    same_task_stuck: `⏹️ توقف اللوب التلقائي لأن نفس المهمة («${decision.nextTask || ""}») تكررت أكثر من ${taskCap} جولات دون إغلاقها.`,
    repeated_error: `⏹️ توقف اللوب التلقائي لتكرار نفس الخطأ مرتين متتاليتين (${decision.errSig || ""}).`,
    locked_by_other_session: `🔒 اللوب ماكمّلش هنا لأن جلسة تانية ${decision.holder || ""} شغالة على نفس \`TASKS.md\`. استنى لما تخلص أو وقّفها، وبعدها ابعت «كمّل مهام TASKS.md» هنا.`,
    lock_unavailable: `🔒 اللوب ماكمّلش لأن ملف قفل المهام مش مقروء (\`task_loop_leases.json\`). الشغل اليدوي شغال عادي.`,
  };
  const mapEn = {
    max_continuations: `Stopped task loop at safety cap (${decision.maxContinuations} continuations). Review \`TASKS.md\` before continuing.`,
    compaction_breaker: `Stopped task loop after repeated context compactions. Open a fresh session to resume cleanly from \`TASKS.md\`.`,
    no_progress: `Stopped task loop: no disk/ledger progress across 2 consecutive turns at "${decision.nextTask || ""}".`,
    same_task_stuck: `Stopped task loop: task "${decision.nextTask || ""}" stayed open for >${taskCap} rounds.`,
    repeated_error: `Stopped task loop: repeated failure (${decision.errSig || ""}).`,
    locked_by_other_session: `Task loop did not continue: another session ${decision.holder || ""} is working on the same \`TASKS.md\`. Wait for it or stop it, then ask again here.`,
    lock_unavailable: `Task loop did not continue: the lock file \`task_loop_leases.json\` is unreadable. Manual work is unaffected.`,
  };
  return (decision.preferArabic ? mapAr : mapEn)[decision.reason] || "Task loop paused safely.";
}

const PARTIAL_CUTOFF_RE = /\[⚠️?\s*PARTIAL_STREAM_CUTOFF\s*:/i;

export function evaluatePartialCutoffResume({
  messages,
  session = null,
  handledMsgIds = null,
  maxResumes = DEFAULT_MAX_PARTIAL_RESUMES,
}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { action: "skip", reason: "no_messages" };
  }
  const lastMsg = messages[messages.length - 1];
  if (!lastMsg || (lastMsg.type !== "assistant" && lastMsg.role !== "assistant")) {
    return { action: "skip", reason: "last_not_assistant" };
  }
  const msgId = String(lastMsg.id || "");
  if (msgId && handledMsgIds?.has(msgId)) {
    return { action: "skip", reason: "duplicate_msg", msgId };
  }
  const txt = extractTextFromMessage(lastMsg);
  if (!PARTIAL_CUTOFF_RE.test(txt)) {
    return { action: "skip", reason: "no_partial_cutoff", msgId };
  }
  let lastRealUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === "user" || messages[i]?.role === "user") {
      lastRealUserIdx = i;
      break;
    }
  }
  const sliceAfterUser = lastRealUserIdx >= 0 ? messages.slice(lastRealUserIdx + 1) : messages;
  const priorResumes = sliceAfterUser.filter(
    (m) => m?.type === "synthetic" && m?.metadata?.source === PLUGIN_ID && m?.metadata?.kind === "partial_resume",
  ).length;
  const preferArabic = conversationPrefersArabic(messages, session);
  if (priorResumes >= maxResumes) {
    return { action: "skip", reason: "partial_resume_cap", msgId, preferArabic, round: priorResumes, maxResumes };
  }
  return {
    action: "resume_partial",
    reason: "partial_stream_cutoff",
    msgId,
    preferArabic,
    round: priorResumes + 1,
    maxResumes,
  };
}

export function buildPartialResumePrompt(decision) {
  const { round = 1, maxResumes = DEFAULT_MAX_PARTIAL_RESUMES, preferArabic = true } = decision || {};
  if (preferArabic) {
    return `🔄 [استئناف تلقائي بعد انقطاع البث ${round}/${maxResumes}]: تم حفظ الجزء السابق من ردك بالكامل. كمّل فوراً من آخر نقطة استئناف بالظبط (من آخر جملة توقفت عندها) بدون إعادة بناء أو تكرار ما سبق.`;
  }
  return `🔄 [Auto-Resume after stream cutoff ${round}/${maxResumes}]: Your prior partial output was preserved. Continue immediately from the exact stopping point without repeating or rebuilding earlier text.`;
}
