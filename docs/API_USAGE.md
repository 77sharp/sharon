# Llama.cpp Server 使用指南

## 基础信息

| 项目 | 值 |
|------|-----|
| 服务地址 | http://localhost:7333 |
| 管理界面 | 浏览器打开 http://localhost:7333 |
| SSH 端口 | 7322 (仅允许 192.168.220.189) |
| 默认模型 | Qwen3.5-9B-Q4_K_M |
| 上下文大小 | 32K (32768) |
| GPU 层数 | 50 |
| CPU 线程数 | 16 |

> **所有功能统一在 7333 一个端口**，无需分别访问多个端口。

---

## 安全架构

### 本机端口安全状态

| 端口 | 服务 | 访问限制 | 允许访问方 |
|------|------|----------|-----------|
| **7333** | llama API / Web UI | `0.0.0.0` + IP 白名单 | `127.0.0.1` + `192.168.220.189` |
| **7322** | SSH (OpenSSH) | Windows 防火墙规则 | 仅 `192.168.220.189` |
| **7080** | llama-server 原生端口 | 绑定 `127.0.0.1` | 仅本机 |

> ⚠️ 除上述白名单外，其他任何 IP 访问 7333/7322 都会被拒绝。

### 整体网络拓扑

```
┌─────────────────────────────────────┐     内网      ┌──────────────────┐
│  主机 A (.213) - 服务提供方          │ ◄──────────── │  主机 B (.189)    │
│                                     │              │                  │
│  :7333  API + WebUI                 │              │  ┌────────────┐   │
│         白名单: .213 + .189         │◄─── VM NAT   │  │ Linux VM   │   │
│  :7322  SSH                         │    转发      │  │ cpolar 公网 │   │
│         防火墙: 仅 .189             │              │  │ 端口转发    │   │
│  :7080  llama-server               │              │  └────────────┘   │
│         仅 127.0.0.1               │              │                  │
└─────────────────────────────────────┘              └──────────────────┘

  .213 = 192.168.220.213 (服务主机)
  .189 = 192.168.220.189 (远程主机, 内含 VM)
```

### 数据流

```
客户端 → 7333 (api-server.ts)
           ├─ 模型管理 / 系统监控 → 直接处理
           ├─ 聊天请求 → 转发到 7080 (llama-server) → 返回
           └─ tools/tool_calls → 透传 llama-server Jinja 模板引擎处理
```

---

## 一、启动服务

### 方式一：直接启动（前台运行）

```bash
cd D:\workspace\llama_cpp_server
node dist/api-server.js start
```

### 方式二：使用启动脚本（首次使用）

```bash
start.bat
```

> `start.bat` 会自动检测端口占用并处理冲突。

### 方式三：PM2 后台运行（推荐长期使用）

```bash
pm2 start ecosystem.config.cjs --name llama-server
pm2 status
pm2 logs llama-server
pm2 restart llama-server
pm2 stop llama-server
```

---

## 二、可用模型列表

当前已配置 **10 个模型**，全部支持工具调用（通过 llama.cpp Jinja 模板引擎）：

| 模型名称 | 大小 | 参数量 | 量化方式 | 工具调用 |
|----------|------|--------|----------|:------:|
| Qwen3.5-9B-Q4_K_M | 5.4GB | 9B | Q4_K_M | 原生 |
| Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M | 5.24GB | 9B | Q4_K_M | 原生 |
| Qwen3.5-9B-Uncensored-Q4_K_M | 6.23GB | 9B | Q4_K_M | 原生 |
| qwen2.5-7b-instruct-q4_k_m-00001-of-00002 | 3.72GB | 7B | Q4_K_M | 原生 |
| Qwen3.5-4B-Uncensored-HauhauCS-Aggressive-Q6_K | 3.23GB | 4B | Q6_K | 原生 |
| Qwen3.5-4B-Uncensored-HauhauCS-Aggressive-Q4_K_M | 2.52GB | 4B | Q4_K_M | 原生 |
| Gemma-4-E4B-Uncensored-HauhauCS-Aggressive-Q4_K_P | 5.00GB | 4B | Q4_K_P | 通用 |
| gemma-4-E4B-it-Q5_K_M | 5.11GB | 4B | Q5_K_M | 通用 |
| GLM-4.7-Flash-UD-TQ1_0 | 7.76GB | 4.7B | TQ1_0 | 通用 |
| GLM-4.7-Flash-Uncen-Hrt-NEO-CODE-MAX-imat-D_AU-IQ2_M | 9.61GB | 4.7B | IQ2_M | 通用 |

