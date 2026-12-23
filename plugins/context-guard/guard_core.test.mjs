import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_FALLBACK_INPUT_TOKENS,
  PIN_MARKER,
  PLUGIN_BUILD_ID,
  PRUNED_PREFIX,
  WEB_FETCH_OLDER_MAX_CHARS,
  WEB_OUTPUT_MAX_CHARS,
  buildCompactionPinBlock,
  estimateTextTokens,
  extractPartTextForEstimate,
  injectSystemPin,
  parseTasksSummaryFromDisk,
  pruneContextMessages,
  resolveInputLimitTokens,
  resolveTasksPath,
} from "./guard_core.mjs";
import {
  HANDOFF_MARKER,
  buildHandoffMarkdown,
  buildHandoffPinText,
  shouldTriggerHandoff,
  writeHandoffFileIfProject,
} from "./handoff_helper.mjs";

function makeToolReadPair(callId, filePath, body, range = {}) {
  return [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: callId,
          toolName: "read",
          args: { filePath, ...range },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: callId,
          toolName: "read",
          result: { type: "text", value: body },
        },
      ],
    },
  ];
}

test("estimateTextTokens weighs Arabic more conservatively than ASCII", () => {
  const ascii = "hello world ".repeat(10); // 120 chars -> ~35 tokens
  const arabic = "مرحبا بالعالم ".repeat(10); // 140 chars (mostly Arabic) -> ~66 tokens
  assert.ok(estimateTextTokens(arabic) > estimateTextTokens(ascii));
});

test("estimateTextTokens counts base64 image blobs as ~1200 vision tokens, not fake 150K text tokens", () => {
  const fakePngDataUri = "data:image/png;base64," + "A".repeat(600_000);
  const est = estimateTextTokens(`Attached: ${fakePngDataUri}`);
  assert.ok(est >= 1200 && est < 2000, `Expected ~1200 tokens for 1 image, got ${est}`);
});

test("resolveInputLimitTokens supports explicit limit, context minus reserve, opencode config, and safe unknown fallback", () => {
  assert.equal(resolveInputLimitTokens({ model: { limit: { input: 88000 } } }), 88000);
  assert.equal(resolveInputLimitTokens({ model: { limit: { context: 128000, output: 16384 } } }), 111616);
  const fakeCfg = {
    provider: {
      future_prov: { models: { "future-x": { limit: { context: 32000, output: 8192 } } } },
    },
  };
  assert.equal(
    resolveInputLimitTokens({ model: { providerID: "future_prov", id: "future-x" } }, fakeCfg),
    24000,
  );
  // Unknown brand-new provider with null limit falls back safely to 48K (not inflated 128K)
  assert.equal(
    resolveInputLimitTokens({ model: { providerID: "brand_new", id: "unknown-1", limit: null } }, fakeCfg),
    DEFAULT_FALLBACK_INPUT_TOKENS,
  );
});

test("pruneContextMessages dedups identical path+range older reads and post-edit stale reads while preserving pairs", () => {
  const bigA = "A".repeat(4000);
  const bigAUpdated = "B".repeat(4000);
  const messages = [
    { role: "user", content: [{ type: "text", text: "Turn 1" }] },
    ...makeToolReadPair("c1", "D:\\proj\\src\\app.py", bigA, { offset: 1, limit: 100 }),
    ...makeToolReadPair("c2", "D:\\proj\\src\\app.py", bigA, { offset: 101, limit: 200 }),
    // Same path + same range 1..100 again later -> c1 should dedup, c2 (different range!) MUST stay intact
    ...makeToolReadPair("c3", "D:\\proj\\src\\app.py", bigAUpdated, { offset: 1, limit: 100 }),
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "e1", toolName: "edit", args: { filePath: "D:\\proj\\src\\app.py" } }],
    },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "e1", toolName: "edit", result: "ok" }],
    },
    { role: "user", content: [{ type: "text", text: "Turn 2" }] },
    ...makeToolReadPair("c4", "D:\\proj\\TASKS.md", "- [ ] task 1\n".repeat(40)),
    { role: "user", content: [{ type: "text", text: "Turn 3" }] },
    ...makeToolReadPair("c5", "D:\\proj\\recent.py", "R".repeat(2000)),
  ];

  // Use small limit (6000 tokens) so >35% triggers dedup of c1 & c2 (edited later!) while keeping c4 (TASKS.md) & last 2 user turns
  const ev = { model: { limit: { input: 6000 } }, messages };
  const stats = pruneContextMessages(ev, { limitTokens: 6000 });
  assert.equal(stats.changed, true);
  assert.ok(stats.dedupCount >= 2);
  const findResultText = (id) => {
    for (const m of messages) {
      if (m.role === "tool") {
        for (const p of m.content) {
          if (p.toolCallId === id) return p.result.value;
        }
      }
    }
    throw new Error(`Missing tool result ${id}`);
  };

  // toolCallIds strictly preserved in order
  assert.ok(findResultText("c1").startsWith(PRUNED_PREFIX));
  // c2 had a later edit on same file before turn 2 -> also superseded!
  assert.ok(findResultText("c2").startsWith(PRUNED_PREFIX));
  // Recent TASKS.md & last 2 turns untouched
  assert.ok(!findResultText("c4").startsWith(PRUNED_PREFIX));
  assert.ok(!findResultText("c5").startsWith(PRUNED_PREFIX));
});

