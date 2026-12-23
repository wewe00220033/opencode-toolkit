# context-guard

Trims repeated file reads and huge web pages before the chat fills up, and keeps the task list after compaction.

- Works with every provider. It changes only what is sent to the model, never your saved chat.
- When the chat is still too big, it writes `HANDOFF_LATEST.md` in a project that has `TASKS.md` or a `سجل_الشغل` folder, and asks OpenCode to compact.
- Log: `~/.config/opencode/context_guard.log`.

```json
{ "plugins": ["<path>/plugins/context-guard"] }
```

<div dir="rtl">

## بالعربي

بيشيل القراية المتكررة وصفحات النت الضخمة قبل ما المحادثة تتملي، وبيفكّر الموديل بالمهام بعد الضغط.

- شغال مع أي مزود، وبيقلّل اللي بيتبعت للموديل بس. محادثتك المحفوظة زي ما هي.
- لو المحادثة لسه كبيرة، بيكتب ملف `HANDOFF_LATEST.md` في المشروع اللي فيه `TASKS.md` أو فولدر `سجل_الشغل`، ويطلب ضغط السياق.

</div>
