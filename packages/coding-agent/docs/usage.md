# Use Pi in the terminal

Run `pi` from the folder you want to work in. Pi uses that folder to discover files, instructions, and configuration, and to group saved sessions. If you have not installed Pi or chosen a model yet, follow the [Quickstart](quickstart.md).

Pi may ask whether you trust the working folder before loading its project resources. See [Project trust](security.md#understand-project-trust).

<p align="center"><img src="images/interactive-mode.png" alt="Pi interactive mode showing a conversation, editor, and status information" width="750"></p>

The transcript shows your prompts, Pi's responses, tool calls, results, and errors. You write prompts and commands in the editor. The footer shows the current folder, session, model, context usage, and accumulated usage and cost.

## Enter a prompt

Type a request and press `Enter` to send it. Use `Shift+Enter` to add a line, or press `Ctrl+G` to work on a longer prompt in your configured external editor.

In fullscreen mode, `Ctrl+G` puts the full conversation in terminal scrollback so you can refer to it while editing. It stays there when you return to Pi. A restart or `resume-hint` exit does not print another copy.

To include files or images:

- Type `@` to search for a file and insert its path into your prompt. The `@` only opens the search: selected files and folders are inserted as plain paths, and the search continues inside a selected folder.
- Press `Tab` to complete a path.
- Paste an image or drag it into a compatible terminal.

## Ask about documents

Choose a model with `yes` in the `docs` column of `pi --list-models`. Attach a file on the command line:

```sh
pi --model google/gemini-helium @report.pdf "Compare the charts on pages 2 and 3."
```

In the editor, `@` inserts a path. Ask Pi to read it. With just a path, `read` sends the whole document using the provider's defaults. Pi doesn't extract text locally or switch models. Text, CSV, JSON and source files still open as text.

On supported Gemini models, `read` with `{"path":"report.pdf","offset":2,"limit":2}` selects pages 2–3. `offset` is the first page or slide (starting at 1); `limit` is the count. This doesn't select spreadsheet rows or reduce the uploaded file size. Pi reports unsupported ranges instead of silently sending the whole document.

- [Google AI Studio](https://aistudio.google.com/docs/document-processing) accepts PDF, DOC/DOCX, DOTX, ODT, PPT/PPTX, ODP, XLS/XLSX and ODS. Page selection requires Gemini 3 or later. The 50 MB limit applies to the full file, with up to 1,000 PDF pages or 2,000 Office or OpenDocument pages or slides. On [Vertex AI](https://docs.cloud.google.com/gemini/platform/models/capabilities/document-understanding), Office files and page ranges require Helium, Neon, Carbon or Hydrogen.
- [OpenAI Responses](https://developers.openai.com/api/docs/guides/file-inputs) reads PDF text and page images, extracts only text from DOC/DOCX, ODT, RTF and PPT/PPTX, and processes up to the first 1,000 rows per XLS/XLSX sheet. Each file must be under 50 MB, with 50 MB total per request. In tests through Cloudflare, GPT-6.3 Astra sometimes missed vector drawings on PDF pages with text but no bitmap images. Attach a screenshot to verify visual details.
- [Claude](https://platform.claude.com/docs/en/build-with-claude/pdf-support) and OpenAI Chat Completions accept only PDFs as documents. Gateway and context limits can be lower.

Pi saves a reference to each local document. If the file is missing, changed or unsupported by the selected model, Pi sends a notice instead. For Google AI Studio, including through Cloudflare, Pi uploads documents that don't fit inline to the Files API. [Saved Gemini conversations](providers.md#google-gemini) can reuse those uploads after a restart.

## Ask about audio

Run `pi --list-models` and look for `yes` in the `audio` column. Pass a recording with `@file` on the command line:

```sh
pi --model openai-codex/gpt-6.3-astra @meeting.wav "What did we agree to do next?"
```

In the editor, `@` inserts only the path. Ask Pi to read the file. Both command-line `@file` and the `read` tool recognize WAV, MP3, M4A, Ogg audio, audio-only WebM, FLAC, AIFF/AIFC and ADTS AAC by their headers. They measure duration the same way for local files. [Codemode](codemode.md#read-files) and [MCP](mcp.md) tools can also return audio. Codemode preserves known durations when showing or returning audio.

Pi sends audio inline. It doesn't record from a microphone, transcribe the file first or upload it separately. If the selected model doesn't accept audio, Pi sends a text notice instead. The recording stays in the session, so you can switch models and ask about it without attaching it again.

With the `openai` provider, [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) doesn't accept audio or video. GPT-6.3 Astra accepts audio through `openai-codex`, through Cloudflare or with an OpenAI API key.

[OpenAI Responses](https://developers.openai.com/api/docs/guides/audio-understanding), including Codex, counts recordings from user messages and tool results together, including earlier turns. Each request can contain up to 64 MiB of decoded audio, about 23 minutes and 18 seconds at 24 kHz mono PCM16.

Pi uses known durations to keep the newest recordings that fit and puts a text notice in place of each omitted recording. Recordings without a known duration still pass through, and duration estimates can be low because of codec padding, such as in AAC.

On video-capable [OpenAI Responses](https://developers.openai.com/api/docs/guides/tools-video-understanding) routes (not Codex), soundtracks share the same 64 MiB limit. Pi fits audio newest first, sends the audio that fits in its original order, and keeps any extracted frames if their soundtrack doesn't fit.

If Codex rejects a request for too much combined audio before it starts answering, Pi retries without the oldest clip, then with only the newest if needed. This retry is only for Codex and doesn't apply to a rejected single recording. Pi doesn't change the saved session or re-encode the audio. If you need an earlier clip that was omitted, ask Pi to read it again.

Check audio formats and limits for [Gemini](https://aistudio.google.com/docs/audio) (for example, Gemini 4 via Interactions or GenerateContent, including Vertex AI).

## Ask about video

Run `pi --list-models` and choose a model with `yes` in the `video` column. Attach a clip on the command line:

```sh
pi --model openai/gpt-6.3-astra @demo.mp4 "When does the menu first disappear?"
```

In the editor, `@` inserts a path. Ask Pi to read the video. Both `@file` and `read` recognize MP4/M4V, MOV, WebM, MKV, MPEG, AVI, WMV, 3GP and FLV. Provider formats and limits vary. Pi saves a reference, not a copy of the local video. Keep the file in place for later turns.

Pi uses only the selected model. If the model doesn't accept video or the file has changed or disappeared, Pi sends a text notice instead. The saved reference stays intact.

- [GPT-6.3 Astra](https://developers.openai.com/api/docs/guides/tools-video-understanding) needs OpenAI Responses with an API key, directly or through Cloudflare. ChatGPT sign-in and Codex don't support video. Pi uses local `ffprobe` and `ffmpeg` to answer Astra's native `video_read` requests. Specify `fps` or a processing mode (`"auto"` or `"agentic"`), not both.
- [Gemini](https://aistudio.google.com/docs/video-understanding) defaults to high resolution on Gemini 3 and later. Eligible models such as Gemini 4 use automatic processing on Google AI Studio, including through Cloudflare. Pi uses [Google Files](https://ai.google.dev/gemini-api/docs/video-understanding) for automatic or agentic processing and large requests. [Saved Gemini conversations](providers.md#google-gemini) can reuse those uploads after a restart. Small static clips go inline. On Vertex AI, Helium defaults to automatic processing and uses static processing for clipping. Most other Vertex AI models and Ultra use static processing.
- Selected [Amazon Nova](https://docs.aws.amazon.com/nova/latest/userguide/modalities-video-examples.html), [MiniMax](https://platform.minimax.io/docs/api-reference/text-anthropic-api), Kimi and GLM models take inline video without processing options.

To inspect the interval from 00:10 to 00:15 at four frames per second on Gemini, use these `read` arguments:

```json
{"path":"demo.mp4","video":{"start":"00:10","end":"00:15","fps":4}}
```

`start` and `end` accept seconds, `MM:SS` or `HH:MM:SS`. On supported Gemini models, a time range, `fps` or `layers` (a list of `frames`, `audio` or `transcript`) selects `processing: "static"`. Omit those fields for `"auto"` or `"agentic"`. `resolution` can be `"low"` or `"high"`. [SDK and RPC video blocks](message-types.md#videocontent) use `options.startSec` and `options.endSec` in seconds.

## Follow Pi's work

Pi shows each tool call and result while it works. Press `Ctrl+O` to expand or collapse tool output. Press `Ctrl+T` to show or hide thinking blocks.

The startup header lists the instructions and resources Pi loaded. The editor border indicates the current thinking level. The footer updates as the model uses context and reports usage.

Pi does not ask before every tool call. Review commands and changed files, and use a sandbox for untrusted or unattended work. See [Security](security.md).

## Change direction

You can send more input while Pi is working:

| What you want | Action |
|---|---|
| Adjust the current task | Type a message and press `Enter` |
| Add work after the current task | Type a message and press `Alt+Enter` |
| Return queued prompts to the editor | Press `Alt+Up` |
| Stop the current task | Press `Escape` |

Press `Enter` to steer Pi. On GPT-6 Responses WebSockets with an OpenAI API key or [Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/usage/websockets-api/realtime-api/#openai-responses-api), Pi can send your update while the model is answering. The model finishes its current output item before continuing with your update. Steering does not undo earlier work or cancel tools.

Live steering accepts text, supported images and inline documents. Pi queues other input and all steering on Codex and Sign in with ChatGPT. It also queues updates when an [extension may need to rewrite them](extensions.md#live-steering). Queued messages guide the next response after the current tool calls finish. You can also steer during automatic compaction. `Alt+Enter` waits until Pi finishes the current task.

`Alt+Up` returns queued prompts to the editor without interrupting the task or removing queued background completions. A prompt marked `Steering (sent)` is no longer editable. It returns to the queue if the provider rejects it. `Escape` stops the active response, clears both queues and returns queued prompts to the editor.

When a prompt returns to the editor, each attachment appears above the text as a marker such as `[image #1]`, `[audio #1]`, `[video #1]` or `[document #1]`. Leave the marker in place to send the attachment, even without a caption. Press `Backspace` just after a marker to remove that attachment.

Windows Terminal reserves some Alt shortcuts. See [Terminal Setup](terminal-setup.md) for the Windows alternatives.

## Change the model or settings

Type `/` to search the available commands. The commands you will use most often are:

- `/model` selects a model. Press `Ctrl+L` to open the same selector.
- `/thinking` selects how much reasoning the current model uses. Press `Shift+Tab` to cycle through supported levels.
- `/persistent` toggles [Persistent reasoning](cli.md#persistent-reasoning) on GPT-6.3 Astra. Use `/persistent status` to see the active clock and deadline.
- `/login` and `/logout` manage provider access.
- `/settings` changes common preferences.

Prompt templates, skills, and extensions can add more commands to the same menu. See [Choose a Model](models.md), [Configuration](configuration.md), or the complete [Slash Commands reference](slash-commands.md).

## Continue or start over

Pi saves sessions automatically unless session persistence is disabled.

- `/new` starts a new session.
- `/resume` opens another saved session.
- `/name` gives the current session a recognizable name.
- `/session` shows its file, ID, message count, token usage, and cost.

Use `/tree`, `/fork`, or `/clone` when you want to explore another approach without losing existing work. Use `/compact` to reduce the conversation history sent to the model. See [Sessions and Context](sessions.md) for these workflows.

After leaving Pi, run `pi --continue` from the same folder to resume its most recent session.

## Run a terminal command

Prefix a command with `!` to run it and include its output in the conversation:

```text
!git status
```

Use `!!` when you want to run a command without sending its output to the model.

## Copy, export, or share results

In fullscreen mode, select text in an earlier answer or tool result and click [**Reply**](terminal-setup.md#reply-to-selected-text) to quote it in your draft.

Press `Ctrl+X` or run `/copy` to copy the last assistant response. Use `/export` to save the session as HTML, JSON or JSONL, optionally compressed with gzip or Zstandard.

Use `/share` to upload the session and get a viewer link. By default, Radius authentication makes the artifact visible to your Radius organization; otherwise, Pi creates a private GitHub gist through the GitHub CLI. The [`sessionShareDestination`](settings.md#sessions-and-context) setting can force either destination. Review the session first because it can contain prompts, tool output, file contents, and credentials exposed during the conversation.

## Adjust the terminal

Fullscreen mode, the default, keeps the editor and status area fixed while the transcript scrolls within the terminal window. Regular mode uses the terminal's normal scrollback. Choose a mode through `/settings` or `--tui-mode`.

Terminal support for mouse input, keyboard shortcuts, and inline images varies. See [Terminal Setup](terminal-setup.md) for platform-specific configuration and [Keybindings](keybindings.md) for every configurable shortcut. Run `/hotkeys` to inspect the shortcuts active in your current session.

## Collect diagnostic information

When troubleshooting terminal rendering or conversation state, run `/debug`. Pi writes the rendered terminal lines and current session messages to `pi-debug.log` in your [agent directory](configuration.md#agent-directory).

Review this file before sharing it. It can contain prompts, model responses, tool output, file contents, and terminal data.
