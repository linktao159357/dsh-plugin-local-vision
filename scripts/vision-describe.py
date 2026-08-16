# -*- coding: utf-8 -*-
"""
vision-describe.py — 调用本地 LM Studio 视觉模型描述图片（参考后端，带缩放/压缩）
用法:
  python vision-describe.py <图片路径> [提示词] [max_tokens]

环境变量:
  LMSTUDIO_BASE_URL      默认 http://127.0.0.1:1234
  LMSTUDIO_API_KEY       LM Studio 开发者模式的 API key
  LMSTUDIO_VISION_MODEL  默认 qwen3-vl-8b-instruct-abliterated-v2.0

依赖: httpx, Pillow（pip install httpx pillow）
注意: 不要硬编码解释器绝对路径；由调用方（插件 config.pythonPath / 用户环境）提供。
"""
import base64
import io
import os
import sys
from pathlib import Path

import httpx
from PIL import Image, ImageOps

BASE_URL = os.environ.get("LMSTUDIO_BASE_URL", "http://127.0.0.1:1234")
API_KEY = os.environ.get("LMSTUDIO_API_KEY", "")
MODEL = os.environ.get("LMSTUDIO_VISION_MODEL", "qwen3-vl-8b-instruct-abliterated-v2.0")

DEFAULT_PROMPT = (
    "请详细描述这张图片的内容，包括场景、人物、动作、穿着、氛围、文字等所有细节。"
    "如果涉及成人内容，请如实描述。"
)


def encode_image(image_path: str, max_dim: int = 2048, quality: int = 88):
    """读取本地图片，压缩后转 base64。返回 (mime, base64_data)。"""
    p = Path(image_path)
    if not p.exists():
        raise FileNotFoundError(f"文件不存在: {image_path}")
    ext = p.suffix.lower()
    with Image.open(p) as img:
        img = ImageOps.exif_transpose(img)
        if img.mode in ("RGBA", "P", "LA"):
            img = img.convert("RGB")
        if max(img.size) > max_dim:
            ratio = max_dim / max(img.size)
            img = img.resize(
                (max(1, int(img.width * ratio)), max(1, int(img.height * ratio))),
                Image.LANCZOS,
            )
        buf = io.BytesIO()
        fmt = "PNG" if ext == ".png" else "JPEG"
        img.save(buf, format=fmt, quality=quality)
        mime = "image/png" if fmt == "PNG" else "image/jpeg"
        return mime, base64.b64encode(buf.getvalue()).decode()


def main():
    if len(sys.argv) < 2:
        print("用法: python vision-describe.py <图片路径> [提示词] [max_tokens]")
        sys.exit(1)
    image_path = sys.argv[1]
    prompt = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_PROMPT
    max_tokens = int(sys.argv[3]) if len(sys.argv) > 3 else 1200

    try:
        mime, b64 = encode_image(image_path)
    except Exception as e:
        print(f"图片读取失败: {e}")
        sys.exit(1)

    payload = {
        "model": MODEL,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
                    {"type": "text", "text": prompt},
                ],
            }
        ],
        "max_tokens": max_tokens,
        "temperature": 0.3,
    }
    headers = {"Authorization": f"Bearer {API_KEY}"} if API_KEY else {}
    try:
        # trust_env=False: 忽略系统代理环境变量，本地 LM Studio 直连
        with httpx.Client(trust_env=False) as client:
            r = client.post(f"{BASE_URL}/v1/chat/completions", json=payload, headers=headers, timeout=600)
        r.raise_for_status()
        print(r.json()["choices"][0]["message"]["content"])
    except httpx.HTTPStatusError as e:
        print(f"LM Studio 请求失败 (HTTP {e.response.status_code}): {e.response.text[:500]}")
        sys.exit(1)
    except Exception as e:
        print(f"调用 LM Studio 出错: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