test("pruneContextMessages preserves TASKS.md, error outputs, in-flight calls, and fails open on unknown shapes", () => {
  const big = "X".repeat(5000);
  const messages = [
    { role: "user", content: [{ type: "text", text: "Turn 1" }] },
    ...makeToolReadPair("t1", "D:\\repo\\TASKS.md", big),
    ...makeToolReadPair("t2", "D:\\repo\\logs.txt", "Traceback (most recent call last):\n" + big),
    ...makeToolReadPair("t3", "D:\\repo\\noise.txt", big),
    ...makeToolReadPair("t4", "D:\\repo\\a.py", "small a"),
    ...makeToolReadPair("t5", "D:\\repo\\b.py", "small b"),
    // In-flight call without tool-result yet
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "inflight1", toolName: "read", args: { filePath: "x.py" } }] },
    { role: "user", content: [{ type: "text", text: "Turn 2" }] },
    ...makeToolReadPair("t6", "D:\\repo\\c.py", "small c"),
    { role: "user", content: [{ type: "text", text: "Turn 3" }] },
  ];
  const findResultText = (id) => {
    for (const m of messages) {
      if (m.role === "tool") {
        for (const p of m.content) {
          if (p.toolCallId === id) return p.result.value;
        }
      }
    }
    throw new Error(`Missing tool result ${id}`);
  };
  const stats = pruneContextMessages({ messages }, { limitTokens: 4500 });
  // t1 (TASKS.md) must stay whole even when older than 3 tool calls
  assert.equal(findResultText("t1"), big);
  // t3 (older unprotected noise before last 3 tools & before last 2 turns) should be pruned
  assert.ok(findResultText("t3").startsWith(PRUNED_PREFIX));
  assert.ok(stats.prunedCount >= 1);

  // Unknown future shape must fail open without crashing or mutating
  const weirdEv = { messages: [{ weird: true, nested: [1, 2] }] };
  const weirdStats = pruneContextMessages(weirdEv, { limitTokens: 4500 });
  assert.equal(weirdStats.changed, false);
  assert.equal(weirdEv.messages[0].weird, true);
});

test("compaction disk pin injects TASKS.md state + no-upload rule idempotently", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-guard-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "TASKS.md"),
      "# Goal: Fix everything\n- [x] Step 1\n- [ ] Step 2 verify CLI\n- [ ] Step 3 [manual] human test\n",
      "utf8",
    );
    const summary = parseTasksSummaryFromDisk(tmp);
    assert.equal(summary.exists, true);
    assert.equal(summary.doneCount, 1);
    assert.equal(summary.openAutoCount, 1);
    assert.equal(summary.manualOrBlockedCount, 1);
    assert.equal(summary.firstOpenTask, "Step 2 verify CLI");

    const pin = buildCompactionPinBlock(tmp, summary);
    assert.ok(pin.includes(PIN_MARKER));
    assert.ok(pin.includes("NEVER ask the user to upload"));
    assert.ok(pin.length <= 1400);

    const evStrSys = { system: ["Base system"] };
    assert.equal(injectSystemPin(evStrSys, pin), true);
    assert.equal(injectSystemPin(evStrSys, pin), false); // idempotent
    assert.equal(evStrSys.system.length, 2);

    const evObjSys = { system: [{ type: "text", text: "Base system" }] };
    assert.equal(injectSystemPin(evObjSys, pin), true);
    assert.equal(typeof evObjSys.system[1], "object");
    assert.equal(evObjSys.system[1].type, "text");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("T13: single-turn multi-tool pruning caps 88k and 24k limits via Stage C while preserving TASKS.md", () => {
  for (const [limitTokens, charsPerRead] of [[88_000, 55_000], [24_000, 25_000]]) {
    const messages = [{ role: "user", content: "افحص كل الملفات دي" }];
    // Add TASKS.md first (outside last 3 tools) — must remain 100% untouched
    messages.push({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "t_tasks", toolName: "read", input: { filePath: "D:/repo/TASKS.md" } }],
    });
    messages.push({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "t_tasks", toolName: "read", result: "# TASKS\n- [ ] task 1\n".repeat(40) }],
    });

    for (let k = 1; k <= 12; k++) {
      const cid = `t_${k}`;
      const fp = `D:/repo/src/mod_${k}.py`;
      messages.push({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: cid, toolName: "read", input: { filePath: fp } }],
      });
      messages.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: cid, toolName: "read", result: `HEAD_${k}_` + "x".repeat(charsPerRead) + `_TAIL_${k}` }],
      });
    }

    const ev = { messages };
    const res = pruneContextMessages(ev, { limitTokens });
    const startThreshold = Math.floor(limitTokens * 0.5);
    assert.equal(res.changed, true);
    assert.ok(res.prunedCount > 0, `expected prunedCount > 0 for limit ${limitTokens}`);
    assert.ok(res.afterTokens <= startThreshold, `expected afterTokens (${res.afterTokens}) <= ${startThreshold}`);

    // TASKS.md untouched
    const tasksText = messages[2].content[0].result;
    assert.ok(!tasksText.startsWith("[pruned:") && !tasksText.startsWith("[truncated "), "TASKS.md must never be pruned or truncated");

    // Stage C bounded truncation preserved head+tail + offset/limit hint on protected recent tool(s)
    const toolMsgs = messages.filter((m) => m.role === "tool").slice(1); // skip TASKS.md
    const stageCEntries = toolMsgs.filter((m) => m.content[0].result.startsWith("[truncated "));
    assert.ok(stageCEntries.length >= 1, `expected >=1 Stage C [truncated entry for limit ${limitTokens}`);
    for (const m of stageCEntries) {
      const txt = m.content[0].result;
      assert.ok(txt.includes("offset/limit"), "expected offset/limit hint in Stage C stub");
      const match = txt.match(/mod_(\d+)\.py/);
      assert.ok(match, "expected module filename in Stage C header");
      const idx = match[1];
      assert.ok(txt.includes(`HEAD_${idx}_`) && txt.includes(`_TAIL_${idx}`), "expected head and tail preserved");
    }
  }
});

