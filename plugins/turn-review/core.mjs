// مقارنة النصوص ومسح المجلد. من غير أي مكتبات، ومن غير أي كتابة على القرص.
import fs from "node:fs/promises";
import path from "node:path";

export const LIMITS = { files: 4000, scanMs: 4000, fileBytes: 512 * 1024, totalBytes: 48 * 1024 * 1024, patchChars: 200_000, turnChars: 800_000 };
const SKIP_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "bower_components", ".venv", "venv", "env", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  "dist", "build", "target", ".agent-state", ".next", ".nuxt", ".cache", ".gradle", ".idea", ".vs"]);
// ملفات الأسرار: يظهر إنها اتعدلت، ومحتواها لا يُقرأ ولا يُحفظ ولا يُعرض
const SECRET = /^(\.env(\..*)?|.*\.(pem|key|pfx|p12|jks|keystore|kdbx|ovpn)|id_(rsa|dsa|ecdsa|ed25519).*|\.netrc|\.npmrc|\.pypirc|.*(accounts?|credentials?|secrets?|tokens?|cookies?|passwords?|keys)([_.-].*)?\.(json|txt|ya?ml|toml|ini|csv))$/i;

export const isSecret = (file) => SECRET.test(path.basename(file));
const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/** محتوى ملف واحد: { text } أو { note } لو مايتعرضش، أو null لو مش موجود. */
export async function readFile(file, limits = LIMITS) {
  let st;
  try { st = await fs.stat(file); } catch { return null; }
  if (!st.isFile()) return null;
  const base = { size: st.size, mtime: st.mtimeMs, read: Date.now() };
  if (isSecret(file)) return { ...base, note: "secret" };
  if (st.size > limits.fileBytes) return { ...base, note: "large" };
  try {
    const buf = await fs.readFile(file);
    return isBinary(buf) ? { ...base, note: "binary" } : { ...base, text: buf.toString("utf8") };
  } catch { return { ...base, note: "unreadable" }; }
}

/** كل ملفات المجلد. اللي ماتغيرش وقته وحجمه يتاخد من المسح اللي قبله. مجلد أكبر من الحدود = null. */
export async function scan(root, previous = new Map(), limits = LIMITS) {
  const until = Date.now() + limits.scanMs, out = new Map(), files = [], dirs = [root];
  while (dirs.length) {
    const batch = await Promise.all(dirs.splice(0, 24).map(async (dir) => {
      try { return [dir, await fs.readdir(dir, { withFileTypes: true })]; } catch { return [dir, []]; }
    }));
    for (const [dir, entries] of batch) for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) dirs.push(path.join(dir, e.name)); }
      else if (e.isFile()) files.push(path.join(dir, e.name));
    }
    if (files.length > limits.files || Date.now() > until) return null;
  }
  let total = 0;
  while (files.length) {
    await Promise.all(files.splice(0, 48).map(async (file) => {
      let st;
      try { st = await fs.stat(file); } catch { return; }
      const old = previous.get(file);
      // ملف اتقرا بعد كتابته على طول ممكن يتكتب تاني بنفس الوقت ونفس الحجم، فمانثقش في القراءة القديمة
      const got = old && old.size === st.size && old.mtime === st.mtimeMs && old.read - old.mtime > 50 ? old : await readFile(file, limits);
      if (!got) return;
      total += got.text === undefined ? 0 : got.size;
      out.set(file, total > limits.totalBytes && got.text !== undefined ? { size: got.size, mtime: got.mtime, read: got.read, note: "large" } : got);
    }));
    if (Date.now() > until) return null;
  }
  return out;
}

const NO_EOL = "\u0000";           // علامة داخلية: آخر سطر من غير سطر جديد بعده
function toLines(text) {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop(); else lines[lines.length - 1] += NO_EOL;
  return lines;
}

