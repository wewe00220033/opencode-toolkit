import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_BUILD_ID,
  PLUGIN_ID,
  computeWorkspaceFingerprint,
  evaluateIdleDecision,
  evaluatePartialCutoffResume,
  buildPartialResumePrompt,
  isAuthorizedForTaskLoop,
  parseTasksLedger,
  readTasksFile,
  recordCompactionEvent,
  resolveProjectDirForTasks,
  resolveTasksPath,
} from "./loop_core.mjs";

function makeMsgs({
  userText = "نفذ كل المهام اللي في TASKS.md للأخر",
  userId = "u1",
  assistantText = "خلصت المهمة الأولى تحب أكمل؟",
  assistantId = "a1",
  syntheticRounds = 0,
  finalCards = 0,
  assistantError = null,
  hasTools = false,
} = {}) {
  const msgs = [
    { id: userId, type: "user", content: [{ type: "text", text: userText }] },
  ];
  for (let i = 1; i <= syntheticRounds; i++) {
    msgs.push({
      id: `s${i}`,
      type: "synthetic",
      metadata: { source: PLUGIN_ID, kind: "continue", round: i },
      content: [{ type: "text", text: "continue" }],
    });
  }
  for (let i = 1; i <= finalCards; i++) {
    msgs.push({
      id: `fc${i}`,
      type: "synthetic",
      metadata: { source: PLUGIN_ID, kind: "final_card" },
      content: [{ type: "text", text: "card" }],
    });
  }
  msgs.push({
    id: assistantId,
    type: "assistant",
    error: assistantError,
    content: hasTools
      ? [{ type: "tool", name: "read" }]
      : [{ type: "text", text: assistantText }],
  });
  return msgs;
}

test("parseTasksLedger separates done, automatable open, and manual/blocked tasks", () => {
  const l = parseTasksLedger([
    "<!-- loop: on -->",
    "- [x] Task 1",
    "- [ ] Task 2 run tests",
    "- [ ] Task 3 [manual] check UI",
    "- [ ] Task 4 BLOCKED on key",
  ].join("\n"));
  assert.equal(l.loopMarker, "on");
  assert.equal(l.doneCount, 1);
  assert.deepEqual(l.openAutomatable, ["Task 2 run tests"]);
  assert.equal(l.manualOrBlockedCount, 2);
});

test("security & consent: untrusted repo <!-- loop: on --> NEVER auto-executes passive questions or chat-only turns", () => {
  const ledger = "<!-- loop: on -->\n- [ ] Build feature X\n";
  for (const q of [
    "اشرحلي المشروع ده بيعمل إيه",
    "سؤال بس ما تعدلش حاجة: نفذ إزاي؟",
    "Explain TASKS.md without modifying anything",
    "just a question: did you finish?",
  ]) {
    const res = evaluateIdleDecision({
      session: {},
      messages: makeMsgs({ userText: q }),
      ledgerText: ledger,
    });
    assert.equal(res.action, "skip", `Expected skip for: ${q}`);
    assert.equal(res.reason, "not_authorized_task_run");
  }
  // Arabic words containing "قف" as substring (موقف/سقف/توقفات) must NOT falsely disarm an explicit run request
  const keepArmed = evaluateIdleDecision({
    session: {},
    messages: makeMsgs({ userText: "نفذ المهام اللي في TASKS.md وظبط سقف القراءة وموقف المشروع" }),
    ledgerText: ledger,
  });
  assert.equal(keepArmed.action, "continue");
});

