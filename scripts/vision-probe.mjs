// vision-probe.mjs — 连通性探针：不装插件也能验证 LM Studio 视觉端点可用
// 用法: node vision-probe.mjs <图片路径>
// 环境变量: LMSTUDIO_BASE_URL / LMSTUDIO_API_KEY / LMSTUDIO_VISION_MODEL
import fs from "node:fs";

const imagePath = process.argv[2];
if (!imagePath) {
  console.error("usage: node vision-probe.mjs <image path>");
  process.exit(1);
}
const baseUrl = process.env.LMSTUDIO_BASE_URL || "http://127.0.0.1:1234";
const apiKey = process.env.LMSTUDIO_API_KEY || "";
const model = process.env.LMSTUDIO_VISION_MODEL || "qwen3-vl-8b-instruct-abliterated-v2.0";

const b64 = fs.readFileSync(imagePath).toString("base64");
console.log("file bytes:", fs.statSync(imagePath).size, "base64 chars:", b64.length);

const res = await fetch(`${baseUrl}/v1/chat/completions`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  },
  body: JSON.stringify({
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
          { type: "text", text: "只回复两个字：成功" },
        ],
      },
    ],
    max_tokens: 32,
    temperature: 0.3,
  }),
});
console.log("HTTP", res.status);
const j = await res.json();
console.log(JSON.stringify(j).slice(0, 400));