test("T13c: >=3 identical non-worklog reads keep <=2 full copies even inside protected last-3 window", () => {
  const bigBody = "def fn():\n" + "  return 1\n".repeat(400);
  const messages = [{ role: "user", content: "اقرأ الملف تاني" }];
  for (let k = 1; k <= 4; k++) {
    messages.push({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: `dup_${k}`, toolName: "read", input: { filePath: "D:/repo/same.py" } }],
    });
    messages.push({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: `dup_${k}`, toolName: "read", result: `${bigBody}//copy_${k}` }],
    });
  }
  const ev = { messages };
  const res = pruneContextMessages(ev, { limitTokens: 4000 });
  assert.equal(res.changed, true);
  assert.ok(res.dedupCount >= 2, `expected dedupCount >= 2, got ${res.dedupCount}`);
  const toolTexts = messages.filter((m) => m.role === "tool").map((m) => m.content[0].result);
  const intactCopies = toolTexts.filter((t) => !t.startsWith("[pruned:"));
  assert.ok(intactCopies.length <= 2, `expected <=2 intact copies, got ${intactCopies.length}`);
  assert.ok(toolTexts[toolTexts.length - 1].endsWith("//copy_4"), "latest copy must stay intact");
});


test("V4-T10 + Cap3: bundled paths/edits/writes/grep_paths dedup, invalidate after apply, and protect TASKS.md in all 3 stages (including Stage C)", () => {
  // Fable Cap3 invariant: verify all 3 protection checks inside pruneContextMessages use isProtectedMeta (canonPaths)
  const coreSrc = fs.readFileSync(new URL("./guard_core.mjs", import.meta.url), "utf8");
  const pruneBody = coreSrc.slice(coreSrc.indexOf("export function pruneContextMessages"));
  const metaMatches = pruneBody.match(/isProtectedMeta\(/g) || [];
  assert.ok(metaMatches.length >= 3, `expected >=3 isProtectedMeta calls in pruneContextMessages, got ${metaMatches.length}`);

  const messages = [{ role: "user", content: "كمل مهام تاسكات" }];
  // 1) Bundled files_read where TASKS.md is the SECOND item in args.paths (must NEVER be pruned even in Stage C!)
  messages.push({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "r_tasks_bundle", toolName: "files_read", input: { paths: ["README.md", "TASKS.md"], max_chars: 24000 } }],
  });
  messages.push({
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "r_tasks_bundle", toolName: "files_read", result: "# Bundled\n" + "T".repeat(12000) }],
  });
  // 2) Read cli.py
  messages.push({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "r_cli_1", toolName: "files_read", input: { paths: ["memory/memory_cli.py", "memory/tests/test_cli_ux.py"], grep_paths: ["memory/updates/current-status.md"] } }],
  });
  messages.push({
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "r_cli_1", toolName: "files_read", result: "CLI_READ_1_" + "a".repeat(8000) }],
  });
  // 3) Duplicate read of same multi-path bundle
  messages.push({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "r_cli_2", toolName: "files_read", input: { paths: ["memory/tests/test_cli_ux.py", "memory/memory_cli.py"], grep_paths: ["memory/updates/current-status.md"] } }],
  });
  messages.push({
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "r_cli_2", toolName: "files_read", result: "CLI_READ_2_" + "b".repeat(8000) }],
  });
  // 4) Mutate memory/memory_cli.py via files_apply(edits:[...]) + read before it must invalidate r_cli_2!
  messages.push({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "app_1", toolName: "files_apply", input: { edits: [{ path: "memory/memory_cli.py", blocks: [] }] } }],
  });
  messages.push({
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "app_1", toolName: "files_apply", result: JSON.stringify({ ok: true, applied: true, rolled_back: false, files_modified: ["memory/memory_cli.py"], verify_status: "passed", verify: { tests_passed: 54, exit_code: 0, summary: "Ran 54 tests OK" } }) }],
  });
  // 5) 3 more large reads to force Stage B + Stage C
  for (let k = 1; k <= 3; k++) {
    messages.push({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: `late_${k}`, toolName: "read", input: { filePath: `src/big_${k}.py` } }],
    });
    messages.push({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: `late_${k}`, toolName: "read", result: `LATE_${k}_` + "z".repeat(20000) }],
    });
  }

  const res = pruneContextMessages({ messages }, { limitTokens: 16000 });
  assert.equal(res.changed, true);
  assert.ok(res.dedupCount >= 2, `expected >=2 deduped multi-path reads, got ${res.dedupCount}`);
  assert.ok(messages[2].content[0].result.includes("T".repeat(1000)), "Bundled TASKS.md must stay 100% intact across Stage A/B/C");
  assert.ok(messages[4].content[0].result.startsWith("[pruned:"));
  assert.ok(messages[6].content[0].result.startsWith("[pruned:"));
});