test("loop arms cleanly for Baladi full-task execution request across ANY provider and stops when done", () => {
  const openLedger = "- [x] Done 1\n- [ ] Next task 2\n- [ ] Human [manual] check\n";
  const cont = evaluateIdleDecision({
    session: { model: { providerID: "brand_new_provider", id: "new-model" } },
    messages: makeMsgs(),
    ledgerText: openLedger,
    workspaceFingerprint: "fp1",
  });
  assert.equal(cont.action, "continue");
  assert.equal(cont.nextTask, "Next task 2");
  assert.equal(cont.round, 1);

  const doneLedger = "- [x] Done 1\n- [x] Next task 2\n- [ ] Human [manual] check\n";
  // After >=1 continuation with no progress card -> emit single final_card nudge
  const cardRes = evaluateIdleDecision({
    session: {},
    messages: makeMsgs({ syntheticRounds: 1, assistantText: "تم تنفيذ المهمة الثانية." }),
    ledgerText: doneLedger,
  });
  assert.equal(cardRes.action, "final_card");

  // Once card nudge already sent (or card present) -> skip cleanly
  const doneAfterCard = evaluateIdleDecision({
    session: {},
    messages: makeMsgs({ syntheticRounds: 1, finalCards: 1, assistantText: "تم تنفيذ المهمة الثانية." }),
    ledgerText: doneLedger,
  });
  assert.equal(doneAfterCard.action, "skip");
  assert.equal(doneAfterCard.reason, "all_tasks_done");
});

test("circuit breakers: stops on child session, provider error, abort, failed event, BLOCKED, no-progress, stuck task, repeated error, and 3 compactions", () => {
  const ledger = "<!-- loop: on -->\n- [ ] Failing task\n";

  assert.equal(
    evaluateIdleDecision({ session: { parentID: "p1" }, messages: makeMsgs(), ledgerText: ledger }).reason,
    "child_session",
  );
  assert.equal(
    evaluateIdleDecision({ session: {}, messages: makeMsgs({ assistantError: { message: "429" } }), ledgerText: ledger }).reason,
    "assistant_error",
  );
  assert.equal(
    evaluateIdleDecision({
      session: {},
      messages: makeMsgs(),
      ledgerText: ledger,
      sessionState: { lastRealUserMsgId: "u1", abortedAtGen: true },
    }).reason,
    "user_aborted",
  );
  assert.equal(
    evaluateIdleDecision({
      session: {},
      messages: makeMsgs(),
      ledgerText: ledger,
      sessionState: { lastRealUserMsgId: "u1", failedAtGen: true },
    }).reason,
    "execution_failed",
  );
  assert.equal(
    evaluateIdleDecision({
      session: {},
      messages: makeMsgs({ assistantText: "BLOCKED: missing API key" }),
      ledgerText: ledger,
    }).reason,
    "assistant_reported_blocked",
  );

  // No-progress breaker (2 unchanged fingerprint checks)
  const noProg = evaluateIdleDecision({
    session: {},
    messages: makeMsgs({ syntheticRounds: 1 }),
    ledgerText: ledger,
    workspaceFingerprint: "same_fp",
    sessionState: { lastRealUserMsgId: "u1", lastFingerprint: "same_fp", noProgressTicks: 1 },
  });
  assert.equal(noProg.action, "notice_stop");
  assert.equal(noProg.reason, "no_progress");

  // Same-task stuck (>5 rounds default per task even with noise edits)
  const stuck = evaluateIdleDecision({
    session: {},
    messages: makeMsgs({ syntheticRounds: 5 }),
    ledgerText: ledger,
    workspaceFingerprint: "changed_fp",
    sessionState: { lastRealUserMsgId: "u1", lastFingerprint: "old_fp", lastFirstOpenTask: "Failing task", sameTaskTicks: 5 },
  });
  assert.equal(stuck.action, "notice_stop");
  assert.equal(stuck.reason, "same_task_stuck");

  // Repeated error signature (2x)
  const repErr = evaluateIdleDecision({
    session: {},
    messages: makeMsgs({ assistantText: "Error: ENOENT missing file config.json" }),
    ledgerText: ledger,
    workspaceFingerprint: "changed_fp",
    sessionState: { lastRealUserMsgId: "u1", lastErrorSig: "error: enoent missing file config.json", errorTicks: 1 },
  });
  assert.equal(repErr.action, "notice_stop");
  assert.equal(repErr.reason, "repeated_error");

  // Compaction breaker (3 compactions)
  const cmpBreak = evaluateIdleDecision({
    session: {},
    messages: makeMsgs(),
    ledgerText: ledger,
    sessionState: { lastRealUserMsgId: "u1", compactions: 3 },
  });
  assert.equal(cmpBreak.action, "notice_stop");
  assert.equal(cmpBreak.reason, "compaction_breaker");
});

