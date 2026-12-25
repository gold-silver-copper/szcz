# szcz

A coding agent that lives in a web page and rewrites itself.

**[Open szcz](https://grift.rs/szcz/)**, sign in, and tell it what to become. It edits its own JavaScript, tests the result out of sight, and swaps itself for the new version while the chat goes on. No install, no server, no build step, no dependencies.

## What powers it

| | How |
| --- | --- |
| ChatGPT Plus or Pro | [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source), on the plan you already pay for |
| Gemini, Claude, OpenAI | Paste an API key |
| OpenRouter | Sign in with one click |
| Ollama, llama.cpp, others | Any OpenAI-compatible endpoint that allows this origin |

OpenAI sends open-source apps back to `http://127.0.0.1`, never to a website. On the hosted page the sign-in tab therefore ends on a "can't connect" page, and you paste its address into szcz. A local copy skips that step:

```sh
git clone https://github.com/gold-silver-copper/szcz && cd szcz
python3 -m http.server --bind 127.0.0.1 1455
```

Then open <http://127.0.0.1:1455/>.

## How it works

- `kernel/` and `sw.js` are the part the agent does not edit. The kernel boots the agent in a frame, keeps versions and handles sign-in.
- `seed/` is the agent as shipped: interface, loop, model formats, tools and prompt. On your first visit it is copied to IndexedDB, and from then on that copy is yours.
- The service worker serves the copy at `vfs/`, so ordinary `import` works on files the agent just wrote.

Edits go to a work tree. To go live, a version has to start in a hidden frame without errors and still have a visible text box. If it then fails to start for real, the kernel goes back one version. **Versions** restores, exports, imports and resets; adding `?safe` to the address runs the original.

## Security

The agent runs code in the page, on the same origin as the kernel. That is what lets it use every web API, and it also means the kernel is a guard against accidents, not against hostile code. Code that sets out to steal your credentials could do so. Use keys with a spending limit, and import only versions you trust.

- ChatGPT tokens are kept in memory only, as OpenAI asks. They survive a reload, and are gone when you close the tab.
- API keys are kept in `localStorage`, which every other page on the same origin (here, all of grift.rs) can read.
- Your files and chats stay in your browser. Messages go straight to the provider you chose.

## Tests

CI runs unit tests, then the whole loop in Chromium, Firefox and WebKit against a scripted model. To run them yourself: `node --test test/unit.test.mjs`, and `npm install --no-save playwright && node --test test/browser.test.mjs`.

MIT licensed.