/** خوارزمية Myers. لو الاختلاف كبير جداً تُعرض الكتلة كلها كاستبدال. */
function edits(a, b, maxD = 1500) {
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const ops = [], n = endA - start, m = endB - start;
  for (let i = 0; i < start; i++) ops.push([" ", i, i]);
  const middle = [];
  let solved = n === 0 || m === 0;
  if (!solved) {
    const max = Math.min(n + m, maxD), trace = [], size = 2 * max + 3, mid = max + 1;
    let v = new Int32Array(size);
    outer: for (let d = 0; d <= max; d++) {
      trace.push(v.slice(mid - d - 1, mid + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v[mid + k - 1] < v[mid + k + 1]) ? v[mid + k + 1] : v[mid + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && a[start + x] === b[start + y]) { x++; y++; }
        v[mid + k] = x;
        if (x >= n && y >= m) {
          for (let dd = d, cx = n, cy = m; dd >= 0; dd--) {
            const t = trace[dd], at = (kk) => t[kk + dd + 1], kk = cx - cy;
            const pk = kk === -dd || (kk !== dd && at(kk - 1) < at(kk + 1)) ? kk + 1 : kk - 1, px = dd === 0 ? 0 : at(pk), py = dd === 0 ? 0 : px - pk;
            while (cx > px && cy > py) { cx--; cy--; middle.push([" ", start + cx, start + cy]); }
            if (dd > 0) { if (cx === px) { cy--; middle.push(["+", -1, start + cy]); } else { cx--; middle.push(["-", start + cx, -1]); } }
          }
          middle.reverse(); solved = true;
          break outer;
        }
      }
    }
  }
  if (middle.length) ops.push(...middle);
  else {
    for (let i = start; i < endA; i++) ops.push(["-", i, -1]);
    for (let j = start; j < endB; j++) ops.push(["+", -1, j]);
  }
  for (let i = 0; i < a.length - endA; i++) ops.push([" ", endA + i, endB + i]);
  return ops;
}

/** patch بالشكل المعروف، ومعاه عدد السطور المضافة والممسوحة. */
export function makePatch(before, after, context = 3) {
  const a = toLines(before), b = toLines(after), ops = edits(a, b);
  const out = [];
  let additions = 0, deletions = 0;
  const changed = ops.flatMap((o, i) => (o[0] === " " ? [] : [i]));
  for (const i of changed) ops[i][0] === "+" ? additions++ : deletions++;
  for (let c = 0; c < changed.length;) {
    let last = c;
    while (last + 1 < changed.length && changed[last + 1] - changed[last] <= context * 2) last++;
    const from = Math.max(0, changed[c] - context), to = Math.min(ops.length, changed[last] + context + 1), hunk = ops.slice(from, to);
    const count = (s) => hunk.filter((o) => o[0] === " " || o[0] === s).length, before0 = ops.slice(0, from);
    const oldAt = before0.filter((o) => o[0] !== "+").length, newAt = before0.filter((o) => o[0] !== "-").length, na = count("-"), nb = count("+");
    out.push(`@@ -${na ? oldAt + 1 : oldAt},${na} +${nb ? newAt + 1 : newAt},${nb} @@`);
    for (const [s, i, j] of hunk) {
      const line = s === "+" ? b[j] : a[i];
      if (line.endsWith(NO_EOL)) out.push(s + line.slice(0, -1), "\\ No newline at end of file"); else out.push(s + line);
    }
    c = last + 1;
  }
  return { patch: out.join("\n"), additions, deletions };
}

/** نفس الملف من غير أي تغيير؟ */
export function same(a, b) {
  if (!a || !b) return !a && !b;
  return a.text !== undefined && b.text !== undefined ? a.text === b.text : a.size === b.size && a.mtime === b.mtime;
}

/** ملف واحد قبل وبعد. null = ماتغيرش. */
export function compare(name, before, after, limits = LIMITS) {
  if (same(before, after)) return null;
  const status = !before ? "added" : !after ? "deleted" : "modified", note = before?.note || after?.note;
  if (note) return { file: name, status, additions: 0, deletions: 0, patch: "", note };
  const made = makePatch(before?.text ?? "", after?.text ?? "");
  return { file: name, status, ...made, ...(made.patch.length > limits.patchChars ? { patch: made.patch.slice(0, limits.patchChars), cut: true } : {}) };
}

/** الأسماء تظهر من جذر المجلد، واللي بره المجلد يظهر بمساره الكامل. */
export function shownName(root, file) {
  const rel = path.relative(root, file);
  return (rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file).replaceAll("\\", "/");
}
/** المسح بيشوف الملف ده؟ (جوه المجلد، ومش جوه node_modules وأمثالها) */
export const scanned = (root, file) => inside(root, file) && !path.relative(root, path.dirname(file)).split(path.sep).some((d) => SKIP_DIRS.has(d));
export const inside = (root, file) => { const rel = path.relative(root, file); return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel); };