> - **原生**：llama.cpp 使用 Hermes 2 Pro 格式处理工具调用，更高效
> - **通用**：llama.cpp 使用 Generic handler 处理工具调用，兼容所有模型
> - 默认推荐：**Qwen3.5-9B-Q4_K_M**（平衡性能与速度）

---

## 三、API 接口完整说明

### 3.1 模型管理

#### 获取当前状态
```bash
curl http://localhost:7333/api/status
```
**响应：**
```json
{"running": true, "model": "Qwen3.5-9B-Q4_K_M"}
```

#### 获取模型列表（详细）
```bash
curl http://localhost:7333/api/models
```

#### 获取模型列表（OpenAI 格式）
```bash
curl http://localhost:7333/v1/models
```
**响应：**
```json
{
  "object": "list",
  "data": [
    {"id": "Qwen3.5-9B-Q4_K_M", "object": "model", "owned_by": "local"},
    ...
  ]
}
```

#### 启动模型
```bash
curl -X POST http://localhost:7333/api/start \
  -H "Content-Type: application/json" \
  -d '{"modelName": "Qwen3.5-9B-Q4_K_M"}'
```

**可选参数：**
```json
{
  "modelName": "Qwen3.5-9B-Q4_K_M",
  "gpuLayers": 50,
  "threads": 16,
  "contextSize": 32768
}
```

#### 停止模型
```bash
curl -X POST http://localhost:7333/api/stop
```

#### 切换模型（一键切换）
```bash
curl -X POST http://localhost:7333/api/switch \
  -H "Content-Type: application/json" \
  -d '{"modelName": "qwen2.5-7b-instruct-q4_k_m-00001-of-00002"}'
```

> 自动完成：停止当前模型 → 等待 2 秒 → 启动新模型

---

### 3.2 聊天接口（OpenAI 兼容 /v1/chat/completions）

所有聊天请求统一使用 `/v1/chat/completions` 端点，兼容 OpenAI SDK。

#### 非流式聊天
```bash
curl -X POST http://localhost:7333/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen3.5-9B-Q4_K_M",
    "messages": [{"role": "user", "content": "你好，请介绍一下自己"}],
    "max_tokens": 512,
    "temperature": 0.7
  }'
```

**响应：**
```json
{
  "id": "chatcmpl-1778145597614",
  "object": "chat.completion",
  "created": 1778145597,
  "model": "Qwen3.5-9B-Q4_K_M",
  "choices": [{
    "index": 0,
    "message": {"role": "assistant", "content": "你好！我是 Qwen..."},
    "finish_reason": "stop"
  }],
  "usage": {"prompt_tokens": 22, "completion_tokens": 15, "total_tokens": 37}
}
```

> `usage` 字段返回真实 token 统计，可用于计费和监控。

#### 流式聊天（SSE）
```bash
curl -X POST http://localhost:7333/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{"role": "user", "content": "写一首诗"}],
    "stream": true,
    "max_tokens": 256
  }'
```