test("V4-T11: keeps latest 3 <=4KB mutation/verify outputs intact and turns older/>4KB failures or passes into structured receipts", () => {
  const messages = [{ role: "user", content: "نفذ المهام" }];
  const bigPass = { ok: true, applied: true, write_ok: true, rolled_back: false, files_modified: ["a.py"], files_created: [], verify_status: "passed", verify: { tests_passed: 54, exit_code: 0, summary: "Ran 54 tests OK " + "x".repeat(4500) } };
  const oldFail = { ok: false, applied: false, write_ok: false, rolled_back: true, files_modified: [], files_created: [], verify_status: "failed", syntax_errors: ["E1: bad indent"], verify: { exit_code: 1, summary: "SyntaxError at line 12" } };
  const recentPass = { ok: true, applied: true, write_ok: true, rolled_back: false, files_modified: ["memory/memory_cli.py"], files_created: [], verify_status: "passed", verify: { tests_passed: 54, exit_code: 0, summary: "Ran 54 tests OK" } };

  const payloads = [oldFail, bigPass, recentPass, recentPass, recentPass];
  payloads.forEach((pl, idx) => {
    const cid = `mut_${idx}`;
    messages.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: cid, toolName: "files_apply", input: { edits: [{ path: `f_${idx}.py` }] } }] });
    messages.push({ role: "tool", content: [{ type: "tool-result", toolCallId: cid, toolName: "files_apply", result: JSON.stringify(pl) + (idx === 0 ? " ".repeat(1000) : "") }] });
  });
  for (let k = 0; k < 4; k++) {
    messages.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `pad_${k}`, toolName: "read", input: { filePath: `pad_${k}.py` } }] });
    messages.push({ role: "tool", content: [{ type: "tool-result", toolCallId: `pad_${k}`, toolName: "read", result: "P".repeat(12000) }] });
  }

  pruneContextMessages({ messages }, { limitTokens: 12000 });
  const r0 = messages[2].content[0].result; // older rolled-back apply -> receipt preserving rolled_back=true & error!
  assert.ok(r0.startsWith("[receipt: ") && r0.length <= 700, `expected <=700c receipt, got: ${r0}`);
  assert.ok(r0.includes("rolled_back=true") && r0.includes("bad indent"), r0);

  const r1 = messages[4].content[0].result; // >4KB old apply -> receipt preserving applied=true & tests_passed=54!
  assert.ok(r1.startsWith("[receipt: ") && r1.length <= 700);
  assert.ok(r1.includes("applied=true") && r1.includes("tests_passed=54"), r1);

  const rLast = messages[10].content[0].result; // newest <=4KB mutation stays intact!
  assert.ok(!rLast.startsWith("[receipt:") && !rLast.startsWith("[pruned:"), "latest <=4KB mutation must stay full");
});

test("V4-T12 (guard_core + C2): structured TASKS.md parser excludes intro, code fences, acceptance criteria, and reads يدوي from status line only", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg_v4_12_"));
  try {
    const sampleMd = [
      "# UX Tasks",
      "## نتائج الفحص الأولي",
      "- [x] فحص الروابط",
      "- [ ] اعتماد المهام بعد استيفاء معايير القبول.",
      "## UX-001 — توحيد نقطة البداية",
      "**حالة التنفيذ:** نُفذت محليًا، ويتبقى اختبار الاستخدام البشري.",
      "- [ ] تنفيذ المهمة واعتمادها",
      "**معايير القبول:**",
      "- [ ] نجاح 4 من 5 مستخدمين",
      "## UX-002 — ملخص الحالة",
      "**حالة التنفيذ:** مكتملة.",
      "- [x] تنفيذ المهمة واعتمادها",
      "## UX-004 — تحسين CLI",
      "**حالة التنفيذ:** منفذة جزئياً.",
      "- [ ] تنفيذ المهمة واعتمادها",
      "## UX-010 — التنقل",
      "**حالة التنفيذ:** لم تبدأ.",
      "- [ ] تنفيذ المهمة واعتمادها",
      "**المشكلة المحتملة:** التنقل اليدوي صعب على المستخدم.",
      "```markdown",
      "- [ ] fake inside fence",
      "## UX-999 — مزيفة",
      "```",
      "# 4. ترتيب التنفيذ",
      "**ملخص:** إجراء اختبار الاستخدام البشري لاحقاً.",
    ].join("\n");
    fs.writeFileSync(path.join(tmpDir, "TASKS.md"), sampleMd, "utf8");
    const sum = parseTasksSummaryFromDisk(tmpDir);
    assert.equal(sum.doneCount, 1);
    assert.equal(sum.manualOrBlockedCount, 1);
    assert.equal(sum.openAutoCount, 2);
    assert.equal(sum.firstOpenTask, "UX-004 — تحسين CLI");

    // Also verify live UX-005 TASKS.md if present on local disk
    const realDir = "C:\\no-such-folder\\sample-project";
    if (fs.existsSync(path.join(realDir, "TASKS.md"))) {
      const realSum = parseTasksSummaryFromDisk(realDir);
      assert.equal(realSum.doneCount, 2);
      assert.equal(realSum.manualOrBlockedCount, 1);
      assert.equal(realSum.openAutoCount, 9);
      assert.ok(realSum.firstOpenTask.startsWith("UX-004"), realSum.firstOpenTask);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("V5-T8 (K2 + F1): large >=64K window keeps 4-chunk 878-line stories read intact, updates stub text, and exports PLUGIN_BUILD_ID", () => {
  assert.ok(typeof PLUGIN_BUILD_ID === "string" && PLUGIN_BUILD_ID.startsWith("v6."));
  const fp = "D:\\work\\مشروع-تجريبي-طويل-الاسم-للاختبار\\مشروع تجريبي بمسافات\\ملف القصة الأولى.md";
  if (fs.existsSync(fp)) {
    const lines = fs.readFileSync(fp, "utf8").split(/\r?\n/);
    const chunks = [[1, 202], [203, 502], [503, 786], [787, 878]];
    const messages = [
      { role: "system", content: "S".repeat(28_000) },
      { role: "user", content: "نظم لي سجل الشغل" },
    ];
    chunks.forEach(([a, b], idx) => {
      const out = lines.slice(a - 1, b).map((l, i) => `${a + i}: ${l}`).join("\n");
      messages.push({
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: `s_${idx}`, toolName: "read", args: { path: fp, offset: a, limit: b - a + 1 } }],
      });
      messages.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: `s_${idx}`, toolName: "read", result: out }],
      });
    });
    const res = pruneContextMessages({ messages }, { limitTokens: 88_000 });
    assert.equal(res.prunedCount, 0, "4-chunk 878-line file must stay intact at ~51% without triggering Stage B treadmill");
    assert.ok(!String(messages[3].content[0].result).startsWith(PRUNED_PREFIX), "Chunk 1 must not be pruned");
  }

  // When large window DOES exceed 65% (e.g., 7 big chunks), stub must NOT invite "re-read if needed"
  const heavy = [{ role: "user", content: "قراءة" }];
  for (let i = 1; i <= 7; i++) {
    heavy.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `h_${i}`, toolName: "read", args: { path: `D:/repo/f_${i}.md` } }] });
    heavy.push({ role: "tool", content: [{ type: "tool-result", toolCallId: `h_${i}`, toolName: "read", result: "H".repeat(42_000) }] });
  }
  const resHeavy = pruneContextMessages({ messages: heavy }, { limitTokens: 88_000 });
  assert.ok(resHeavy.prunedCount >= 1);
  const firstStub = String(heavy[2].content[0].result);
  assert.ok(firstStub.startsWith(PRUNED_PREFIX) && firstStub.includes("do NOT re-read"), firstStub);
  assert.ok(firstStub.includes("write section summaries to disk before reading later chunks"), firstStub);
  assert.ok(!firstStub.includes("re-read if needed"), firstStub);
});

