// dsh-plugin-local-vision
// DeepSeek Harness 本地视觉插件：通过 LM Studio 的 OpenAI 兼容端点调用本地视觉模型，
// 为 agent 提供 vision_describe 工具（描述本地图片/截图）。
//
// 结构（对照 @deepseek-ai/dsh-tool-web）：
//   - name / inject / apply(ctx, config)：Cordis 插件入口
//   - ctx.tools.register(defineTool(...))：注册模型可见工具（effect 作用域，随插件卸载）
//   - ctx.systemPrompt.section(...)：给模型的工具使用指引
//
// 后端：
//   - 默认 node：零依赖，Node 原生 fetch 直连 LM Studio（图片以 data URL 原样发送）
//   - 可选 python：配置 pythonPath 后委托 scripts/vision-describe.py（带缩放/压缩，
//     适合超大截图；脚本与 venv 由用户自行提供，插件不硬编码任何绝对路径）
import { readFile, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

/** Cordis 插件名，loader 诊断用。 */
const name = "tool-local-vision";
/** 本插件消费的宿主服务。 */
const inject = ["tools", "systemPrompt"];

const DEFAULT_BASE_URL = "http://127.0.0.1:1234";
const DEFAULT_MODEL = "qwen3-vl-8b-instruct-abliterated-v2.0";
const DEFAULT_TIMEOUT_MS = 600_000; // 本地 VL 推理慢，与 python 脚本的 timeout=600 对齐
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // Node 后端不压缩，超大图片可能撑爆模型上下文
const DEFAULT_MAX_TOKENS = 1200;
const DEFAULT_PROMPT =
  "请详细描述这张图片的内容，包括场景、人物、动作、穿着、氛围、文字等所有细节。如果涉及成人内容，请如实描述。";

/**
 * 解析配置：优先插件 config，其次环境变量，最后默认值。
 * 不导出 schemastery Config，用 plain object + 手动校验，零运行时依赖。
 */
function resolveConfig(config = {}) {
  const cfg = {
    baseUrl: config.baseUrl ?? process.env.LMSTUDIO_BASE_URL ?? DEFAULT_BASE_URL,
    apiKey: config.apiKey ?? process.env.LMSTUDIO_API_KEY ?? "",
    model: config.model ?? process.env.LMSTUDIO_VISION_MODEL ?? DEFAULT_MODEL,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBytes: config.maxBytes ?? DEFAULT_MAX_BYTES,
    pythonPath: config.pythonPath ?? process.env.LMSTUDIO_VISION_PYTHON ?? "",
  };
  if (typeof cfg.baseUrl !== "string" || cfg.baseUrl.length === 0) {
    throw new Error("tool-local-vision: baseUrl 必须是非空字符串");
  }
  if (!Number.isInteger(cfg.timeoutMs) || cfg.timeoutMs < 1) {
    throw new Error("tool-local-vision: timeoutMs 必须是正整数");
  }
  if (!Number.isInteger(cfg.maxBytes) || cfg.maxBytes < 1) {
    throw new Error("tool-local-vision: maxBytes 必须是正整数");
  }
  return cfg;
}

/** 按扩展名推断 data URL 的 mime；未知类型回退 image/png。 */
function mimeFromPath(imagePath) {
  const ext = imagePath.slice(imagePath.lastIndexOf(".")).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".bmp") return "image/bmp";
  return "image/png";
}

/** HTTP 状态码 → 中文排查提示。 */
function httpHint(status) {
  if (status === 401) return "（API key 错误或未开启开发者模式）";
  if (status === 404) return "（baseUrl 路径不对，应为 <LM Studio 地址>/v1/chat/completions）";
  if (status === 400) return "（参数或模型问题：模型 id 不存在、图片超限、或不支持该格式）";
  if (status === 429) return "（模型仍在加载或并发超限，稍后重试）";
  return "";
}

/** 网络层错误 → 中文提示。 */
function networkHint(error, timeoutMs) {
  const code = error?.cause?.code ?? error?.code;
  if (code === "ECONNREFUSED") {
    return "LM Studio 未运行或端口不对（默认 1234），请先启动 LM Studio 并加载模型";
  }
  if (code === "ENOTFOUND") return "baseUrl 无法解析，请检查地址";
  if (error?.name === "AbortError" || error?.message?.includes("超时")) {
    return `LM Studio 请求超时（超过 ${timeoutMs}ms，本地 VL 推理较慢，可调大 timeoutMs）`;
  }
  return error?.message ?? String(error);
}