**流式输出格式：**
```
data: {"id":"chatcmpl-xxx","object":"chat.completion.chunk","created":123,"model":"Qwen3.5-9B-Q4_K_M","choices":[{"index":0,"delta":{"content":"春"},"finish_reason":null}]}
data: {"id":"chatcmpl-xxx","object":"chat.completion.chunk","created":123,"model":"Qwen3.5-9B-Q4_K_M","choices":[{"index":0,"delta":{"content":"风"},"finish_reason":null}]}
data: {"id":"chatcmpl-xxx","object":"chat.completion.chunk","created":123,"model":"Qwen3.5-9B-Q4_K_M","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}
data: [DONE]
```

> 同一 completion 的所有 chunk 共享相同的 `id`，符合 OpenAI SSE 规范。

---

### 3.3 工具调用（Function Calling）

通过 llama.cpp 内置的 Jinja 模板引擎，所有 10 个模型均支持标准 OpenAI 格式的工具调用。

#### 发送工具调用请求
```bash
curl -X POST http://localhost:7333/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [{"role": "user", "content": "北京天气如何？"}],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "获取指定城市的当前天气",
        "parameters": {
          "type": "object",
          "properties": {
            "city": {"type": "string", "description": "城市名称"}
          },
          "required": ["city"]
        }
      }
    }],
    "max_tokens": 100,
    "temperature": 0
  }'
```

**模型返回 tool_calls：**
```json
{
  "id": "chatcmpl-xxx",
  "object": "chat.completion",
  "model": "Qwen3.5-9B-Q4_K_M",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "PjKJ9fWAUpzFiMs1O74vR5eNNZfWLfm0",
        "type": "function",
        "function": {
          "name": "get_weather",
          "arguments": "{\"city\": \"北京\"}"
        }
      }]
    },
    "finish_reason": "tool_calls"
  }],
  "usage": {"prompt_tokens": 85, "completion_tokens": 20, "total_tokens": 105}
}
```

#### 多轮工具调用（发送 tool result）
```bash
curl -X POST http://localhost:7333/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "messages": [
      {"role": "user", "content": "北京天气如何？"},
      {"role": "assistant", "content": null, "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "get_weather", "arguments": "{\"city\": \"北京\"}"}}]},
      {"role": "tool", "tool_call_id": "c1", "content": "晴天, 25°C, 湿度45%"}
    ],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "获取天气",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}
      }
    }],
    "max_tokens": 150
  }'
```

**模型根据工具结果生成自然语言回复：**
```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": "北京当前天气晴朗，气温25°C，湿度45%。"
    },
    "finish_reason": "stop"
  }]
}
```

#### 不需要调用工具时

当 messages 不需要调用任何工具时，模型返回普通文本：

```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": "Hello"
    },
    "finish_reason": "stop"
  }]
}
```

---

### 3.4 系统与监控

#### 系统信息
```bash
curl http://localhost:7333/api/system
```

#### GPU 统计
```bash
curl http://localhost:7333/api/gpu-stats
```

#### llama-server 健康检查
```bash
curl http://localhost:7333/api/llama/health
```

---

### 3.5 PM2 管理

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/pm2/status` | GET | PM2 状态 |
| `/api/pm2/restart` | POST | 重启服务 |
| `/api/pm2/stop` | POST | 停止服务 |
| `/api/pm2/start` | POST | 启动服务 |
| `/api/pm2/logs` | GET | 查看日志 |

---

### 3.6 模型文件管理

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/models/scan` | GET | 扫描 models 目录添加新模型 |
| `/api/models/add` | POST | 手动添加模型配置 |
| `/api/models/remove` | POST | 删除模型配置 |

---

### 3.7 内置聊天接口（兼容旧版）

| 接口 | 方法 | 说明 |
|------|------|------|
| `/api/chat` | POST | 非流式聊天（仅支持单条 message） |
| `/api/chat/stream` | POST | 流式聊天 SSE |

> 推荐使用 `/v1/chat/completions` 代替，功能更完整。

---

### 3.8 API 文档

```bash
curl http://localhost:7333/api/docs
```

---

## 四、参数参考