test("handoff_helper triggers on overProtectedBudget (>limit), enforces cooldown & cap, skips children, and writes HANDOFF_LATEST.md only inside projects", () => {
  const stateMap = new Map();
  const overStats = { overProtectedBudget: true, beforeTokens: 501274, afterTokens: 180080, limitTokens: 111616 };

  // Child subagent skipped
  assert.equal(shouldTriggerHandoff({ sessionID: "ses_c", stats: overStats, isChild: true, stateMap, nowMs: 1000 }).trigger, false);
  // Within budget skipped
  assert.equal(shouldTriggerHandoff({ sessionID: "ses_p", stats: { overProtectedBudget: false, afterTokens: 50000, limitTokens: 111616 }, isChild: false, stateMap, nowMs: 1000 }).trigger, false);

  // Root over budget triggers
  const d1 = shouldTriggerHandoff({ sessionID: "ses_p", stats: overStats, isChild: false, stateMap, nowMs: 1000 });
  assert.equal(d1.trigger, true);
  assert.equal(d1.allowCompact, true);
  stateMap.set("ses_p", { lastAt: 1000, compacts: 1, handoffs: 1 });

  // Cooldown active blocks repeat
  assert.equal(shouldTriggerHandoff({ sessionID: "ses_p", stats: overStats, isChild: false, stateMap, nowMs: 60_000 }).reason, "cooldown_active");

  // After cooldown + 2 compacts reached: still emits handoff, disables autoCompact
  stateMap.set("ses_p", { lastAt: 1000, compacts: 2, handoffs: 2 });
  const d3 = shouldTriggerHandoff({ sessionID: "ses_p", stats: overStats, isChild: false, stateMap, nowMs: 400_000 });
  assert.equal(d3.trigger, true);
  assert.equal(d3.allowCompact, false);

  // Writes only when TASKS.md or سجل_الشغل exists
  const plainTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cg-plain-"));
  const projTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cg-proj-"));
  try {
    const md = buildHandoffMarkdown({
      sessionID: "ses_p",
      providerID: "my-provider",
      modelID: "gateway-deepseek-v4-flash",
      stats: overStats,
      tasksSummary: { exists: true, doneCount: 2, openAutoCount: 3, manualOrBlockedCount: 0, firstOpenTask: "T40a" },
      workspaceDir: projTmp,
    });
    assert.equal(writeHandoffFileIfProject(plainTmp, md), null);
    fs.writeFileSync(path.join(projTmp, "TASKS.md"), "- [ ] T40a\n", "utf8");
    const target = writeHandoffFileIfProject(projTmp, md);
    assert.ok(target && fs.existsSync(target));
    const saved = fs.readFileSync(target, "utf8");
    assert.match(saved, /501274.*180080.*111616/);
    assert.match(saved, /T40a/);
    assert.match(buildHandoffPinText({ handoffPath: target, stats: overStats }), new RegExp(HANDOFF_MARKER.replace(/[\[\]]/g, "\\$&")));
  } finally {
    fs.rmSync(plainTmp, { recursive: true, force: true });
    fs.rmSync(projTmp, { recursive: true, force: true });
  }
});

