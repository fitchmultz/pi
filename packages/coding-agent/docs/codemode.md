# Codemode

The `codemode` tool lets the model write a JavaScript script that calls pi's other tools and runs non-LLM models, such as decision models and image models. By default, only the script's output reaches the model, so a script can run calls in parallel and filter large results before the model sees them. To turn it on, see [Enable codemode](cli.md#enable-codemode).

## Scripts

The tool input is raw JavaScript source, not JSON and not a markdown code fence. It runs as the body of an async function in a QuickJS sandbox, so top-level `await` and `return` work. The sandbox has no Node APIs, file system, network, or timers; scripts reach the outside world only through tools and `models`.

A script may start with an options line. It must be the first line; an options line anywhere else fails the call before the script runs:

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
```

- `max_output_tokens` (default 6000) limits the output. Longer output keeps its start and end. The result links to an **omitted output** file containing only the missing middle and a **full output** file containing the complete text. Read the omitted file to recover just the missing content. Use `offset` and `limit` to page normal lines. For lines over 50 KiB, slice the result of `await tools.read({ path })` without `limit` if the file fits in 1 MiB. For larger files with long lines, use `bash` to extract a byte range. A script fails when its output passes 16 Mi characters of text, 100 Mi base64 characters of images and audio combined, or 100000 output items; write large data to a file with a tool instead.
- `timeout_ms` is a hard deadline for the whole script, including any wait for a free worker. It is unset by default. Image generation can take minutes, so do not set a short deadline for scripts that generate images.
- `background` (default `false`) runs the script after the tool call returns. See [Background scripts](#background-scripts).

The result starts with `Script completed` or `Script failed`, the wall time, and the output. Text and attachments appear in order, each on its own line. When the output has more than one text item (from `text()` or `return`), each starts with a `==> text N/M <==` line. `console` calls follow in one `<console_output>` block with one line per call. A failed script keeps its partial output, followed by `Script error:`, the error, and a list of calls in order. Consecutive calls with the same name and status show a count, such as `read (ok) ×3`. Tool calls are real: calls made before a failure are not undone. Calls still running when the script ends are cancelled, and unawaited promises are discarded.

### Repair a parse error

If JavaScript failed to parse before anything ran, the error includes a repair ID. To correct the script without resending it, call `codemode` with just one line, using that ID:

```js
// @repair: {"id":"d0ea1c84","oldText":"return total + ;","newText":"return total;"}
```

`oldText` must be nonempty and match exactly once in the script body. Escape line breaks as `\n`. The replacement is literal and can be empty. A valid edit consumes the ID and runs the corrected script with its original options, including `background`. A new parse error gives a new ID. Runtime errors never offer a repair, even if they say `SyntaxError`.

Only the latest parse failure is available, in memory on the current session branch. After navigation, reload or restart, send the full corrected script instead.

## Background scripts

Add `"background": true` to the options line when a script is slow and the rest of the turn does not need its result:

```js
// @options: {"background": true, "timeout_ms": 600000}
const report = await tools.bash({ command: "npm run slow-analysis" });
text(report.output);
```

The tool call returns at once with a receipt that names the run:

```
Script running in background.
Run 01J... . Its result arrives as a message when the script finishes.
```

The run ID is the ID of the tool call that started the script. When the script finishes, one message arrives with the same output the tool call would have returned: `Background run <run id> completed.` or `failed.`, the wall time, the output, images (each after the temp file it was saved to), and on failure the error and the calls that ran before it. The message reaches the model as a steering message and starts a turn, so the model can react without another prompt.

A background script behaves like any other script: same tools, globals, `models` calls, memory and output limits, and the same worker limit per pi process (two by default; see [Limits](#limits)). The receipt returns even when the script is waiting for a worker, and cancellation while waiting starts no worker. Calls it makes are recorded in the completion message's details, and their usage is added to the session cost once when the completion is delivered. `store()` writes apply only if the script succeeds, at completion.

Calls a script makes share one nested-call queue with other scripts. A tool that runs sequentially does not overlap another call waiting in that queue, but a background script never blocks a tool call the model makes directly.

[Background commands](background-command.md) are for work that must outlive pi. A background script belongs to its session and is stopped when the session is aborted, disposed, reloaded, or navigated to another branch. A save in progress keeps a background script running, reports it as a blocker, and delivers its completion after the save.

## Globals

| Global | Purpose |
|---|---|
| `tools.<name>(args)` | Call a tool. See [Call tools](#call-tools). |
| `text(value)` | Add a text item to the output. Strings are added as is, other values as JSON. |
| `image(value)` | Add an image to the output: a base64 `data:` URL, an `{ image_url }` object, or an image block `{ type: "image", data, mimeType }` such as those returned by MCP tools and `models.generateImages()`. Remote URLs are not supported. PNG, JPEG, GIF, and WebP are accepted. Each image is also saved to a temp file, and the result names the path before the image. |
| `console.log(...)` | Add a line to the `<console_output>` block after the other output. Arguments are joined with spaces; `info`, `warn`, `error`, and `debug` do the same. |
| `return value` | A top-level `return` adds the value like `text()`. |
| `show(...calls)` | Print the result of each tool call under a label of the call, and print a failed call's error in its place. See [Show several results](#show-several-results). |
| `exit()` | End the script successfully. |
| `store(key, value)` / `load(key)` | Keep small JSON values across `codemode` calls. See [Store values](#store-values). |
| `api(...args)` | Look up tool APIs. See [Find tools](#find-tools). |
| `ALL_TOOLS` | Every callable tool as `{ name, description }`, including tools the prompt does not list. |
| `searchTools(query, { limit?, namespace? })` | Rank callable tools by relevance (BM25, default limit 8). A `+word` in the query keeps only tools whose name or namespace name contains the word. Resolves to `{ name, description }[]`. |
| `describeTool(name)` | Resolves to a tool's description and TypeScript declaration, or `undefined`. |
| `describeNamespace(name)` | Resolves to `{ name, description?, instructions?, tools }` for a namespace such as an MCP server, or `undefined`. |
| `models` | List and run non-LLM models. See [Models](#models). |

## Call tools

Every callable tool is a method of `tools`. Characters that are not valid in a JavaScript identifier become `_`, so the MCP tool `mcp__dev-radius__search` is `tools.mcp__dev_radius__search`. Exact names take precedence: if both `report-lookup` and `report_lookup` exist, use `tools["report-lookup"]` for the first and `tools.report_lookup` for the second. A name that differs from exactly one tool's only in case and punctuation calls that tool (`tools.Bash` is `tools.bash`), since models trained on other harnesses write such names.

Each method takes one object with the tool's arguments. A tool with an explicit [`callers`](extensions.md#tool-exposure) list must include `"tools"` to be callable. Tools with `model-only` or `hidden` exposure are always excluded. Without a caller list, scripts can call active `direct` tools and registered `codemode` or `deferred` tools.

`await searchTools(query, { limit, namespace })` returns ranked `{ name, description }` matches for tools the script can call. It does not load tools into the model's next request. Unless a callable tool is named `tool_search`, `await tools.tool_search({ query, limit?, namespace? })` is an alias for that lookup. See [Tool search](cli.md#tool-search) for what the standalone `tool_search` tool does.

What other calls resolve to depends on the tool:

- Tools with an output schema resolve to a structured value. `bash` resolves to `{ output, truncated, full_output_path?, full_output_error?, exit_code, wall_time_seconds }`, also for non-zero exit codes. Its `output` is not limited to the 2000 lines or 50KB the model sees: it holds up to 1 MiB, and longer output keeps its first and last 512 KiB around an omission marker, with `truncated` set and the full output in `full_output_path`. When the full output could not be saved (for example a full temp directory), `full_output_error` says why and `output` holds only the retained tail.
- MCP tools resolve to their `CallToolResult`, including `isError` and `structuredContent`.
- `read` resolves to the file's text, an image or audio block, or a video or document handle. See [Read files](#read-files).
- Other tools, such as `edit` and `write`, resolve to their text output.

A call that fails without a structured value, is blocked, or gets invalid arguments rejects with an `Error` that carries the tool's error text. A `bash` timeout rejects rather than returning an `exit_code`. For independent calls, use `show()` to print each result or error, or `Promise.allSettled()` to filter the results yourself. `Promise.all()` rejects on the first failure: one missing file (`ENOENT`) can end the script before you see the other results.

If a script tries to call a known model-only tool or an inactive direct tool, codemode explains why it cannot call that tool.

### Show several results

`await show(...calls)` takes tool calls, or arrays of them, and prints one text item per call, in the order given:

```js
const settled = await show(
	tools.read({ path: "docs/setup.md" }),
	tools.read({ path: "docs/missing.md" }),
	tools.grep({ pattern: "retry", path: "src" }),
);
```

```
==> text 1/3 <==
read {"path":"docs/setup.md"}
# Setup
...
==> text 2/3 <==
read {"path":"docs/missing.md"}
FAILED: ENOENT: no such file or directory, access '/project/docs/missing.md'
Nearest existing parent: /project/docs. Its entries: setup.md, usage.md.
==> text 3/3 <==
grep {"pattern":"retry","path":"src"}
src/retry.ts:12: export function retry(
```

- The label is the tool's name and the call's arguments as JSON, cut after 200 characters.
- A failed call prints `FAILED:` and its error text. `show()` does not throw for it, and the other calls are not affected.
- A string result is printed as it is unless the call supplies shorter display text, such as the page from `read`. An attachment follows its `note`. An MCP result prints its content blocks, after a `FAILED:` line when `isError` is set. Other objects print as one line of JSON. A string field with a line break, such as the `output` of `bash`, follows under its name as it is.
- For the original tool promise, `show()` displays a structured result’s `image` block (`{ type: "image", data, mimeType }`) separately from its metadata. Only shown images are decoded. If Pi cannot decode an image, it prints a diagnostic and keeps the metadata as text. If the decoder converts an image (for example, BMP to PNG), only the displayed image changes. The settled value still contains the original data.
- `show()` resolves to the `Promise.allSettled()` results of the calls, so the script can still branch on them: `settled[1].status === "rejected"`.

The calls are already running when `show()` receives them, so they run concurrently. Use it for look-ups. Make calls that must run in order, and calls that change state, one after the other with `await`.

To print something else, select the fields needed for the current decision before calling `text()`. For long text, print a label and the text separately. Wrapping file contents or logs in JSON escapes their newlines, which makes the saved output harder to page.

### Read files

What `tools.read()` resolves to:

| Read | Value |
|---|---|
| A text file within 2000 lines and 50KB | The file's text. |
| A longer text file, without `limit` | All the text from `offset` (default: the first line) to the end, when that is at most 1 MiB. `JSON.parse(await tools.read({ path }))` gets the whole file. |
| Any text file, with `limit` | The text the model would see: the lines, then, when more remain, a notice that gives the next offset and, when at most five pages remain, the offsets of all of them. |
| More than 1 MiB of text from `offset` to the end | The text the model would see: the first 2000 lines or 50KB, then the notice. Read the rest by `offset`, or use `bash`. |
| An `offset` past the end of a text file | It does not reject: a note with the line count, then the last lines of the file. |
| A `json` selection | The formatted selection, by the same rules: all of it up to 1 MiB without `limit`. |
| [Document](usage.md#ask-about-documents) | A handle `{ type: "document", handle, filename, mimeType, note }` valid only in this script. Use `await show(tools.read({ path: "report.pdf" }))` or return the handle by itself. |
| [Video](usage.md#ask-about-video) | A handle `{ type: "video", handle, mimeType, note }` valid only in this script. Use `await show(tools.read({ path: "demo.mp4" }))` or return the handle by itself. |
| [Audio](usage.md#ask-about-audio) | An audio block `{ type: "audio", data, mimeType, note }` with optional `durationSec` for the recording length in seconds. Use `await show(tools.read({ path: "clip.wav" }))` to send it to the model without printing base64. |
| An image | An image block `{ type: "image", data, mimeType, note }` that `image()` shows. `data` is the base64 image the model would see and `note` the text that goes with it, such as resize hints. |

For a longer text file, `await show(tools.read({ path }))` prints the same page and continuation notice as a direct `read`. The fulfilled value still holds the full text when the table above says it does. `text(value)` and `return` use the value the script supplies, subject to the script output budget.

Reuse instructions and reference documents whose full text remains in context. After a change or compaction, read the missing material again. Full output remains available for inspection; these practices do not change tool limits or hide errors.

## Find tools

The `codemode` tool's description stays the same. While the tool is active, the `codemode` section of the system prompt names the tools scripts can call and lists their namespaces (for example one MCP server) one line each. Tools with `deferred` exposure, which includes MCP tools with the default `codemode` exposure, are not named, but their namespaces are listed. A namespace whose tools are still coming, such as an MCP server that is still connecting, is listed as `connecting` while none of its tools are there: scripts can call its tools by name in any spelling (`tools.mcp__blender__render(...)`, `tools.MCP.Blender.Render(...)`), and the call waits for the server, a minute at most. A lookup that names such a namespace (`api("blender")`, `describeNamespace("blender")`) waits for it the same way; a search across namespaces answers right away and names the namespaces it could not search yet. Pi updates the section when a prompt starts and appends it to the conversation when it changed. Declarations are listed only within `codemode.inlineBudget` in [settings](settings.md#tools) (estimated tokens, default 0), except for the tools `only` mode hides from the model.

Scripts look up APIs with `await api(...)`, which answers in compact TypeScript. Each argument is one of:

- a namespace, in any spelling (`mcp__github`, `github`, `GitHub`): its tools' signatures, or the names of its tools when they would take more than about 6,000 characters;
- a tool by name (`mcp__github__get_me`, `github.get_me`, or `get_me` for up to five tools of that name): its whole description and signature;
- `{ query, namespace?, limit? }`: the best matches (default 6), the first two as signatures and the rest one line each; within a namespace small enough to show whole, the namespace;
- `{ namespace }`: the namespace;
- any other string: a search for it.

Signatures show the first sentence of a description, marked `…` when there is more (search hits show up to 600 characters whole), and parameter notes up to 120 characters; outputs in lists are shown two levels deep. Ask for everything at once: `return await api("github", { query: "latest release" })`. `searchTools()`, `describeTool()`, `describeNamespace()`, and `ALL_TOOLS` answer as before.

While `codemode` is active, `codemode.mode` in [settings](settings.md#tools) decides how the other tools are presented. With `on` (default) declared tools stay declared, and the descriptions of those that resolve to a value say how scripts call them and what the call resolves to; tools that resolve to their text say nothing, as text is the default. With `only`, active callable `direct` tools are hidden from the model and listed in the `codemode` section instead, so the model calls them through scripts. Tool declarations in the `codemode` section, `api()`, `describeTool()`, and `ALL_TOOLS` carry the tools' prompt guidelines, since the system prompt rules only cover declared tools.

## Store values

`store(key, value)` keeps a JSON value under a string key for later `codemode` calls; storing `undefined` deletes the key. `load(key)` returns the value, or `undefined`. Writes are kept only when the script succeeds: each successful script that changes stored values appends a `codemode-store` custom entry to the session, so resumed sessions keep the values and each branch sees only the values written on its path.

The store is for small state such as IDs, cursors, or summaries. Limits count UTF-16 code units: 262,144 per serialized JSON value and 1,048,576 per script for the keys and serialized JSON values it has pending. Replacing a pending value counts only the replacement, and deletes and values saved by earlier scripts do not count. If a script fails, completed tool calls are not undone.

Do not store image data; show images with `image()`, which also saves them to a temp file. For monitoring that must survive the session, use a durable job or external scheduler rather than a background codemode script.

## Models

`models` reaches the model catalog and runs non-LLM models with the session's credentials: decision models (type `"classifier"`), which answer typed questions about JSON state and, for some models, images, and image models, which generate images. Chat models are listed but cannot be run from scripts. Which decision and image models exist is described in [Use decision models](models.md#use-decision-models) and [Use image models](models.md#use-image-models).

```ts
type ModelType = "chat" | "image" | "classifier";

/** A catalog entry. `provider` and `id` identify it; other fields depend on the type. */
interface ModelInfo {
  type?: ModelType;
  provider: string;
  id: string;
  name: string;
  api: string;
  input: ("text" | "image" | "audio" | "video" | "document")[];
  contextWindow?: number;
  [key: string]: unknown;
}

declare const models: {
  /** Absolute path of this reference (`docs/codemode.md` in the pi package folder). */
  docs(): Promise<string>;
  /** Every known model of a type, optionally for one provider. */
  getModelsOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  /** Models of a type whose provider has working credentials. */
  getAvailableOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  /** One catalog entry, or undefined. */
  getModelOfType(type: ModelType, provider: string, id: string): Promise<ModelInfo | undefined>;
  /** Answer `context.questions` about `context.state`; answers are in `result.answers` by question ID. */
  classify(model: Pick<ModelInfo, "provider" | "id">, context: ClassifierContext): Promise<ClassifierResult>;
  /** Generate images from `context.input` text and image blocks; show `result.output` blocks with image(). Can take minutes. */
  generateImages(model: Pick<ModelInfo, "provider" | "id">, context: ImagesContext, options?: ImagesOptions): Promise<ImagesResult>;
};
```

`classify()` and `generateImages()` use only the `provider` and `id` of `model`, so `{ provider, id }` works as well. They do not throw on provider errors: check `stopReason` and `errorMessage`. At most four such calls run at once per script; more calls wait for a free slot, so `Promise.all()` over many items is fine. Their usage is added to the `codemode` tool result and counts toward the session cost.

Model IDs differ between providers, for example `typesafe/jev-latest` and `openrouter/typesafe/jev-1.13`. Use `models.getAvailableOfType(type)` to find the IDs that work with the current credentials.

The `codemode` description tells the model to read this reference before it uses `models`, and names it as `docs/codemode.md`, never by its absolute path. The pi package folder differs per installed release, and a changed description declares the tool again. The system prompt's `docs` section names the package folder. Where that section is absent, for example with a custom system prompt, `models.docs()` returns the path.

### Classify

```ts
interface ClassifierContext {
  /** The data to classify. */
  state: Record<string, unknown>;
  /** Images judged together with `state`. Only models whose `input` includes "image" accept them. */
  images?: { type: "image"; data: string; mimeType: string }[];
  /** Questions by ID. One call answers all of them. */
  questions: Record<string, ClassifierQuestion>;
}

type ClassifierQuestion =
  /** Pick one label. `criteria` maps each label to what it means. */
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  /** Score on an ordered scale. `criteria` describes each level, lowest first. */
  | { type: "score"; instructions: string; criteria: string[] }
  /** Yes or no. */
  | { type: "bool"; instructions: string; criteria: { true: string; false: string } };

interface ClassifierResult {
  provider: string;
  model: string;
  /** Answers by question ID. */
  answers: Record<string, ClassifierAnswer>;
  usage?: ModelUsage;
  /** Provider-specific response ID when reported, such as OpenRouter's generation ID. */
  responseId?: string;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
}

type ClassifierAnswer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  /** `score` is the expected level index, from 0 to `criteria.length - 1`. */
  | { type: "score"; score: number; confidence: number }
  /** Probability of `true`. */
  | { type: "bool"; probability: number };

/** Token counts and cost in USD, when the service reports them. */
type ModelUsage = { input: number; output: number; totalTokens: number; cost: { total: number } };
```

Classify several items by calling `classify()` once per item. This script sorts feedback messages, for example ones a tool returned earlier in the script:

```js
const jev = await models.getModelOfType("classifier", "typesafe", "jev-latest");
const results = await Promise.all(
  messages.map((message) =>
    models.classify(jev, {
      state: { message },
      questions: {
        sentiment: {
          type: "choice",
          instructions: "How does the user feel about the product?",
          criteria: { positive: "Satisfied or happy", negative: "Unhappy or frustrated", neutral: "Neither" },
        },
        urgency: {
          type: "score",
          instructions: "How urgently does this need a reply?",
          criteria: ["no reply needed", "reply this week", "reply today"],
        },
      },
    }),
  ),
);
return results.map((result, i) =>
  result.stopReason === "stop"
    ? { message: messages[i], sentiment: result.answers.sentiment.choice, urgency: result.answers.urgency.score }
    : { message: messages[i], error: result.errorMessage },
);
```

Decision models whose `input` includes `"image"` also judge images. `tools.read()` returns an image file as an image block that `images` accepts. Other decision models return an error result when `images` is not empty.

```js
const luna = await models.getModelOfType("classifier", "openai", "gpt-6-luna");
const photo = await tools.read({ path: "screenshot.png" });
const result = await models.classify(luna, {
  state: { task: "Settings page redesign" },
  images: [photo],
  questions: {
    broken: {
      type: "bool",
      instructions: "Does the screenshot show a broken layout?",
      criteria: { true: "Overlapping, cut-off, or misaligned elements", false: "Clean layout" },
    },
  },
});
```

### Generate images

```ts
interface ImagesContext {
  /** The prompt as text blocks, plus image blocks to edit or use as references. */
  input: (TextBlock | ImageBlock)[];
}

interface ImagesOptions {
  /** Desired aspect ratio, e.g. `"1:1"`, `"16:9"`, `"4:3"`, `"9:16"`. */
  aspectRatio?: string;
  /** Desired resolution: `"1K"`, `"2K"` or `"4K"`. Pixel dimensions such as `"1024x1536"` are not supported. */
  size?: string;
}

interface ImagesResult {
  provider: string;
  model: string;
  /** Generated images, and text blocks for models that also return text. */
  output: (TextBlock | ImageBlock)[];
  usage?: ModelUsage;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
}

type TextBlock = { type: "text"; text: string };
/** `data` is base64. */
type ImageBlock = { type: "image"; data: string; mimeType: string };
```

Options must be non-empty strings. Pi trims whitespace. Supported values depend on the model; the provider may return an error for an unsupported value. Unknown option keys throw.

Show generated images with `image(block)`. Do not print `data` with `text()`, `console`, or `return`: it is large and the model cannot read it as text. `image()` also saves each image to a temp file and puts its path in the result, so a later turn can copy or move the file.

```js
// @options: {"timeout_ms": 300000}
const googleImages = await models.getAvailableOfType("image", "google");
const painter = googleImages.find((model) => model.id === "gemini-nano-banana-2.1") ?? googleImages[0];
if (!painter) return "No Google image model is available with current credentials.";
const result = await models.generateImages(painter, {
  input: [{ type: "text", text: "A red fox in the snow, watercolor" }],
}, { aspectRatio: "16:9", size: "2K" });
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) {
  if (block.type === "image") image(block);
  else text(block.text);
}
```

## Limits

- A script's VM has 256 MB of memory. Running out throws `InternalError: out of memory`; filter or aggregate large data instead of accumulating it.
- On Bun, stopping a script or reaching its deadline ends the call promptly, but a built-in that does not poll QuickJS's interrupt handler can keep computing in its worker until it returns.
- At most two codemode workers may be alive across all sessions in one pi process; `PI_CODEMODE_MAX_WORKERS` changes the limit. A cancelled worker occupies its slot until it exits. At capacity, new scripts wait for a free worker in arrival order. A script that gets no worker within 60 seconds, or before its `timeout_ms`, fails without running.
- A script that waits on a promise that can never settle (no tool call pending) fails immediately, since there are no timers.
- Scripts cannot start other `codemode` scripts.