test("computeWorkspaceFingerprint detects edits inside non-git folders immediately", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "task-loop-fp-"));
  try {
    const ledger = "- [ ] A\n";
    const f1 = path.join(tmp, "app.js");
    fs.writeFileSync(f1, "console.log(1);\n", "utf8");
    const fp1 = computeWorkspaceFingerprint(tmp, ledger);

    fs.writeFileSync(f1, "console.log(1234567);\n", "utf8");
    const fp2 = computeWorkspaceFingerprint(tmp, ledger);
    assert.notEqual(fp1, fp2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test("T10: index.js subscribes to v2.6.0 compaction/interrupt events and deduplicates ended+compacted pair", () => {
  const indexPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
  const src = fs.readFileSync(indexPath, "utf8");
  for (const evName of [
    "session.execution.failed",
    "session.execution.interrupted",
    "session.interrupted",
    "session.aborted",
    "session.compaction.ended",
    "session.compacted",
    "form.created",
  ]) {
    assert.ok(src.includes(`"${evName}"`), `expected index.js EVENT_TYPES to include ${evName}`);
  }
  assert.ok(src.includes('ev?.type === "session.execution.interrupted"'), "execution.interrupted must trip abortedAtGen");

  const st = { compactions: 0, lastCompactionTs: 0, lastCompactionEvId: "" };
  assert.equal(recordCompactionEvent(st, { id: "c1_end" }, 1000), true);
  assert.equal(st.compactions, 1);
  // session.compacted arrives 100ms later for same compaction -> deduplicated
  assert.equal(recordCompactionEvent(st, { id: "c1_compacted" }, 1100), false);
  assert.equal(st.compactions, 1);
  // Separate compaction >= 2000ms later increments normally
  assert.equal(recordCompactionEvent(st, { id: "c2_end" }, 4500), true);
  assert.equal(st.compactions, 2);
});

test("T10b: post-compaction slice without user turn resumes when armed and stops cleanly at compaction breaker", () => {
  const ledgerText = "# TASKS\n- [x] T1\n- [ ] T2 finish wire check\n";
  const compactedMsgs = [
    { id: "a_cmp_1", type: "assistant", content: [{ type: "text", text: "ملخص الضغط: اكتملت T1." }] },
  ];

  // Unarmed session with no user turns skips safely
  const unarmed = evaluateIdleDecision({
    session: { id: "s_cmp" },
    messages: compactedMsgs,
    ledgerText,
    sessionState: { authorizedForTaskLoop: false },
  });
  assert.equal(unarmed.action, "skip");
  assert.equal(unarmed.reason, "no_user_turn");

  // Armed session resumes post-compaction with compactions=1 (<3)
  const resumed = evaluateIdleDecision({
    session: { id: "s_cmp" },
    messages: compactedMsgs,
    ledgerText,
    sessionState: {
      authorizedForTaskLoop: true,
      lastRealUserMsgId: "u_before_compact",
      preferArabic: true,
      compactions: 1,
    },
  });
  assert.equal(resumed.action, "continue");
  assert.equal(resumed.reason, "open_tasks_remain");
  assert.equal(resumed.preferArabic, true);
  assert.equal(resumed.lastRealUserMsgId, "u_before_compact");

  // Compaction breaker stops at compactions=3
  const capped = evaluateIdleDecision({
    session: { id: "s_cmp" },
    messages: compactedMsgs,
    ledgerText,
    sessionState: {
      authorizedForTaskLoop: true,
      lastRealUserMsgId: "u_before_compact",
      compactions: 3,
    },
  });
  assert.equal(capped.action, "notice_stop");
  assert.equal(capped.reason, "compaction_breaker");
});

test("T14: authoring-only task/ledger prompts do not arm task-loop without an explicit execution verb", () => {
  const armedLedger = parseTasksLedger("<!-- loop: on -->\n# TASKS\n- [ ] item 1\n");
  const plainLedger = parseTasksLedger("# TASKS\n- [ ] item 1\n");

  for (const ledger of [armedLedger, plainLedger]) {
    assert.equal(isAuthorizedForTaskLoop("اعمل تاسكات", ledger), false);
    assert.equal(isAuthorizedForTaskLoop("اكتب ملف مهام للمشروع", ledger), false);
    assert.equal(isAuthorizedForTaskLoop("create TASKS.md with initial steps", ledger), false);

    assert.equal(isAuthorizedForTaskLoop("نفذ كل التاسكات", ledger), true);
    assert.equal(isAuthorizedForTaskLoop("create TASKS.md and execute all tasks", ledger), true);
    assert.equal(isAuthorizedForTaskLoop("implement all tasks in TASKS.md", ledger), true);
  }
});


test("V4-T7: task-loop stops safely on raw ^\\[البروكسي]: notice without marking tasks done", () => {
  const d = evaluateIdleDecision({
    session: { id: "s_proxy_notice" },
    messages: [
      { id: "u1", type: "user", content: [{ type: "text", text: "نفذ كل المهام في TASKS.md" }] },
      {
        id: "a1",
        type: "assistant",
        content: [{ type: "text", text: "[البروكسي]: [stop_reason=proxy_refusal] تعذّر استكمال الطلب تلقائياً." }],
      },
    ],
    ledgerText: "# TASKS\n- [ ] T1 open work\n",
  });
  assert.equal(d.action, "skip");
  assert.equal(d.reason, "proxy_terminal_notice");
});

test("V4-T12 (loop_core + C2): structured TASKS.md parser excludes intro, code fences, single-heading acceptance criteria, and reads يدوي from status line only", () => {
  // 1) Flat single-heading file with Acceptance Criteria must exclude acceptance checkboxes
  const flatAcc = parseTasksLedger([
    "# Solo Tasks",
    "- [ ] Impl task A",
    "**Acceptance Criteria:**",
    "- [ ] Human verifies click behavior",
  ].join("\n"));
  assert.equal(flatAcc.openAutomatable.length, 1);
  assert.equal(flatAcc.firstOpenTask, "Impl task A");

  // 2) Structured fixture with C2 manual-word-in-description test
  const structured = parseTasksLedger([
    "## نتائج الفحص الأولي",
    "- [ ] اعتماد المهام بعد استيفاء معايير القبول.",
    "## UX-001 — البداية",
    "**حالة التنفيذ:** يتبقى اختبار الاستخدام البشري.",
    "- [ ] تنفيذ المهمة واعتمادها",
    "## UX-002 — الحالة",
    "- [x] تنفيذ المهمة واعتمادها",
    "## UX-004 — الأوامر",
    "**حالة التنفيذ:** مفتوحة.",
    "- [ ] تنفيذ المهمة واعتمادها",
    "**معايير القبول:**",
    "- [ ] نجاح كل المستخدمين",
    "## UX-010 — الفهرسة",
    "**حالة التنفيذ:** مفتوحة.",
    "- [ ] تنفيذ المهمة واعتمادها",
    "**المشكلة المحتملة:** التنقل اليدوي بطيء.",
    "# 4. ترتيب التنفيذ",
    "إجراء اختبار الاستخدام البشري.",
  ].join("\n"));
  assert.equal(structured.doneCount, 1);
  assert.equal(structured.manualOrBlockedCount, 1);
  assert.deepEqual(structured.openAutomatable, ["UX-004 — الأوامر", "UX-010 — الفهرسة"]);

  // 3) Pinned real UX-005 TASKS.md check (when present)
  const realTasksPath = "C:\\no-such-folder\\sample-project\\TASKS.md";
  if (fs.existsSync(realTasksPath)) {
    const ledger = parseTasksLedger(fs.readFileSync(realTasksPath, "utf8"));
    assert.equal(ledger.doneCount, 2);
    assert.equal(ledger.manualOrBlockedCount, 1);
    assert.equal(ledger.openAutomatable.length, 9);
    assert.ok(ledger.firstOpenTask.startsWith("UX-004"), ledger.firstOpenTask);
  }
});

test("V5-T9 (K3 footer + F1): stops safely on last-line [البروكسي]: [stop_reason=...], ignores mid-body quotes, and exports PLUGIN_BUILD_ID", () => {
  assert.ok(typeof PLUGIN_BUILD_ID === "string" && PLUGIN_BUILD_ID.startsWith("v6."));
  const ledgerText = "# TASKS\n- [ ] T1 open work\n";

  // 1) K3 footer on last non-empty line must stop task-loop cleanly
  const k3FooterReply = "محتوى تنظيمي كامل...\n\n---\n[البروكسي]: [stop_reason=unsaved_substantive_reply] الرد ده محتوى حقيقي، بس اتكتب في الشات بس.";
  const dStop = evaluateIdleDecision({
    session: { id: "s_k3_footer" },
    messages: [
      { id: "u1", type: "user", content: [{ type: "text", text: "نفذ كل المهام في TASKS.md" }] },
      { id: "a1", type: "assistant", content: [{ type: "text", text: k3FooterReply }] },
    ],
    ledgerText,
  });
  assert.equal(dStop.action, "skip");
  assert.equal(dStop.reason, "proxy_terminal_notice");

  // 2) Fable negative control: quoted marker inside middle of body must NOT stop task-loop
  const quotedMidBody = "شرحت السطر:\n[البروكسي]: [stop_reason=proxy_refusal]\nوالآن سأنتقل للخطوة التالية.";
  const dCont = evaluateIdleDecision({
    session: { id: "s_mid_quote" },
    messages: [
      { id: "u1", type: "user", content: [{ type: "text", text: "نفذ كل المهام في TASKS.md" }] },
      { id: "a1", type: "assistant", content: [{ type: "text", text: quotedMidBody }] },
    ],
    ledgerText,
  });
  assert.equal(dCont.action, "continue");
});

test("T-POL-STOP (K8 + Fable): task-loop stops immediately on multi-line _policy_block_response with zero continuations", () => {
  const ledgerText = "# TASKS\n- [ ] T1 open work\n";
  const policyNotice = [
    "[البروكسي]: [stop_reason=content_policy_blocked] المزوّد رفض الطلب ده بفلتر المحتوى بتاعه (usage policy). السبب غالباً نص موجود جوه المحادثة نفسها.",
    "- ما تعيدش إرسال نفس الطلب في نفس المحادثة.",
    "آخر مخرجات أدوات موجودة في السياق:",
    "- read path=قصص.md offset=701 limit=178",
    "طلب جاهز لبدء محادثة جديدة بأمان:",
    "اقرأ الملف قصص.md على أجزاء وتخطَّ الجزء الحساس ثم اكتب ملخص كل جزء في سجل_الشغل.",
  ].join("\n");
  const dPol = evaluateIdleDecision({
    session: { id: "s_policy_stop" },
    messages: [
      { id: "u1", type: "user", content: [{ type: "text", text: "نفذ كل المهام في TASKS.md" }] },
      { id: "a1", type: "assistant", content: [{ type: "text", text: policyNotice }] },
    ],
    ledgerText,
  });
  assert.equal(dPol.action, "skip");
  assert.equal(dPol.reason, "proxy_terminal_notice");
});

test("per-task round cap scales total budget dynamically (e.g. 10 tasks * 5 = 50 rounds) and respects ledger/prompt overrides", () => {
  const tenTasks = Array.from({ length: 10 }, (_, i) => `- [ ] T${i + 1} step`).join("\n");
  const d10 = evaluateIdleDecision({
    session: { id: "s_10t" },
    messages: makeMsgs({ userText: "نفذ كل المهام في TASKS.md للأخر" }),
    ledgerText: tenTasks,
    workspaceFingerprint: "fp_10t",
  });
  assert.equal(d10.action, "continue");
  assert.equal(d10.sameTaskLimit, 5);
  assert.equal(d10.maxContinuations, 50);

  const customLedger = "<!-- rounds_per_task: 4 -->\n- [ ] T1 step\n";
  const dCustom = evaluateIdleDecision({
    session: { id: "s_c4" },
    messages: makeMsgs({ userText: "نفذ TASKS.md" }),
    ledgerText: customLedger,
    workspaceFingerprint: "fp_c4",
  });
  assert.equal(dCustom.sameTaskLimit, 4);

  const dPrompt = evaluateIdleDecision({
    session: { id: "s_p3" },
    messages: makeMsgs({ userText: "نفذ TASKS.md كل مهمة بـ 3 جولات فقط" }),
    ledgerText: "- [ ] T1 step\n",
    workspaceFingerprint: "fp_p3",
  });
  assert.equal(dPrompt.sameTaskLimit, 3);

  for (const [phrase, expected] of [
    ["نفذ TASKS.md وخلي لكل مهمة جولة واحدة", 1],
    ["نفذ TASKS.md وخلي لكل مهمة جولتين", 2],
    ["نفذ TASKS.md خلي لكل مهمة عشرة", 10],
    ["نفذ TASKS.md وحد الجولات 8", 8],
  ]) {
    const dWord = evaluateIdleDecision({
      session: { id: `s_w_${expected}` },
      messages: makeMsgs({ userText: phrase }),
      ledgerText: "- [ ] T1 step\n",
      workspaceFingerprint: `fp_w_${expected}`,
    });
    assert.equal(dWord.sameTaskLimit, expected, `Failed phrase: ${phrase}`);
  }
});

test("v6.7: PARTIAL_STREAM_CUTOFF triggers bounded auto-resume (max 3) and deduplicates handled messages", () => {
  const cutoffMsg = {
    id: "a_cut_1",
    type: "assistant",
    content: [{ type: "text", text: "شرح مفصل...\n\n[⚠️ PARTIAL_STREAM_CUTOFF: stream_idle_timeout — تم حفظ 520 حرف من الرد قبل الانقطاع. كمّل من آخر جملة فقط بدون إعادة ما سبق.]" }],
  };
  const handled = new Set();
  const d1 = evaluatePartialCutoffResume({
    messages: [{ id: "u1", type: "user", content: [{ type: "text", text: "اكتب التقرير الكامل" }] }, cutoffMsg],
    handledMsgIds: handled,
  });
  assert.equal(d1.action, "resume_partial");
  assert.equal(d1.round, 1);
  assert.equal(d1.preferArabic, true);
  assert.match(buildPartialResumePrompt(d1), /آخر نقطة استئناف/);

  handled.add("a_cut_1");
  const dDup = evaluatePartialCutoffResume({
    messages: [{ id: "u1", type: "user", content: [{ type: "text", text: "اكتب التقرير الكامل" }] }, cutoffMsg],
    handledMsgIds: handled,
  });
  assert.equal(dDup.action, "skip");
  assert.equal(dDup.reason, "duplicate_msg");

  // Cap at 3 consecutive partial resumes
  const dCap = evaluatePartialCutoffResume({
    messages: [
      { id: "u1", type: "user", content: [{ type: "text", text: "اكتب التقرير الكامل" }] },
      { id: "s1", type: "synthetic", metadata: { source: "universal-task-loop", kind: "partial_resume" } },
      { id: "s2", type: "synthetic", metadata: { source: "universal-task-loop", kind: "partial_resume" } },
      { id: "s3", type: "synthetic", metadata: { source: "universal-task-loop", kind: "partial_resume" } },
      { ...cutoffMsg, id: "a_cut_4" },
    ],
  });
    assert.equal(dCap.action, "skip");
  assert.equal(dCap.reason, "partial_resume_cap");
});

test("B3: task-loop resolveTasksPath, readTasksFile, and [manual]/[blocked] parsing work for 1-level subdirs", () => {
  const wrapTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tl-wrap-"));
  try {
    const subProj = path.join(wrapTmp, "مشروع_فرعي");
    fs.mkdirSync(subProj, { recursive: true });
    fs.writeFileSync(
      path.join(subProj, "TASKS.md"),
      "- [x] T01 done\n- [ ] T14 Verify original edition\n- [manual] Drive update\n- [blocked] Blocked item\n",
      "utf8",
    );
    assert.equal(resolveTasksPath(wrapTmp), path.join(subProj, "TASKS.md"));
    assert.equal(resolveProjectDirForTasks(wrapTmp), subProj);
    const txt = readTasksFile(wrapTmp);
    assert.ok(txt && txt.includes("T14"));
    const parsed = parseTasksLedger(txt);
    assert.equal(parsed.doneCount, 1);
    assert.equal(parsed.openAutomatable.length, 1);
    assert.equal(parsed.manualOrBlockedCount, 2);
  } finally {
    fs.rmSync(wrapTmp, { recursive: true, force: true });
  }
});