test("B1: application/pdf base64 data URI does not blow up token estimate and mixed PDF tool-results prune cleanly", () => {
  const hugePdfUri = "data:application/pdf;base64," + "A".repeat(4_428_000);
  const est = estimateTextTokens(hugePdfUri);
  assert.ok(est >= 1100 && est <= 1500, `Expected collapsed binary token estimate ~1200, got ${est}`);

  const filePartText = extractPartTextForEstimate({ type: "file", uri: hugePdfUri });
  assert.ok(estimateTextTokens(filePartText) <= 1500);

  const msgs = [
    { role: "system", content: "OpenCode system" },
    { role: "user", content: "اقرأ الملفات" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "pdf_old", toolName: "read", args: { filePath: "doc.pdf" } }] },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "pdf_old",
        toolName: "read",
        result: {
          type: "content",
          value: [
            { type: "text", text: "PDF read successfully: doc.pdf [application/pdf]" },
            { type: "file", uri: "data:application/pdf;base64," + "A".repeat(4000) },
          ],
        },
      }],
    },
  ];
  for (let i = 1; i <= 6; i++) {
    msgs.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `r_${i}`, toolName: "read", args: { filePath: `f_${i}.txt` } }] });
    msgs.push({ role: "tool", content: [{ type: "tool-result", toolCallId: `r_${i}`, toolName: "read", result: "B".repeat(45_000) }] });
  }
  const res = pruneContextMessages({ messages: msgs }, { limitTokens: 88_000 });
  assert.ok(res.prunedCount >= 1, "Expected Stage B to prune old mixed text+PDF tool-result");
  const firstItem = msgs[3].content[0].result?.value?.[0]?.text || "";
  assert.ok(firstItem.startsWith(PRUNED_PREFIX), `Expected stub prefix, got: ${firstItem.slice(0, 80)}`);
});

test("B3: resolveTasksPath, parseTasksSummaryFromDisk, and writeHandoffFileIfProject support 1-level subdir & [manual]/[blocked]", () => {
  const wrapTmp = fs.mkdtempSync(path.join(os.tmpdir(), "cg-wrap-"));
  try {
    const ignoredHidden = path.join(wrapTmp, ".hidden_sub");
    fs.mkdirSync(ignoredHidden, { recursive: true });
    fs.writeFileSync(path.join(ignoredHidden, "TASKS.md"), "- [ ] ignore me\n", "utf8");

    const subProj = path.join(wrapTmp, "التعليم والمتابعة");
    fs.mkdirSync(path.join(subProj, "سجل_الشغل"), { recursive: true });
    fs.writeFileSync(
      path.join(subProj, "TASKS.md"),
      "- [x] T01 done\n- [ ] T14 verify\n- [manual] Google Drive\n- [blocked] Wait owner\n",
      "utf8",
    );

    const foundPath = resolveTasksPath(wrapTmp);
    assert.equal(foundPath, path.join(subProj, "TASKS.md"));

    const summary = parseTasksSummaryFromDisk(wrapTmp);
    assert.equal(summary.exists, true);
    assert.equal(summary.doneCount, 1);
    assert.equal(summary.openAutoCount, 1);
    assert.equal(summary.manualOrBlockedCount, 2);
    assert.equal(summary.firstOpenTask, "T14 verify");

    const handoffTarget = writeHandoffFileIfProject(wrapTmp, "# Handoff from subdir\n");
    assert.equal(handoffTarget, path.join(subProj, "سجل_الشغل", "HANDOFF_LATEST.md"));
    assert.ok(fs.existsSync(handoffTarget));

    // Ambiguous 2 non-hidden subdirs with TASKS.md must fail closed (return null / exists:false)
    const secondProj = path.join(wrapTmp, "second_proj");
    fs.mkdirSync(secondProj, { recursive: true });
    fs.writeFileSync(path.join(secondProj, "TASKS.md"), "- [ ] T99\n", "utf8");
    assert.equal(resolveTasksPath(wrapTmp), null);
    assert.equal(parseTasksSummaryFromDisk(wrapTmp).exists, false);
  } finally {
    fs.rmSync(wrapTmp, { recursive: true, force: true });
  }
});

// early size guard for web tools. Parts use the shape OpenCode 2.6.6 sends: id / name / result.
function makeWebStep(calls) {
  return [
    { role: "assistant", content: calls.map((c) => ({ type: "tool-call", id: c.id, name: c.tool || "webfetch", input: c.input || { url: c.url } })) },
    ...calls.map((c) => ({
      role: "tool",
      content: [{ type: "tool-result", id: c.id, name: c.tool || "webfetch", result: c.result || { type: "text", value: c.text } }],
    })),
  ];
}
const webText = (messages, id) => messages.flatMap((m) => (m.role === "tool" ? m.content : [])).find((p) => p.id === id).result.value;
const page = (n, tag = "x") => `HEAD-${tag} ${"lorem ipsum ".repeat(Math.ceil(n / 12)).slice(0, n)} TAIL-${tag}`;

