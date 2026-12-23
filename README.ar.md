<div dir="rtl">

# إضافات OpenCode

إضافات لبرنامج [OpenCode](https://opencode.ai) الإصدار 2. كل فولدر جوه `plugins/` شغال لوحده: خد اللي محتاجه بس.

[English](README.md)

- **[turn-review](plugins/turn-review)**: خطوات حية كل موديل لازم يكتبها، وبعد كل رد مراجعة بالأخضر والأحمر للي اتغيّر.
- **[task-loop](plugins/task-loop)**: بيكمّل المهام المفتوحة في `TASKS.md` لحد ما تخلص، وبيقف لوحده لو علّق.
- **[context-guard](plugins/context-guard)**: بيشيل القراية المتكررة وصفحات النت الضخمة قبل ما المحادثة تتملي، وبيفكّر الموديل بالمهام بعد الضغط.
- **[orchestrator-hub](plugins/orchestrator-hub)**: أدوات تخلّي موديل يوزّع شغل على موديلات تانية بالتوازي، من غير ما اتنين يعدّلوا نفس الفولدر.
- **[action-first-guard](plugins/action-first-guard)**: بينبّه الموديل اللي بيقول «هفحص دلوقتي» وبعدين يقف من غير ما يعمل حاجة.
- **[recovery-guard](plugins/recovery-guard)**: لو الرد رجع فاضي أو محجوب: بيوقّف التكرار، ويعرض ترجع خطوة أو تضغط السياق أو تنهي.
- **[proxy-retry-guard](plugins/proxy-retry-guard)**: للي عنده سيرفر موديلات خاص: بيستنى المدة اللي السيرفر يطلبها بدل ما يكرر عمياني.
- **[image-reader](plugins/image-reader)**: بيخلّي الموديلات اللي مابتشوفش صور تشتغل على الصور والـPDF: موديلات انت بتختارها تقراها، والكلام يوصل لموديلك.
- **[voice-bridge](plugins/voice-bridge)**: ترفق فويس، والموديل يوصله الكلام مكتوب. وانت اللي بتختار خدمة التفريغ.
- **[empty-reply-guard](plugins/empty-reply-guard)**: لو الرد رجع فاضي أو محجوب: بيقف، وكارت واحد يخيّرك ترجع تعدّل كلامك أو تنهي المحادثة.
- **[cairo-clock-footer](plugins/cairo-clock-footer)**: ساعة القاهرة تحت كل رد، ومعاها ثيم أصفر وأزرق اختياري.

كلها ماشية على الأماكن الرسمية للإضافات. مابتعدّلش أي ملف من ملفات OpenCode، ومش محتاجة بناء، ومابتبعتش حاجة لحد، ماعدا `image-reader` و`voice-bridge`: دول بيبعتوا الصور والفويسات للخدمات اللي انت بتكتبها.

## التركيب

1. نزّل المستودع من **Code → Download ZIP** وفكّه في أي مكان.
2. ضيف الفولدرات اللي عايزها في `plugins` جوه `~/.config/opencode/opencode.json`:

</div>

```json
{
  "plugins": [
    "C:/tools/opencode-toolkit/plugins/task-loop",
    { "package": "C:/tools/opencode-toolkit/plugins/action-first-guard", "options": { "providers": ["my-provider"] } }
  ]
}
```

<div dir="rtl">

3. الساعة `cairo-clock-footer` بترسم على الشاشة، فانسخ فولدرها في `~/.config/opencode/plugins/` ودوس **Enable** في OpenCode. و`turn-review` ليها طريقة تركيب في صفحتها.

عشان تشيل إضافة، امسح سطرها أو فولدرها.

## من غير إضافة

- [طي الرسايل الطويلة ورا «Read more»](docs/collapse-long-messages.md): موجودة في OpenCode نفسه، بس مقفولة.

## الاختبارات

`node --test` بيشغّلها كلها من غير نت، ومحتاج Node 24 أو أحدث. والإضافات الـ11 اتجرّبت كمان على OpenCode 2.6.7 على ويندوز بموديل وهمي. أنظمة تانية لسه ماتجرّبتش.

## الترخيص

[MIT](LICENSE): استخدم وعدّل وطوّر براحتك. إضافة `turn-review` مبنية على 3 مشاريع تانية بنفس الترخيص، وأسماءهم في [ترخيصها](plugins/turn-review/LICENSE).

</div>