### 聊天参数 (`/v1/chat/completions`)

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `messages` | array | **必填** | 对话消息，支持 system/user/assistant/tool 角色 |
| `model` | string | 当前加载模型 | 模型名称，可选，不传则使用当前模型 |
| `max_tokens` | integer | 2048 | 最大生成 token 数 |
| `temperature` | float | 0.7 | 温度 (0~2)，越高越随机 |
| `top_p` | float | 0.9 | Top-p 核采样 |
| `stream` | boolean | false | 是否启用流式输出 (SSE) |
| `tools` | array | null | **工具定义列表**，支持 OpenAI function calling 格式 |

### 工具定义格式 (`tools`)

```json
[{
  "type": "function",
  "function": {
    "name": "函数名",
    "description": "函数描述",
    "parameters": {
      "type": "object",
      "properties": { "参数名": {"type": "类型", "description": "描述"} },
      "required": ["必填参数"]
    }
  }
}]
```

### 消息角色说明

| 角色 | 用途 |
|------|------|
| `system` | 系统提示，设定模型行为 |
| `user` | 用户消息 |
| `assistant` | 模型回复 / 工具调用 |
| `tool` | 工具执行结果，需附带 `tool_call_id` |

### 模型启动/切换参数 (`/api/start`, `/api/switch`)

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `modelName` | string | **必填** | 模型名称（见上方模型列表） |
| `gpuLayers` | integer | 50 | GPU 推理层数 (-1=全部) |
| `threads` | integer | 16 | CPU 线程数 |
| `contextSize` | integer | 32768 | 上下文窗口大小 |

---

## 五、远程访问方式

### 从主机 B (.189) 连接

7333 和 7322 端口的白名单已包含 `192.168.220.189`，该主机可直接访问：

```bash
# 浏览器打开
http://192.168.220.213:7333

# API 调用
curl http://192.168.220.213:7333/api/status
curl http://192.168.220.213:7333/v1/models
```

```bash
# SSH 连接
ssh -p 7322 用户名@192.168.220.213
```

### 从 Linux VM 连接（通过 NAT）

VM 位于主机 B (.189) 内部，NAT 转发后源 IP 显示为 `.189`：

```bash
curl http://192.168.220.213:7333/api/status
```

### 通过公网访问

如果主机 B 的 VM 配置了 cpolar 公网转发：

```
公网用户 → cpolar隧道 → Linux VM(.189内) → 192.168.220.213:7333
```

---

## 六、代码示例

### Python（OpenAI SDK 兼容）

**安装：**
```bash
pip install openai
```

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://192.168.220.213:7333/v1",
    api_key="not-needed"
)

# 列出模型
models = client.models.list()
for m in models.data:
    print(m.id)

# 聊天
response = client.chat.completions.create(
    model="Qwen3.5-9B-Q4_K_M",
    messages=[{"role": "user", "content": "你好"}],
    max_tokens=100
)
print(response.choices[0].message.content)
print(f"Tokens: {response.usage.total_tokens}")

# 流式聊天
stream = client.chat.completions.create(
    model="Qwen3.5-9B-Q4_K_M",
    messages=[{"role": "user", "content": "写一首诗"}],
    stream=True
)
for chunk in stream:
    if chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)

# 工具调用
tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "获取城市天气",
        "parameters": {
            "type": "object",
            "properties": {
                "city": {"type": "string", "description": "城市名称"}
            },
            "required": ["city"]
        }
    }
}]

response = client.chat.completions.create(
    model="Qwen3.5-9B-Q4_K_M",
    messages=[{"role": "user", "content": "北京天气如何？"}],
    tools=tools
)

msg = response.choices[0].message
if msg.tool_calls:
    import json
    for tc in msg.tool_calls:
        print(f"调用: {tc.function.name}")
        print(f"参数: {json.loads(tc.function.arguments)}")
```

### Python（requests）

```python
import requests, json

BASE = "http://192.168.220.213:7333"

