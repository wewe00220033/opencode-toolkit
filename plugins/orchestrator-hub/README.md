# orchestrator-hub

Tools for one model to hand work to others: visible models, workers in parallel, folder leases, a live trace.

Tools it adds: `orchestrator_models`, `orchestrator_spawn`, `orchestrator_spawn_batch`, `orchestrator_trace`, `orchestrator_preset`, `orchestrator_lease`, `orchestrator_discover`.

- Copy `config.example.json` to `config.json` and set `defaultModel` (`provider/model`). Without it, every batch task must name its own model.
- Optional: copy `model_capabilities.example.json` to `model_capabilities.json` and describe your models, so the leading model picks well.
- `probePorts` are local model servers it may ask for their model list. `protectedFolders` are folders that shell commands of other chats must not touch while leased.
- Every worker is a normal OpenCode chat, so it uses your own provider limits.

```json
{ "plugins": ["<path>/plugins/orchestrator-hub"] }
```

<div dir="rtl">

## بالعربي

أدوات تخلّي موديل يوزّع شغل على موديلات تانية بالتوازي، من غير ما اتنين يعدّلوا نفس الفولدر.

- انسخ `config.example.json` باسم `config.json` واكتب `defaultModel` بالشكل ده: `provider/model`. من غيره كل مهمة لازم يتكتب معاها موديلها.
- ممكن كمان تنسخ `model_capabilities.example.json` باسم `model_capabilities.json` وتوصف موديلاتك، عشان الموديل الرئيسي يختار صح.
- كل عامل محادثة عادية في OpenCode، فبيتحسب من حدود المزود بتاعك.

</div>
