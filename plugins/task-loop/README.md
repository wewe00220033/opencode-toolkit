# task-loop

Keeps going through the open tasks in `TASKS.md` until they are done, with safe stops.

- Starts only when you ask for the work to be done, for example "finish all the tasks in TASKS.md". A question never starts it.
- Stops by itself when nothing changes, when the same task or error keeps repeating, or at the round limit. Tasks marked `[manual]` or `BLOCKED` are left for you.
- `<!-- loop: off -->` in `TASKS.md` turns it off for that project. `<!-- rounds_per_task: 3 -->` sets the limit per task.
- Log: `~/.config/opencode/task_loop.log`.

```json
{ "plugins": ["<path>/plugins/task-loop"] }
```

<div dir="rtl">

## بالعربي

بيكمّل المهام المفتوحة في `TASKS.md` لحد ما تخلص، وبيقف لوحده لو علّق.

- بيبدأ بس لما تطلب التنفيذ، زي «نفذ كل المهام في TASKS.md». السؤال العادي مابيشغّلوش.
- بيقف لوحده لو مافيش حاجة بتتغير، أو نفس المهمة أو الخطأ اتكرر، أو وصل لحد الجولات. والمهام اللي عليها `[manual]` أو `BLOCKED` بيسيبهالك.
- `<!-- loop: off -->` جوه `TASKS.md` بتقفله للمشروع ده.

</div>
