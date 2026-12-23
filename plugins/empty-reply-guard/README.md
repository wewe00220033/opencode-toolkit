# empty-reply-guard

When a reply comes back empty or blocked: stops, and one card lets you go back and edit, or end the chat.

- Name one provider. Without it, it does nothing. Chats of workers and other providers are never touched.
- The card has two choices: go back to your message and edit it, or remove the failed step and end the chat. Your files are not changed.
- It does not get around a refusal: it stops and lets you decide.
- `plugin_config.json` holds the texts of the card and the error codes that count.
- `recovery-guard` does a similar job and also stops the retries themselves. Use one of the two per provider.

```json
{ "plugins": [{ "package": "<path>/plugins/empty-reply-guard", "options": { "provider": "my-provider" } }] }
```

<div dir="rtl">

## بالعربي

لو الرد رجع فاضي أو محجوب: بيقف، وكارت واحد يخيّرك ترجع تعدّل كلامك أو تنهي المحادثة.

- اكتب اسم مزود واحد. من غيره مابيعملش حاجة، ومابيلمسش مزودين تانيين ولا محادثات العمال.
- الكارت فيه اختيارين: ترجع لرسالتك وتعدّلها، أو تشيل الخطوة الفاشلة وتنهي المحادثة. ملفاتك مابتتغيرش.
- مابيلفّش حوالين الرفض: بيقف ويسيبلك القرار.
- `recovery-guard` بيعمل شغل قريب منه، فاستعمل واحد فيهم بس لكل مزود.

</div>
