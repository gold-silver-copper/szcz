# szcz

A coding agent that lives in a web page and rewrites itself.

Sign in and tell it what to become. It edits its own JavaScript, tests the result out of sight, and swaps itself for the new version while the chat goes on. No build step, no dependencies.

It thinks in the open: you see it wait, think, write and run each step, with coloured code and diffs. Type `/` for commands and `!` to run JavaScript yourself, choose the model and how hard it thinks, and keep typing while it works. When a chat outgrows the model, the older part is summarised for it, the way Pi does, and you still see everything. **Memory** on the start page is a notepad you share with it: it reads the notes before every answer, and adds to them itself. Chats are links, code is coloured by the browser's own Highlight API, and the model answers in HTML.

## Start

With a ChatGPT plan, and [Node.js](https://nodejs.org) 20 or later:

```sh
npx github:gold-silver-copper/szcz
```

It opens in your browser. Press **Continue with ChatGPT** once and you stay signed in.

With an API key or OpenRouter, there is nothing to install: **[open szcz](https://grift.rs/szcz/)**.

## What powers it

| | How |
| --- | --- |
| ChatGPT Plus or Pro | On your computer only. [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source), on the plan you already pay for |
| Claude, OpenAI, Gemini, DeepSeek, Groq, Mistral, Grok, Together | API key |
| OpenRouter | Sign in with one click |
| Ollama, llama.cpp, others | Any OpenAI-compatible endpoint that allows this origin |

OpenAI lets open-source apps use a plan only from the user's own computer: it sends the sign-in back to `127.0.0.1`, and browsers may not read its plan replies on a website. `szcz.js` is the small local server that does both parts.

## How it works

- `kernel/` and `sw.js` are the part the agent does not edit. The kernel boots the agent in a frame, keeps versions and handles sign-in.
- `seed/` is the agent as shipped: interface, loop, model formats, tools and prompt. On your first visit it is copied to IndexedDB, and from then on that copy is yours.
- The service worker serves the copy at `vfs/`, so ordinary `import` works on files the agent just wrote.

Edits go to a work tree. To go live, a version has to start in a hidden frame without errors and hold a short conversation there, with the kernel playing the model. If it then fails to start for real, the kernel goes back one version. **Versions** restores, exports, imports and resets. If a version freezes the page, add `?safe` to the address: nothing runs until you pick another. **Erase everything** is the last way out.

Every creature is a szcz of its own, with its own database: body, chats and versions. **Split in two** makes a copy that goes its own way, and **Copy as a link** puts the files that differ from the original in the address, so nothing is uploaded. A creature from a link has to pass the same test start as any other change.

## Security

The agent runs code in the page, on the same origin as the kernel. That is what lets it use every web API, and it also means the kernel is a guard against accidents, not against hostile code. Code that sets out to steal your credentials could do so. Use keys with a spending limit, and import only versions you trust.

- ChatGPT tokens are kept in `~/.config/szcz/chatgpt.json`, readable only by you. The page and the agent never see them, but the agent can spend your plan. Set a limit in [ChatGPT settings](https://chatgpt.com/settings/usage).
- The local server listens on `127.0.0.1` only and refuses requests from other websites. Other programs on your computer can reach it.
- API keys are kept in `localStorage`, which every other page on the same origin (here, all of grift.rs) can read.
- Your files and chats stay in your browser. Messages go to the provider you chose and nowhere else.

## Tests

CI runs unit tests, then the whole loop in Chromium, Firefox and WebKit against a scripted model. `test/fuzz.mjs` damages the source at random, puts the result live and checks that there is always a way back; it breaks a few versions on every pull request and thousands every night. To run them yourself: `node --test test/unit.test.mjs test/local.test.mjs`, and `npm install --no-save playwright && node --test test/browser.test.mjs`.

MIT licensed.
