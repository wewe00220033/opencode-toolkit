# image-reader

Lets text-only models work with pictures and PDFs: vision models you choose read them, and the text goes to your model.

- `providers`: the text-only providers it should help. `readers`: the vision models, each with an OpenAI-compatible `/chat/completions` address. Without readers it does nothing.
- Readers are asked at the same time and your model sees every reading, so it can compare. A reader with `"backup": true` is asked only when fewer than two others answered.
- `apiKeyEnv` is the **name** of an environment variable. Never write the key itself in the settings.
- Two tools for files on disk: `vision_inspect` for an image, `pdf_ocr_read` for a PDF. The text already inside a PDF is used first; only scanned pages are sent.
- PDFs need Python with `pip install pypdfium2 pypdf pillow`. Set `VISION_PDF_PYTHON` if `python` is not the right one.
- Other options per reader: `name`, `systemRole`, `stream`, `imageNote`, `pauseMs`, `timeoutMs`. They are explained at the top of `vision_core.mjs`.
- Your pictures go to those services. Readings are kept in `~/.config/opencode/image-reader-cache`; delete it whenever you like.

```json
{ "plugins": [{ "package": "<path>/plugins/image-reader", "options": {
  "providers": ["my-text-only-provider"],
  "readers": [
    { "id": "one", "url": "https://api.example.com/v1/chat/completions", "models": ["vision-model"], "apiKeyEnv": "ONE_KEY" },
    { "id": "two", "url": "http://127.0.0.1:1234/v1/chat/completions", "models": ["local-vision"], "backup": true }
  ] } }] }
```

<div dir="rtl">

## بالعربي

بيخلّي الموديلات اللي مابتشوفش صور تشتغل على الصور والـPDF: موديلات انت بتختارها تقراها، والكلام يوصل لموديلك.

- `providers`: المزودين اللي موديلاتهم مابتشوفش صور. و`readers`: الموديلات اللي هتقرا، وكل واحد بعنوان `/chat/completions`. من غيرهم مابيعملش حاجة.
- كلهم بيتسألوا في نفس الوقت، وموديلك بيشوف كل قراية ويقارن. واللي عليه `"backup": true` بيتسأل بس لو أقل من اتنين ردّوا.
- `apiKeyEnv` ده **اسم** متغير في الجهاز. ماتكتبش المفتاح نفسه في الإعدادات.
- في الـPDF بياخد الكلام المكتوب جوّاه الأول، والصفحات المصورة بس هي اللي بتتبعت. ومحتاج Python ومعاه `pip install pypdfium2 pypdf pillow`.
- الصور بتروح للخدمات دي. والقرايات بتتحفظ في `~/.config/opencode/image-reader-cache`، وامسحها وقت ما تحب.

</div>
