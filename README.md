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
| Prompt | Main instruction. Sent as `input.prompt`, or `input.text` for speech models like Qwen TTS. |
| Wait for Completion | On (default): polls every 5 seconds and returns the output list. Off: returns the task ID right away. |
| Download Result Files | Also downloads generated files into n8n binary data (`data`, `data2`, …). HiAPI result URLs expire, so enable this when you need the file later. |
| Additional Fields → Input Parameters (JSON) | All remaining model inputs as JSON, e.g. `{"resolution": "1K", "aspect_ratio": "16:9"}`. See each model's documentation on hiapi.ai for the supported fields. |
| Additional Fields → Callback URL | Optional webhook URL that HiAPI calls when the task finishes. |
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

![HiAPI node configuration panel](https://raw.githubusercontent.com/HiAPIAI/n8n-nodes-hiapi/main/docs/node-panel.png)

The model dropdown is generated from the live catalog and shows the category and the starting price of every model:

![HiAPI model dropdown with categories and prices](https://raw.githubusercontent.com/HiAPIAI/n8n-nodes-hiapi/main/docs/model-dropdown.png)

Ready-made workflows live in [`examples/`](./examples):

| File | What it does |
| --- | --- |
| `01-image-wait.json` | Create an image, wait for it, download it as binary |
| `02-video-nowait-get-task.json` | Create a video without waiting, poll with Get Task |
| `03-account-balance.json` | Read the account balance |

Import them with **Workflow menu → Import from File**, then select your HiAPI credential.

### Reliability details

- Every generated task gets its own `Idempotency-Key`. Network retries reuse that key, so a flaky connection can never create (or charge) the same task twice.
- 408/425/429/5xx and network errors are retried up to four times with backoff; 4xx errors are not retried. Status polling survives a few short network drops instead of failing the whole node.
- `continueOnFail` is supported: failing items return `{ "error": "<HiAPI message>" }` and the workflow keeps running.
- The node can be used as a tool by the AI Agent node (`usableAsTool`).

## Models and pricing

The model dropdown and the supported inputs come from the public catalog at <https://hiapi.ai/docs/models.json>, which is updated whenever HiAPI adds a model — no node upgrade needed. The node filters to `availability: online` and `protocol: tasks`.

This package bundles a snapshot (`nodes/HiApi/models.snapshot.json`) used only when the catalog cannot be fetched. Refresh it with:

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

- **Create Task**：选模型（下拉列表实时来自 HiAPI 公开模型清单，显示分类和起价）、填提示词，其余参数用 `Input Parameters (JSON)` 传。可以打开 **Wait for Completion** 直接等结果，也可以关掉、拿任务号稍后用 **Get Task** 取。
- **Get Task**：按任务号查状态与结果。
- **Get Balance**：查账户余额，免费。

凭据只需填 API Key（`Authorization: Bearer`），Base URL 默认 `https://api.hiapi.sh`。**Test** 按钮调用余额接口，不扣费。

要点：

- 结果文件勾选 **Download Result Files** 会下载成 n8n 二进制数据；HiAPI 的临时链接会过期，需要长期保留时请打开。
- 每次生成都会生成独立的 `Idempotency-Key`，网络重试不会重复提交、重复扣费；状态轮询遇到短暂断网会继续等，不会直接判失败。
- 超时不判失败：会返回当前状态、任务号和提示，稍后用任务号仍能取回结果。
- 失败信息直接透出 HiAPI 的 `error.message`；支持 `continueOnFail`。
- 计费按 HiAPI 官网实时价格从你的 HiAPI 账户扣除，下拉里的价格是模型的起价。
- 可作为 AI Agent 的 tool 使用。

示例工作流在 [`examples/`](./examples)，导入后选自己的 HiAPI 凭据即可运行。

---

MIT © HiAPI
