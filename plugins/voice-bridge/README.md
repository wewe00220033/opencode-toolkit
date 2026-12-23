# voice-bridge

Attach a voice note and the model gets the words. You choose the transcription service.

- Works with any service that has OpenAI's `/audio/transcriptions` address. `api_key_env` is the **name** of an environment variable, never the key itself. Node must be installed.
- A voice that takes more than 45 seconds does not hold the chat: it goes on, and the model waits for the words.
- If it fails, you are told why and nothing is guessed. Details: `last_error.md` in the data folder.
- The same voice is not sent twice. Write `#إعادة_تفريغ` in the message to transcribe it again.
- Files over 25 MB are refused; change `size_limit_mb` if your service accepts more.
- Your voices go to that service. Transcripts stay in `~/.config/opencode/voice-bridge-data`; delete it whenever you like.

**Your own transcriber.** Set `"worker_cmd": ["python", "C:/my/worker.py"]`. It is started with `transcribe --state-dir <folder>` and gets one JSON request on stdin: `job_key`, `files` (`path`, `name`, `sha256`) and `settings`. It prints one line: `{"event":"result","status":"ok","items":[{"index":1,"original_name":"a.m4a","sha256":"…","text":"…"}]}`, or `"status":"error"` with `error.code` and `error.message`, and saves the same result in `<folder>/jobs/<job_key>.json`. `example_worker.mjs` is a complete example.

```json
{ "plugins": [{ "package": "<path>/plugins/voice-bridge", "options": {
  "api_url": "https://api.example.com/v1/audio/transcriptions",
  "model": "whisper-1",
  "api_key_env": "MY_VOICE_KEY" } }] }
```

<div dir="rtl">

## بالعربي

ترفق فويس، والموديل يوصله الكلام مكتوب. وانت اللي بتختار خدمة التفريغ.

- شغال مع أي خدمة عندها عنوان `/audio/transcriptions` زي بتاع OpenAI. و`api_key_env` ده **اسم** متغير في الجهاز، مش المفتاح نفسه. ولازم Node يكون متسطب.
- الفويس اللي ياخد أكتر من 45 ثانية مابيوقفش المحادثة: الرسالة بتتبعت، والموديل بيستنى الكلام.
- لو فشل بيقولك السبب، ومابيخمّنش حاجة.
- نفس الفويس مابيتبعتش مرتين. اكتب `#إعادة_تفريغ` في الرسالة لو عايزه يتفرّغ تاني.
- الفويسات بتروح للخدمة دي. والتفريغ بيتحفظ في `~/.config/opencode/voice-bridge-data`، وامسحه وقت ما تحب.
- عندك برنامج تفريغ خاص بيك؟ حطه في `worker_cmd`، و`example_worker.mjs` مثال كامل.

</div>