s = requests.Session()
s.headers["Content-Type"] = "application/json"

# 切换模型
r = s.post(f"{BASE}/api/switch", json={"modelName": "Qwen3.5-9B-Q4_K_M"})
print(r.json())

# 聊天
r = s.post(f"{BASE}/v1/chat/completions", json={
    "messages": [{"role": "user", "content": "你好"}],
    "max_tokens": 100
})
print(r.json()["choices"][0]["message"]["content"])

# 工具调用
tools = [{"type": "function", "function": {
    "name": "get_weather",
    "description": "获取天气",
    "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}
}}]

r = s.post(f"{BASE}/v1/chat/completions", json={
    "messages": [{"role": "user", "content": "北京天气？"}],
    "tools": tools
})
data = r.json()
tc = data["choices"][0]["message"].get("tool_calls")
if tc:
    print(f"Tool: {tc[0]['function']['name']}")
    print(f"Args: {json.loads(tc[0]['function']['arguments'])}")

# 发送工具结果继续对话
tc_id = tc[0]["id"]
msgs = [
    {"role": "user", "content": "北京天气？"},
    {"role": "assistant", "content": None, "tool_calls": tc},
    {"role": "tool", "tool_call_id": tc_id, "content": "晴天 25°C"}
]
r = s.post(f"{BASE}/v1/chat/completions", json={"messages": msgs, "tools": tools})
print(r.json()["choices"][0]["message"]["content"])
```

### JavaScript / Node.js

```javascript
const BASE = 'http://192.168.220.213:7333';

async function getModels() {
  const r = await fetch(`${BASE}/v1/models`);
  return (await r.json()).data.map(m => m.id);
}

