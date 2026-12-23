# action-first-guard

Nudges a model that says "let me check…" and then stops without doing anything.

- Name the providers it should watch. Without them it does nothing.
- One nudge per reply, 2 in a row at most, 35 in one request at most. A real question to you or a finished answer is left alone.
- It also tells those models to work silently and answer Arabic messages in Egyptian Arabic. Edit `ACTION_FIRST_SYSTEM_DIRECTIVE` in `index.js` if you want something else.
- Do not point it and `recovery-guard` at the same provider: both nudge.

```json
{ "plugins": [{ "package": "<path>/plugins/action-first-guard", "options": { "providers": ["my-provider"] } }] }
```

<div dir="rtl">

## بالعربي

بينبّه الموديل اللي بيقول «هفحص دلوقتي» وبعدين يقف من غير ما يعمل حاجة.

- اكتب أسماء المزودين اللي يراقبهم. من غيرها مابيعملش حاجة.
- تنبيه واحد لكل رد، و2 ورا بعض بالكتير. السؤال الحقيقي ليك أو الرد الكامل مابيلمسهمش.
- ماتشغّلوش هو و`recovery-guard` على نفس المزود، لأن الاتنين بينبّهوا.

</div>
