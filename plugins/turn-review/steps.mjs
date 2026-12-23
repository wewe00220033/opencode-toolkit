// الخطوات الإجبارية: أي موديل، قوي أو ضعيف، لازم يكتب خطوات الرد قبل ما يعدّل ملفات.
// OpenCode شال الكلام اللي كان بيطلب من الموديل يكتب خطواته (issue 59259)، فمعظم الموديلات بتنساها. هنا تلات طبقات، كلها بالطريق الرسمي:
//   1. سطر ثابت في تعليمات الموديل.  2. أول تعديل من غير خطوات بيترفض برسالة تقوله يعمل إيه.  3. تذكير واحد لو خلّص شغل ونسي يقفل خطواته.
// ولو الموديل فضل معاند، شغله بيكمّل عادي والواجهة بتكتب الخطوات من اللي عمله فعلاً.
// فكرة الرفض لحد ما الخطوات تتكتب من opencode-task-driver (MIT, Kyle Baker)، والتذكير من opencode-todo-enforcer (MIT, vasilvestre).
import logic from "./gui/logic.js";
const { WRITERS, READERS, todosOf } = logic;

export const RULE = `<step-list>
The user follows your progress through a live step list, so it is required here.
If the request needs any file change, or more than one command, your first tool call is \`todowrite\` with every step in order: short phrases in the language of the user's message (Arabic message, Arabic steps), exactly one \`in_progress\`. After each step is finished call \`todowrite\` again with the full list and the new statuses, until every step is \`completed\`.
File changes are refused until the current reply has a step list. Questions you can answer without changing anything need no list.
</step-list>`;
export const REFUSAL = "Not run, nothing was changed: this reply has no step list yet. Call `todowrite` now with the steps of the current request (short phrases in the language of the user's message, exactly one `in_progress`), then repeat this same call.";
export const reminder = (open) => `Automatic reminder from the step list, not a message from the user. These steps are still open in your list:\n${open.map((s) => `- [${s.state}] ${s.text}`).join("\n")}\n\nIf they are already done, call \`todowrite\` once with their real statuses and end with one short line. If work is still missing, finish it first. If you are waiting for the user's answer, change nothing and just stop.`;

/** حالة الرد اللي شغال في كل محادثة. من غير أي اتصال بالبرنامج، عشان تتجرّب لوحدها. */
export function gate({ strikes = 3 } = {}) {
  const turns = new Map();
  const of = (sid) => { let t = turns.get(sid); if (!t) { t = { can: false, list: null, work: 0, commands: 0, refused: new Set(), reminded: false }; turns.set(sid, t); } return t; };
  return {
    /** can: أداة الخطوات موجودة للمحادثة دي، وهي مش وكيل فرعي. */
    ready(sid, can) { of(sid).can = can; },
    /** null = كمّل. نص = ارفض وابعته للموديل. */
    check({ sessionID, messageID, tool, input, codemode }) {
      const t = of(sessionID), steps = todosOf(input);
      if (steps && steps.length) { t.list = steps; t.work = 0; return null; }
      if (READERS.test(tool)) return null;
      if (t.can && !t.list && !codemode) {
        const more = WRITERS.test(tool) || t.commands > 0;             // أمر واحد لوحده مش محتاج خطوات
        if (more && (t.refused.has(messageID) || t.refused.size < strikes)) { t.refused.add(messageID); return REFUSAL; }        // كذا نداء في نفس اللحظة بيتحسبوا رفض واحد
        t.commands++;
      }
      t.work++;
      return null;
    },
    /** الرد هيقف: الخطوات المفتوحة لو القايمة قديمة عن الشغل اللي اتعمل. مرة واحدة في الرد. */
    stale(sid) {
      const t = turns.get(sid), open = t && t.can && t.list && !t.reminded && t.work ? t.list.filter((s) => s.state !== "completed") : [];
      if (!open.length) return null;
      t.reminded = true;
      return open;
    },
    end(sid) { turns.delete(sid); },
  };
}

/** يركّب الطبقات التلاتة. كل واحدة لوحدها: لو تحديث شال مكان منها، الباقي بيكمّل. */
export async function enforce(ctx, isChild, quiet, g = gate()) {
  await quiet(() => ctx.session.hook("context", (e) => quiet(async () => {
    const can = !!(e.tools && e.tools.todowrite) && !(await isChild(e.sessionID));
    g.ready(e.sessionID, can);
    if (can) e.system.push({ type: "text", text: RULE });
  })));
  let idle = false;
  await quiet(async () => {
    await ctx.session.hook("experimental.idle", (e) => quiet(async () => {
      if ((e.background || []).some((b) => b.sessionID === e.sessionID)) return;                    // لسه فيه شغل في الخلفية هيصحّي الرد
      const open = g.stale(e.sessionID);
      if (open) await ctx.session.synthetic({ sessionID: e.sessionID, text: reminder(open), metadata: { source: "turn-review" } }); else g.end(e.sessionID);
    }));
    idle = true;
  });
  return { check: g.check, stopped: (sid, type) => { if (!idle || !/succeeded$/.test(type)) g.end(sid); } };
}
