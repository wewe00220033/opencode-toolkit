# OpenCode Toolkit

Add-ons for [OpenCode](https://opencode.ai) 2. Each folder in `plugins/` works alone: take only what you need.

[العربية](README.ar.md)

| Add-on | What it does |
| --- | --- |
| [turn-review](plugins/turn-review) | Live step list that every model has to write, and a red/green review of what each reply changed. |
| [task-loop](plugins/task-loop) | Keeps going through the open tasks in `TASKS.md` until they are done, with safe stops. |
| [context-guard](plugins/context-guard) | Trims repeated file reads and huge web pages before the chat fills up, and keeps the task list after compaction. |
| [orchestrator-hub](plugins/orchestrator-hub) | Tools for one model to hand work to others: visible models, workers in parallel, folder leases, a live trace. |
| [action-first-guard](plugins/action-first-guard) | Nudges a model that says "let me check…" and then stops without doing anything. |
| [recovery-guard](plugins/recovery-guard) | When a provider returns an empty or blocked reply: stops the useless retries and offers go back, compact or end. |
| [proxy-retry-guard](plugins/proxy-retry-guard) | For your own model proxy: waits as long as the proxy asks instead of retrying blindly. |
| [image-reader](plugins/image-reader) | Lets text-only models work with pictures and PDFs: vision models you choose read them, and the text goes to your model. |
| [voice-bridge](plugins/voice-bridge) | Attach a voice note and the model gets the words. You choose the transcription service. |
| [empty-reply-guard](plugins/empty-reply-guard) | When a reply comes back empty or blocked: stops, and one card lets you go back and edit, or end the chat. |
| [cairo-clock-footer](plugins/cairo-clock-footer) | Cairo time under every reply, plus an optional yellow and blue theme. |

They use OpenCode's official plugin hooks only. No OpenCode file is changed, there is nothing to build, and nothing is sent anywhere, except by `image-reader` and `voice-bridge`, which send your pictures and voices to the services you name. Messages shown in the chat are mostly in Egyptian Arabic.

## Install

1. Download this repository (**Code → Download ZIP**) and unpack it anywhere.
2. Add the folders you want to `plugins` in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    "C:/tools/opencode-toolkit/plugins/task-loop",
    { "package": "C:/tools/opencode-toolkit/plugins/action-first-guard", "options": { "providers": ["my-provider"] } }
  ]
}
```

3. `cairo-clock-footer` draws on the window, so copy its folder to `~/.config/opencode/plugins/` and press **Enable** in OpenCode. `turn-review` has its own installer, see its page.

To remove an add-on, delete its line or its folder.

## No add-on needed

- [Fold long messages behind "Read more"](docs/collapse-long-messages.md): OpenCode already has this, it is just off.

## Tests

`node --test` runs all of them offline. Node 24 or newer. All eleven add-ons were also loaded in OpenCode 2.6.7 on Windows with a fake model. Other systems have not been tried.

## Licence

[MIT](LICENSE). `turn-review` builds on three other MIT projects, named in [its licence](plugins/turn-review/LICENSE).