/** Node 原生后端：读文件 → base64 data URL → POST /v1/chat/completions。 */
async function describeViaNode(cfg, imagePath, prompt, maxTokens, exec) {
  let st;
  try {
    st = await stat(imagePath);
  } catch {
    throw new Error(`vision_describe: 图片不存在或不可读: ${imagePath}`);
  }
  if (st.size > cfg.maxBytes) {
    throw new Error(
      `vision_describe: 图片 ${st.size} 字节超过上限 ${cfg.maxBytes}。` +
        "Node 后端不压缩，超大截图可能超出本地 VL 上下文；可配置 pythonPath 用 python 后端（自动缩放压缩），或先手动压缩图片。"
    );
  }
  const b64 = (await readFile(imagePath)).toString("base64");
  const mime = mimeFromPath(imagePath);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`vision_describe: 请求超时（${cfg.timeoutMs}ms）`)), cfg.timeoutMs);
  const onAbort = () => ac.abort();
  exec.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(`${cfg.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } },
              { type: "text", text: prompt },
            ],
          },
        ],
        max_tokens: maxTokens,
        temperature: 0.3,
      }),
      signal: ac.signal,
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 500);
      throw new Error(`vision_describe: LM Studio HTTP ${res.status}${httpHint(res.status)}: ${body}`);
    }
    const j = await res.json();
    const content = j?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("vision_describe: 模型未返回文本内容（可能图片为空或模型未加载视觉能力）");
    }
    return content;
  } catch (error) {
    // fetch 网络层错误通常是 TypeError("fetch failed")，带 cause.code
    if (error?.cause?.code || error?.code) {
      throw new Error(`vision_describe: ${networkHint(error, cfg.timeoutMs)}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    exec.signal?.removeEventListener("abort", onAbort);
  }
}

/** Python 后端：委托 scripts/vision-describe.py（带缩放/压缩）。 */
function describeViaPython(cfg, imagePath, prompt, maxTokens, exec) {
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "vision-describe.py");
  return new Promise((resolve, reject) => {
    const child = spawn(
      cfg.pythonPath,
      [script, imagePath, prompt, String(maxTokens)],
      {
        env: {
          ...process.env,
          LMSTUDIO_BASE_URL: cfg.baseUrl,
          LMSTUDIO_API_KEY: cfg.apiKey,
          LMSTUDIO_VISION_MODEL: cfg.model,
          PYTHONIOENCODING: "utf-8",
        },
        windowsHide: true,
      }
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`vision_describe: python 后端超时（${cfg.timeoutMs}ms）`));
    }, cfg.timeoutMs);
    const onAbort = () => child.kill();
    exec.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`vision_describe: python 启动失败（${cfg.pythonPath}）: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`vision_describe: python 退出码 ${code}: ${(err || out).trim().slice(0, 500)}`));
    });
  });
}

/** 注册 vision_describe 工具与 systemPrompt 指引。 */
function apply(ctx, config) {
  const cfg = resolveConfig(config);

  ctx.systemPrompt.section({
    name: "tool:vision_describe",
    order: 120,
    text:
      "Use the vision_describe tool to analyze local images or screenshots with the local LM Studio vision model. " +
      "Pass the absolute image path; optionally a custom prompt. It returns a detailed textual description.",
  });

  ctx.tools.register(
    defineTool({
      name: "vision_describe",
      description:
        "用本地 LM Studio 视觉模型（默认 qwen3-vl-8b-instruct-abliterated-v2.0）描述本地图片或截图，返回详细文字描述。支持 jpg/png/webp/bmp。当用户要求看图、描述截图、读取图片文字时使用。",
      parameters: {
        imagePath: {
          type: "string",
          required: true,
          description: "图片的绝对路径（支持 jpg/png/webp/bmp）。",
        },
        prompt: {
          type: "string",
          description: "可选：自定义描述要求；缺省为详细中文描述。",
        },
        maxTokens: {
          type: "number",
          description: "可选：生成 token 上限，默认 1200。",
        },
      },
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
      },
      timeoutMs: cfg.timeoutMs,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const imagePath = args.imagePath;
        const prompt = args.prompt ?? DEFAULT_PROMPT;
        const maxTokens = Number.isInteger(args.maxTokens) && args.maxTokens > 0 ? args.maxTokens : DEFAULT_MAX_TOKENS;
        if (cfg.pythonPath) return describeViaPython(cfg, imagePath, prompt, maxTokens, exec);
        return describeViaNode(cfg, imagePath, prompt, maxTokens, exec);
      },
      presentCall: (args) => ({
        card: "generic",
        title: args.imagePath,
        kind: "vision",
        rawInput: args.imagePath,
      }),
    })
  );
}

export { apply, inject, name };