async function switchModel(name) {
  await fetch(`${BASE}/api/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelName: name })
  });
}

async function chat(msg, opts = {}) {
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: msg }], ...opts })
  });
  return (await r.json()).choices[0].message;
}

async function* stream(msg, opts = {}) {
  const r = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: msg }], stream: true, ...opts })
  });
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const line of buf.split('\n')) {
      if (line.startsWith('data: ') && !line.includes('[DONE]')) {
        const d = JSON.parse(line.slice(6));
        const c = d.choices[0]?.delta?.content || '';
        if (c) yield c;
      }
    }
  }
}

// 工具调用
async function toolCall(question, tools) {
  const msg = await chat(question, { tools });
  if (msg.tool_calls) {
    console.log('Tool:', msg.tool_calls[0].function.name);
    console.log('Args:', JSON.parse(msg.tool_calls[0].function.arguments));
  }
  return msg;
}

// 使用
(async () => {
  console.log('Models:', await getModels());
  await switchModel('Qwen3.5-9B-Q4_K_M');

  const reply = await chat('你好');
  console.log('Reply:', reply.content);

  await toolCall('北京天气？', [{
    type: 'function',
    function: {
      name: 'get_weather',
      description: '获取天气',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
    }
  }]);

  for await (const t of stream('写一首诗')) process.stdout.write(t);
})();
```

### cURL

**本地测试：**
```bash
HOST="http://localhost:7333"

# 状态
curl -s $HOST/api/status

# 模型列表
curl -s $HOST/v1/models | python -c "import sys,json;[print('-',m['id']) for m in json.load(sys.stdin)['data']]"

# 切换模型
curl -s -X POST $HOST/api/switch -H "Content-Type: application/json" \
  -d '{"modelName":"Qwen3.5-9B-Q4_K_M"}'

# 聊天
curl -s -X POST $HOST/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}],"max_tokens":50}'
```

**远程测试（主机 B .189）：**
```bash
HOST="http://192.168.220.213:7333"

# 工具调用测试
curl -s -X POST $HOST/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"北京天气？"}],"tools":[{"type":"function","function":{"name":"get_weather","description":"获取天气","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}'
```

**PowerShell：**
```powershell
$H="http://192.168.220.213:7333"

# 状态
(Invoke-RestMethod "$H/api/status") | ConvertTo-Json

# 模型列表
(Invoke-RestMethod "$H/v1/models").data | ForEach-Object { "- $($_.id)" }

# 切换模型
Invoke-RestMethod -Uri "$H/api/switch" -Method Post -ContentType "application/json" `
  -Body '{"modelName":"Qwen3.5-9B-Q4_K_M"}'

# 聊天
$r = Invoke-RestMethod -Uri "$H/v1/chat/completions" -Method Post -ContentType "application/json" `
  -Body '{"messages":[{"role":"user","content":"你好"}],"max_tokens":50}'
$r.choices[0].message.content
```

---

## 七、常见问题

### Q: 返回 403 Forbidden？
**A:** IP 不在白名单中。只有 `127.0.0.1` 和 `192.168.220.189` 可以访问 7333。

### Q: 返回 503 Service Unavailable？
**A:** 模型未启动。先调用 `/api/start` 或 `/api/switch` 启动一个模型。

### Q: 返回 404 Not Found？
**A:** 检查 URL 路径是否正确，确认端口是 **7333**。

### Q: SSH 连接被拒绝？
**A:** SSH 端口已改为 **7322**，且仅允许 `192.168.220.189` 连接。使用 `-p 7322` 指定端口。

### Q: 工具调用不生效？
**A:** 确认 `tools` 字段格式正确（标准 OpenAI function calling 格式）。所有模型均支持，但推荐使用 Qwen 系列获得原生优化。

### Q: 如何同时运行多个模型？
**A:** 不支持。同一时间只能加载一个模型，使用 `/api/switch` 切换。

### Q: 模型切换需要多久？
**A:** 取决于模型大小和硬件，9B 模型约需 10~30 秒。

### Q: 如何添加新模型？
**A:** 将 `.gguf` 文件放入 `models/` 目录，然后调用 `GET /api/models/scan`。

### Q: GPU 利用率低怎么办？
**A:** 确保 `gpuLayers` 设置合理，小显存显卡可适当降低该值。

### Q: 7080 端口能否访问？
**A:** 不能。7080 绑定到 `127.0.0.1`，仅本机进程可以访问，外部完全不可达。

### Q: token 统计是否准确？
**A:** 是的。`usage` 字段返回 llama-server 的真实 token 统计，可用于计费。

---

## 八、错误码参考

| HTTP 状态码 | 含义 | 典型场景 |
|:---:|------|------|
| **200** | 成功 | 正常响应 |
| **400** | 请求错误 | 请求体格式错误 |
| **403** | 禁止访问 | IP 不在白名单 |
| **404** | 未找到 | URL 路径错误 |
| **413** | 请求体过大 | body 超过 10MB |
| **500** | 服务器错误 | 内部异常 |
| **503** | 服务不可用 | 模型未加载 |

### 错误响应格式

```json
{
  "error": {
    "message": "模型未启动，请先调用 /api/start 启动模型",
    "type": "model_not_loaded"
  }
}
```

---

## 九、快速上手

### 本机操作

```bash
cd D:\workspace\llama_cpp_server
node dist/api-server.js start

# 切换模型
curl -X POST http://localhost:7333/api/switch \
  -H "Content-Type: application/json" \
  -d '{"modelName": "Qwen3.5-9B-Q4_K_M"}'

# 开始聊天
curl -X POST http://localhost:7333/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}]}'
```

或直接打开浏览器访问 **http://localhost:7333**

### 从主机 B (.189) 操作

```bash
# 浏览器
http://192.168.220.213:7333

# 命令行
curl -X POST http://192.168.220.213:7333/api/switch \
  -H "Content-Type: application/json" \
  -d '{"modelName": "Qwen3.5-9B-Q4_K_M"}'

curl -X POST http://192.168.220.213:7333/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}]}'

# SSH
ssh -p 7322 用户名@192.168.220.213
```


使用model参数切换模型