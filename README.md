# n8n-nodes-hiapi

This is an [n8n](https://n8n.io/) community node for [HiAPI](https://hiapi.ai), a single asynchronous API for image, video, audio, 3D and text generation models (FLUX, GPT Image, Nano Banana, Seedance, Qwen TTS and many more).

Submit one task, get a task ID, and HiAPI runs the generation. The node can wait for you or hand the task ID back so you can poll later.

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/n8n-community-license/) workflow automation platform.

[Installation](#installation) · [Operations](#operations) · [Credentials](#credentials) · [Usage](#usage) · [Models and pricing](#models-and-pricing) · [Compatibility](#compatibility) · [Development](#development) · [中文说明](#中文说明)

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation.

In short, on a self-hosted n8n open **Settings → Community Nodes → Install** and enter:

```
n8n-nodes-hiapi
```

The package has no runtime dependencies and works on n8n Cloud (verified).

## Credentials

Create an API key in your HiAPI dashboard, then in n8n create a **HiAPI API** credential:

| Field | Value |
| --- | --- |
| API Key | your `sk-...` key, sent as `Authorization: Bearer <key>` |
| Base URL | `https://api.hiapi.sh` (only change it for a proxy / gateway) |

The **Test** button calls `GET /v1/account/balance`, which is free and does not consume credits.

## Operations

The node has three operations:

### Create Task

Submits `POST /v1/tasks` and returns the task.

| Parameter | Meaning |
| --- | --- |
| Model | Dropdown loaded live from the public HiAPI catalog (`models.json`). Only online models that use the asynchronous task API are listed; every entry shows its category and starting price, e.g. `[IMAGE] Nano Banana 2 — from $0.018 per image`. A bundled snapshot keeps the list available offline. |
| Prompt | Main instruction. Sent as `input.prompt`, or `input.text` for speech models like Qwen TTS. Models without a prompt/text input (background removal, try-on, upscale, …) ignore it. |
| Input Image Binary Property | Comma separated binary properties of the input item (e.g. `data` or `image1,image2`). Files are uploaded to HiAPI (free) and filled into the model's image fields — see [Images from binary data](#images-from-binary-data). |
| Wait for Completion | On (default): polls every 5 seconds and returns the output list. Off: returns the task ID right away. |
| Download Result Files | Also downloads generated files into n8n binary data (`data`, `data2`, …). HiAPI result URLs expire, so enable this when you need the file later. |
| Max Download Size (MB) | Files above this size are not downloaded; the output keeps their URL in `skippedDownloads` (default 200, 0 = no limit). |
| Additional Fields → Input Parameters (JSON) | All remaining model inputs as JSON, e.g. `{"resolution": "1K", "aspect_ratio": "16:9"}`. See each model's documentation on hiapi.ai for the supported fields. |
| Additional Fields → Callback URL | Optional webhook URL that HiAPI calls when the task finishes. |
| Additional Fields → Idempotency Key | Optional override for the generated key (see [Reliability details](#reliability-details)). |
| Additional Fields → Poll Interval / Timeout | Poll interval (default 5 s) and wait budget (0 = auto: 10 min for image/audio, 30 min for video/3D). |

When the task fails, the node surfaces HiAPI's own `error.message`. When the wait budget runs out the task is **not** marked as failed: you get the current status, the task ID and a `hint`, and you can fetch the result later with **Get Task**.

### Get Task

`GET /v1/tasks/{id}` — returns status (`queued`, `handling`, `archiving`, `success`, `fail`), the output list, and optionally downloads the files as binary.

### Get Balance

`GET /v1/account/balance` — returns `balance_usd`, `used_usd` and `currency` of the connected account.

## Usage

1. Add a **HiAPI** node, choose **Create Task**.
2. Pick a model, type a prompt, and (optionally) add `Input Parameters (JSON)`.
3. Execute the workflow. With **Wait for Completion** the output item contains:

```json
{
  "taskId": "task_...",
  "status": "success",
  "output": [
    { "artifactId": "art_...", "url": "https://...", "type": "image", "expireAt": "..." }
  ],
  "elapsedSeconds": 6.4
}
```

For long-running videos, turn **Wait for Completion** off, then poll with a Wait node and **Get Task** (`taskId` from the previous node). See `examples/02-video-nowait-get-task.json`.

### Images from binary data

n8n usually hands images around as binary data. Put the binary property names into **Input Image Binary Property** and the node does the rest:

1. each file is uploaded with `POST /v1/uploads` (authenticated, free, no credits),
2. the returned URLs are written into the image fields the selected model declares in the HiAPI catalog,
3. values you already set in `Input Parameters (JSON)` are never overwritten.

Mapping rules (same as the HiAPI ComfyUI plugin): array fields such as `image_urls`, `image_input` or `input_urls` receive every uploaded file; single-image fields such as `image_url` or `first_frame_url` take one file each in catalog order; `video_url`, `audio_url` and other media fields are never filled with images. Models without an image field reject the upload instead of silently ignoring it.

Typical image-to-image flow: **Create Task** (flux text-to-image, Download Result Files on) → **HiAPI** (Same model family image-to-image, Input Image Binary Property `data`). Or upload the result of any other node, e.g. Google Drive / S3 / HTTP Request.

### Reliability details

![HiAPI node configuration panel](https://raw.githubusercontent.com/HiAPIAI/n8n-nodes-hiapi/main/docs/node-panel.png)

The model dropdown is generated from the live catalog and shows the category and the starting price of every model:

![HiAPI model dropdown with categories and prices](https://raw.githubusercontent.com/HiAPIAI/n8n-nodes-hiapi/main/docs/model-dropdown.png)

Ready-made workflows live in [`examples/`](./examples):

| File | What it does |
| --- | --- |
| `01-image-wait.json` | Create an image, wait for it, download it as binary |
| `02-video-nowait-get-task.json` | Create a video without waiting, poll with Get Task |
| `03-account-balance.json` | Read the account balance |
| `04-image-to-image-from-binary.json` | Text-to-image, then image-to-image using the generated binary |

Import them with **Workflow menu → Import from File**, then select your HiAPI credential.

### Reliability details

- **Idempotency:** one generation gets one `Idempotency-Key`, derived from the execution ID, node name, item index and run index (SHA-256 prefix). n8n's **Retry On Fail**, item retries inside the same execution, and the node's own HTTP retries all reuse the key, so HiAPI replays the original task instead of charging twice. A new execution — manual re-run, "Retry execution", or a different item/run — produces a new key, because that is a new (paid) generation. Uploaded images are cached in-process per key and file bytes for one hour, so a retried run submits the same request body instead of a freshly uploaded URL (otherwise HiAPI answers 422). If HiAPI still reports an idempotency mismatch, the error says the task was already created, that the run was not charged twice and where to look for it. A create request that gets 409 ("still processing") is retried with the same key for up to 60 seconds (honouring `Retry-After`) until HiAPI replays the task. The key used is returned as `idempotencyKey` and can be overridden with **Additional Fields → Idempotency Key**.
- **Manual Idempotency Key:** when you set **Additional Fields → Idempotency Key**, use a value that stays the same across retries — never an expression that changes on every run (for example `{{$now}}` or a random UUID). A changing key defeats the replay protection and can charge the same generation twice.
- **No execution ID:** n8n does not expose an execution ID in single-step manual executions. There the node falls back to a random key per call, so **Retry On Fail or a manual re-run of that step creates a new task** (and a new charge) rather than replaying the previous one. Run the whole workflow (or use a fixed custom Idempotency Key) when you need retry safety.
- 408/425/429/5xx and network errors are retried up to four times with backoff; 4xx errors are not retried. Status polling survives a few short network drops and a brief 404 right after creation (30 s grace).
- On timeout the task is not a failure: the item carries `taskId`, `status` and a `hint`, so **Get Task** can fetch the result later.
- Result downloads retry transient CDN errors and are size-checked (HEAD) before loading into memory.
- `continueOnFail` is supported: failing items return `{ "error": "<HiAPI message>", "taskId": "..." }` (task ID included once the task exists) and the workflow keeps running.
- The node can be used as a tool by the AI Agent node (`usableAsTool`).

## Models and pricing

The model dropdown and the supported inputs come from the public catalog at <https://hiapi.ai/docs/models.json>, which is updated whenever HiAPI adds a model — no node upgrade needed. The node filters to `availability: online` and `protocol: tasks`.

At execution time the node also uses the live catalog to decide where prompt/text and uploaded images go, so newly listed models work without a new release. This package bundles a snapshot (`nodes/HiApi/models.snapshot.json`) that is only used when the catalog cannot be fetched; refresh it before a release with:

```bash
npm run models:snapshot
```

**Billing:** every task is charged by HiAPI on your HiAPI account according to the current prices on <https://hiapi.ai/en/pricing>. The price shown in the dropdown is the published "from" price of the model; parameters such as resolution, duration or quality change the final charge. Get Balance is free.

## Compatibility

- Requires n8n with `n8nNodesApiVersion` 1 (any current n8n 1.x/2.x release).
- Node.js 20+.
- No runtime dependencies; only `n8n-workflow` as a peer dependency.

## Development

```bash
npm install
npm run build      # n8n-node build
npm run lint       # n8n-node lint
npm test           # vitest, mocked HTTP
npm run dev        # n8n-node dev (n8n with this node linked)
```

## Resources

- [HiAPI documentation](https://hiapi.ai/en/docs/api-references)
- [HiAPI API reference: create task](https://hiapi.ai/en/docs/api-references/media-generation/create-task)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/community-nodes/)
- [Support](https://hiapi.ai) — for issues with this node open a GitHub issue, for account or billing questions contact HiAPI support.

## 中文说明

HiAPI 是一个统一的异步生成接口：图片、视频、音频、3D 和文本模型都走 `POST /v1/tasks`，用任务号取结果。这个 n8n 社区节点把整套流程包成三个操作：

- **Create Task**：选模型（下拉列表实时来自 HiAPI 公开模型清单，显示分类和起价）、填提示词，其余参数用 `Input Parameters (JSON)` 传。可以打开 **Wait for Completion** 直接等结果，也可以关掉、拿任务号稍后用 **Get Task** 取。图片是 n8n 二进制数据时，把字段名（如 `data`，多张用逗号分隔）填进 **Input Image Binary Property**，节点会先免费上传到 HiAPI 再自动填进该模型的图片字段（数组字段收全部图片，单图字段按顺序各取一张；`Input Parameters` 里已经写的值不会被覆盖）。
- **Get Task**：按任务号查状态与结果。
- **Get Balance**：查账户余额，免费。

凭据只需填 API Key（`Authorization: Bearer`），Base URL 默认 `https://api.hiapi.sh`。**Test** 按钮调用余额接口，不扣费。

要点：

- 结果文件勾选 **Download Result Files** 会下载成 n8n 二进制数据；HiAPI 的临时链接会过期，需要长期保留时请打开。**Max Download Size (MB)** 默认 200，超限的文件只保留 URL（写进 `skippedDownloads`），避免大视频把 n8n 内存打爆。
- 幂等：`Idempotency-Key` 由执行 ID、节点名、item 序号和 run 序号派生（SHA-256 前 32 位）。n8n 的 **Retry On Fail**、同一次执行内的重试和节点内部 HTTP 重试都复用同一个 key，HiAPI 会按原任务重放，不会重复扣费；手动重跑或「重试执行」是新执行 = 新生成、会重新计费（可用 **Idempotency Key** 字段手动指定）。上传的图片会按「key + 文件字节」在进程内缓存 1 小时，重试时提交的 body 不变（否则 HiAPI 会 422）；真遇到 422 幂等冲突时，报错会说明任务已创建、没有重复扣费，并提示到 HiAPI 控制台按时间找回。建单遇到 409（上一次请求还在处理）会用同一个 key 按 `Retry-After` 最多重试 60 秒，直到拿到重放的 200。实际使用的 key 会输出为 `idempotencyKey`。
- 手动指定 **Idempotency Key** 时，必须用每次重试都不变的值：不要用 `{{$now}}`、随机 UUID 这类每次运行都会变的表达式，否则会绕过重放保护、可能重复扣费。
- n8n 手动「单步执行」拿不到 execution ID，此时 key 回退为随机值：**对该步骤开 Retry On Fail 或手动重跑会创建新任务（重新计费）**，不会重放上一次的任务；需要重试安全时请跑整条工作流，或手填一个固定的 Idempotency Key。
- 超时不判失败：会返回当前状态、任务号和提示，稍后用任务号仍能取回结果。
- 失败信息直接透出 HiAPI 的 `error.message`；支持 `continueOnFail`，任务已创建时错误 item 仍带 `taskId`。
- 计费按 HiAPI 官网实时价格从你的 HiAPI 账户扣除，下拉里的价格是模型的起价。
- 可作为 AI Agent 的 tool 使用。

示例工作流在 [`examples/`](./examples)，导入后选自己的 HiAPI 凭据即可运行。

---

MIT © HiAPI
