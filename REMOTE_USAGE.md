# Llama.cpp Server 远程调用说明

## 服务地址

| 服务 | 地址 | 端口 | 访问限制 |
|------|------|------|----------|
| 管理界面 | `http://<服务器IP>:7333` | 7333 | 仅允许 127.0.0.1 和 192.168.220.189 |
| 推理 API | `http://<服务器IP>:7080` | 7080 | 仅允许 127.0.0.1 和 192.168.220.189 |

> 注意：Windows 防火墙已配置，仅上述 IP 可访问这两个端口。

---

## 管理界面

在浏览器中访问：

```
http://<服务器IP>:7333
```

功能：
- 查看服务器运行状态
- 启动 / 停止 / 切换模型
- 注册和管理模型文件
- 查看 PM2 进程状态和日志

---

## 推理 API（OpenAI 兼容）

模型启动后，远程程序可直接调用 llama-server 的 OpenAI 兼容接口。

### 1. 获取可用模型

```bash
curl http://<服务器IP>:7080/v1/models
```

### 2. 非流式对话

```bash
curl http://<服务器IP>:7080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Gemma-4-12B-OBLITERATED-Q4_K_M",
    "messages": [
      {"role": "user", "content": "你好"}
    ],
    "max_tokens": 2048,
    "temperature": 0.7,
    "top_p": 0.9
  }'
```

### 3. 流式对话（SSE）

```bash
curl http://<服务器IP>:7080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Gemma-4-12B-OBLITERATED-Q4_K_M",
    "messages": [
      {"role": "user", "content": "你好"}
    ],
    "max_tokens": 2048,
    "temperature": 0.7,
    "stream": true
  }'
```

Python 示例：

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://<服务器IP>:7080/v1",
    api_key="not-needed"
)

response = client.chat.completions.create(
    model="Gemma-4-12B-OBLITERATED-Q4_K_M",
    messages=[{"role": "user", "content": "你好"}],
    stream=True,
    max_tokens=2048
)

for chunk in response:
    content = chunk.choices[0].delta.content
    if content:
        print(content, end="")
```

---

## 通过管理 API 启动模型

如果模型未运行，可先通过管理接口启动：

```bash
curl http://<服务器IP>:7333/api/start \
  -H "Content-Type: application/json" \
  -d '{
    "modelName": "Gemma-4-12B-OBLITERATED-Q4_K_M",
    "gpuLayers": 99,
    "threads": 16,
    "contextSize": 32768
  }'
```

常用管理接口：

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/status` | GET | 查看当前运行状态 |
| `/api/models` | GET | 列出已注册模型 |
| `/api/start` | POST | 启动模型（自动切换） |
| `/api/stop` | POST | 停止当前模型 |
| `/api/config` | GET | 查看当前配置 |

---

## 默认参数

- GPU 层数：99
- 线程数：16
- 上下文长度：32768

可在启动时通过请求体覆盖，或在管理界面修改每个模型的推荐参数。

---

## 启动服务

在服务器上双击运行：

```
start.bat
```

或使用 PM2 后台运行（推荐用于长期运行）：

1. 打开管理界面 `http://<服务器IP>:7333`
2. 在"PM2 进程管理"面板点击"启动后台服务"
3. PM2 会自动接管，关闭浏览器和终端后服务仍保持运行

---

## 故障排查

### 端口无法访问

检查 Windows 防火墙规则是否放行来源 IP：

```powershell
Get-NetFirewallRule -DisplayName "Llama*"
```

### 模型启动失败

查看 PM2 日志：

```bash
npx pm2 logs llama-api-server --nostream --lines 50
```

### 服务未运行

```bash
npx pm2 list
npx pm2 restart llama-api-server
```
