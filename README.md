# localchat

A single-screen chat client for a local [Ollama](https://ollama.com). Dark, quiet, and built around one idea: the conversation sits in a pool of light that rises from the input.

No backend, no build step, no framework. The page talks straight to Ollama on `127.0.0.1:11434` and keeps every conversation in the browser.

## Use it

1. Open **https://saeidhashim.github.io/localchat/**
2. Allow the page to reach your Ollama, once:

   ```powershell
   setx OLLAMA_ORIGINS "https://saeidhashim.github.io"
   ```

   Then quit Ollama from the tray (right-click the llama icon → Quit) and start it again. `setx` only applies to processes started after it runs.

3. Have a model pulled: `ollama pull qwen3:4b`

That's it. The page shows the models you have installed.

## What it does

- **Model picker** in the top chip, read live from `/api/tags`. Arrow keys and Enter work; Esc closes it.
- **Streaming replies** from `/api/chat`, rendered as they arrive.
- **Copy** any message, or any code block, from its own button.
- **Retry** the last answer, or **stop** it mid-stream (the send button becomes a stop square).
- **New chat** with the button or `Ctrl+K`. The conversation survives a reload and a restart.
- **Markdown-lite**: paragraphs, `inline code`, **bold**, and fenced code blocks.
- **When Ollama isn't running** it says so quietly, with the exact `OLLAMA_ORIGINS` value to set, and a retry button. No console errors, no broken layout.

## How it works

A static page. `app.js` calls Ollama directly:

- `GET /api/tags` for the model list
- `POST /api/chat` with `stream: true`, read as newline-delimited JSON

Ollama only accepts cross-origin calls from origins it knows about, which is what `OLLAMA_ORIGINS` is for. The default list covers `localhost`, `127.0.0.1` and `0.0.0.0` on any port, so a local copy of this page needs no setting at all.

One defensive detail: a JSON POST to a local address can trip a browser's private-network preflight. If the first attempt fails that way, the client retries with a plain-text body, which is a "simple request" and skips the preflight. Ollama parses the body as JSON either way.

## Run it locally

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000>. Local origins need no configuration.

## Files

| file | what it is |
| --- | --- |
| `index.html` | the whole screen |
| `app.css` | the design, including the light |
| `app.js` | Ollama client, streaming, storage, keyboard |
| `fonts/` | Inter Tight and JetBrains Mono, self-hosted (latin subsets) |

Conversations are stored in `localStorage` under the key `localchat.v1`, capped at 40 archived chats.
