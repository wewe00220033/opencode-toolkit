# recovery-guard

When a provider returns an empty or blocked reply: stops the useless retries and offers go back, compact or end.

- Name one provider. Without it, it does nothing. Chats of workers and other providers are never touched.
- `terminal_markers.json` lists the errors that count as empty or blocked. `plugin_config.json` holds the texts of the card.
- It does not get around a refusal: it stops the repeats and lets you decide.
- Like `action-first-guard`, it nudges a model that stops on a promise, so use one of the two per provider.

```json
{ "plugins": [{ "package": "<path>/plugins/recovery-guard", "options": { "provider": "my-provider" } }] }
```

<div dir="rtl">

## بالعربي

لو الرد رجع فاضي أو محجوب: بيوقّف التكرار، ويعرض ترجع خطوة أو تضغط السياق أو تنهي.

- اكتب اسم مزود واحد. من غيره مابيعملش حاجة، ومابيلمسش مزودين تانيين ولا محادثات العمال.
- `terminal_markers.json` فيه الأخطاء اللي بتتحسب رد فاضي أو محجوب، و`plugin_config.json` فيه كلام الكارت.
- مابيلفّش حوالين الرفض: بيوقّف التكرار ويسيبلك القرار.

</div>