test("a big webfetch is cut to a head + tail excerpt at once, far below 35% of the window", () => {
  const messages = [{ role: "user", content: "go" }, ...makeWebStep([{ id: "w1", url: "https://example.com/a?b=1", text: page(50_000) }])];
  const stats = pruneContextMessages({ messages }, { limitTokens: 1_000_000 });
  const out = webText(messages, "w1");
  assert.ok(out.length <= WEB_OUTPUT_MAX_CHARS && out.length > WEB_OUTPUT_MAX_CHARS - 200, String(out.length));
  assert.match(out, /^\[truncated webfetch \(500\d\d chars\), head \+ tail only/);
  assert.ok(out.includes("[source: https://example.com/a?b=1]"));
  assert.ok(out.includes("HEAD-x") && out.endsWith("TAIL-x"));
  assert.deepEqual([stats.changed, stats.webCapCount, stats.prunedCount, stats.overProtectedBudget], [true, 1, 1, false]);
  assert.ok(stats.afterTokens < stats.beforeTokens / 3);
});

test("outputs up to the limit and other tools are not touched", () => {
  const exact = "y".repeat(WEB_OUTPUT_MAX_CHARS);
  const messages = [
    ...makeWebStep([{ id: "w1", url: "https://a.example", text: exact }]),
    ...makeWebStep([{ id: "s1", tool: "shell", input: { command: "type big" }, text: page(60_000) }, { id: "r1", tool: "read", input: { path: "a.md" }, text: page(60_000) }]),
  ];
  const before = JSON.stringify(messages);
  const stats = pruneContextMessages({ messages }, { limitTokens: 1_000_000 });
  assert.equal(JSON.stringify(messages), before);
  assert.deepEqual([stats.changed, stats.webCapCount], [false, 0]);
});

test("older webfetch steps shrink to 4K, the whole newest step keeps 12K", () => {
  const messages = [
    ...makeWebStep([{ id: "old1", url: "https://a.example/1", text: page(30_000, "1") }, { id: "old2", url: "https://a.example/2", text: page(9_000, "2") }]),
    ...makeWebStep([{ id: "small", url: "https://a.example/s", text: page(3_000, "s") }]),
    ...makeWebStep([{ id: "new1", url: "https://a.example/3", text: page(40_000, "3") }, { id: "new2", url: "https://a.example/4", text: page(40_000, "4") }]),
    ...makeWebStep([{ id: "later", tool: "read", input: { path: "a.md" }, text: "later tool" }]),
  ];
  pruneContextMessages({ messages }, { limitTokens: 1_000_000 });
  for (const id of ["old1", "old2"]) assert.ok(webText(messages, id).length <= WEB_FETCH_OLDER_MAX_CHARS, id);
  assert.equal(webText(messages, "small"), page(3_000, "s"));
  for (const id of ["new1", "new2"]) {
    const n = webText(messages, id).length;
    assert.ok(n > WEB_FETCH_OLDER_MAX_CHARS && n <= WEB_OUTPUT_MAX_CHARS, `${id}=${n}`);
  }
  assert.ok(webText(messages, "old1").includes("https://a.example/1"));
});

test("websearch is capped at 12K with its query and does not age webfetch", () => {
  const messages = [
    ...makeWebStep([{ id: "f", url: "https://a.example", text: page(20_000) }]),
    ...makeWebStep([{ id: "q1", tool: "websearch", input: { query: "opencode retry hook" }, text: page(25_000) }]),
    ...makeWebStep([{ id: "q2", tool: "websearch", input: { query: "second" }, text: page(25_000) }]),
  ];
  pruneContextMessages({ messages }, { limitTokens: 1_000_000 });
  assert.ok(webText(messages, "q1").includes("[source: opencode retry hook]"));
  for (const id of ["f", "q1", "q2"]) {
    const n = webText(messages, id).length;
    assert.ok(n > 11_000 && n <= WEB_OUTPUT_MAX_CHARS, `${id}=${n}`);
  }
});

test("OpenCode's saved-file line survives, in the real two-part result shape", () => {
  const saved = "[showing lines 1-1 of 1 (last line cut); full output saved to C:\\Users\\U\\.local\\share\\opencode\\tool-output\\tool_1]";
  const messages = makeWebStep([{ id: "w", url: "https://a.example", result: { type: "content", value: [{ type: "text", text: page(51_200) }, { type: "text", text: saved }] } }]);
  const part = messages[1].content[0];
  pruneContextMessages({ messages }, { limitTokens: 1_000_000 });
  assert.equal(part.result.value.length, 1);
  assert.ok(part.result.value[0].text.endsWith(saved));
  assert.match(part.result.value[0].text, /read it with offset\/limit/);
});

test("fetched images stay whole, emoji are not cut in half, and a second pass changes nothing", () => {
  const image = { type: "content", value: [{ type: "text", text: "logo" }, { type: "image", uri: "data:image/png;base64," + "A".repeat(40_000) }] };
  const messages = [
    ...makeWebStep([{ id: "img", url: "https://a.example/logo.png", result: structuredClone(image) }]),
    ...makeWebStep([{ id: "e", url: "https://a.example", text: "😀".repeat(20_000) }, { id: "e2", url: "https://a.example", text: "a" + "😀".repeat(20_000) }]),
  ];
  pruneContextMessages({ messages }, { limitTokens: 1_000_000 });
  assert.deepEqual(messages[1].content[0].result, image);
  for (const id of ["e", "e2"]) assert.ok(webText(messages, id).isWellFormed(), id);
  const once = JSON.stringify(messages);
  assert.equal(pruneContextMessages({ messages }, { limitTokens: 1_000_000 }).webCapCount, 0);
  assert.equal(JSON.stringify(messages), once);
});

test("the AI SDK shape (toolCallId / toolName / output) and missing names are supported too", () => {
  for (const names of [{ toolName: "webfetch" }, {}]) {
    const messages = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "webfetch", args: { url: "https://a.example/sdk" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", ...names, output: { type: "text", value: page(30_000) } }] },
    ];
    assert.equal(pruneContextMessages({ messages }, { limitTokens: 1_000_000 }).webCapCount, 1);
    assert.ok(messages[1].content[0].output.value.includes("https://a.example/sdk"));
  }
});

test("ten 50K pages in one worker stay far below the size that failed before", () => {
  const messages = Array.from({ length: 10 }, (_, i) => makeWebStep([{ id: `p${i}`, url: `https://a.example/${i}`, text: page(50_000) }])).flat();
  const stats = pruneContextMessages({ messages }, { limitTokens: 96_000 });
  assert.equal(stats.webCapCount, 10);
  assert.ok(JSON.stringify(messages).length < 55_000);
});

test("the ratio stages still run after the web guard", () => {
  const messages = [
    ...makeWebStep([{ id: "w", url: "https://a.example", text: page(50_000) }]),
    ...makeToolReadPair("r1", "a.py", "A".repeat(30_000)),
    ...makeToolReadPair("r2", "a.py", "A".repeat(30_000)),
    ...Array.from({ length: 5 }, (_, i) => makeToolReadPair(`t${i}`, `t${i}.py`, "short")).flat(),
  ];
  const stats = pruneContextMessages({ messages }, { limitTokens: 24_000 });
  assert.equal(stats.webCapCount, 1);
  assert.ok(stats.dedupCount >= 1);
  assert.ok(stats.afterTokens < 24_000);
});

// the ratio stages must link results to calls in the shape OpenCode 2.6.6 sends.
// Before this fix the live dedupCount was 0 in 2193 logged checks and TASKS.md reads were pruned like any other output.
function toLiveShape(messages) {
  return messages.map((m) => (Array.isArray(m.content)
    ? {
        ...m,
        content: m.content.map((p) => {
          if (p.type !== "tool-call" && p.type !== "tool-result") return p;
          const { toolCallId, toolName, args, ...rest } = p;
          return { ...rest, id: toolCallId, name: toolName, ...(args ? { input: args } : {}) };
        }),
      }
    : m));
}
const liveText = (messages, id) => messages.flatMap((m) => (m.role === "tool" ? m.content : [])).find((p) => p.id === id).result.value;
const fillerReads = (n) => Array.from({ length: n }, (_, i) => makeToolReadPair(`tail${i}`, `D:\\proj\\tail${i}.py`, "short")).flat();

test("round 2: live id/name shape dedups repeated reads and keeps the newest copy and other ranges", () => {
  const body = "A".repeat(20_000);
  const messages = toLiveShape([
    ...makeToolReadPair("r1", "D:\\proj\\app.py", body, { offset: 1, limit: 100 }),
    ...makeToolReadPair("other", "D:\\proj\\app.py", "B".repeat(20_000), { offset: 101, limit: 100 }),
    ...makeToolReadPair("r2", "D:/proj/APP.py", body, { offset: 1, limit: 100 }),
    ...fillerReads(5),
  ]);
  const stats = pruneContextMessages({ messages }, { limitTokens: 40_000 });
  assert.equal(stats.dedupCount, 1);
  assert.equal(stats.prunedCount, 0);
  assert.match(liveText(messages, "r1"), /^\[pruned: earlier read of proj\/app\.py \(20000 chars\) — newer read exists/);
  assert.equal(liveText(messages, "r2"), body);
  assert.equal(liveText(messages, "other"), "B".repeat(20_000));
  // Every result still answers its own call.
  const calls = messages.filter((m) => m.role === "assistant").flatMap((m) => m.content.map((p) => p.id));
  const results = messages.filter((m) => m.role === "tool").flatMap((m) => m.content.map((p) => p.id));
  assert.deepEqual(results, calls);
});

test("round 2: live shape protects TASKS.md in every stage while the rest is pruned", () => {
  const tasks = "- [ ] مهمة مفتوحة\n".repeat(500);
  const messages = toLiveShape([
    ...makeToolReadPair("tasks", "D:\\proj\\TASKS.md", tasks),
    ...Array.from({ length: 8 }, (_, i) => makeToolReadPair(`big${i}`, `D:\\proj\\big${i}.py`, "C".repeat(20_000))).flat(),
    ...fillerReads(5),
  ]);
  const stats = pruneContextMessages({ messages }, { limitTokens: 24_000 });
  assert.ok(stats.prunedCount >= 5);
  assert.equal(liveText(messages, "tasks"), tasks);
});

test("round 2: live shape drops a read made stale by a later edit and names real tools in stubs", () => {
  const messages = toLiveShape([
    ...makeToolReadPair("stale", "D:\\proj\\a.py", "A".repeat(20_000)),
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "e1", toolName: "edit", args: { path: "D:\\proj\\a.py", oldString: "x", newString: "y" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "e1", toolName: "edit", result: { type: "text", value: "ok" } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "sh", toolName: "shell", args: { command: "npm test" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "sh", toolName: "shell", result: { type: "text", value: "log ".repeat(20_000) } }] },
    ...fillerReads(5),
  ]);
  const stats = pruneContextMessages({ messages }, { limitTokens: 24_000 });
  assert.equal(stats.dedupCount, 1);
  assert.match(liveText(messages, "stale"), /file edited later/);
  assert.match(liveText(messages, "sh"), /^\[pruned: shell npm test/);
});

test("round 2: both shapes give the same result", () => {
  const build = () => [
    ...makeToolReadPair("tasks", "D:\\proj\\TASKS.md", "- [ ] t\n".repeat(400)),
    ...Array.from({ length: 4 }, (_, i) => makeToolReadPair(`d${i}`, "D:\\proj\\same.py", "S".repeat(9_000))).flat(),
    ...Array.from({ length: 4 }, (_, i) => makeToolReadPair(`b${i}`, `D:\\proj\\b${i}.py`, "B".repeat(12_000))).flat(),
    ...fillerReads(3),
  ];
  const sdk = build();
  const live = toLiveShape(build());
  const a = pruneContextMessages({ messages: sdk }, { limitTokens: 24_000 });
  const b = pruneContextMessages({ messages: live }, { limitTokens: 24_000 });
  assert.ok(a.dedupCount > 0);
  assert.deepEqual([b.dedupCount, b.prunedCount], [a.dedupCount, a.prunedCount]);
  assert.deepEqual(live, toLiveShape(sdk));
});
