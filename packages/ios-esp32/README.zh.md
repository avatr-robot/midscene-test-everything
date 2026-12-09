<p align="center">
  <img alt="Midscene Test Everything" width="160" src="https://github.com/user-attachments/assets/f60de3c1-dd6f-4213-97a1-85bf7c6e79e4"><br />
</p>

<h1 align="center">iOS ESP32</h1>

<p align="center">
  <strong>用 ESP32 硬件驱动 iPhone 真机端到端测试。</strong>
</p>

<p align="center">
  <a href="../../README.zh.md">Midscene Test Everything</a> ·
  <a href="./README.md">English</a> / 简体中文
</p>

<table align="center">
  <tr><td width="480"><video src="https://github.com/user-attachments/assets/85f0fa37-1629-4aab-9c3d-3fbcec7fcec2" controls width="100%"></video></td></tr>
</table>

## 💡 简介

传统 iOS E2E 测试往往受困于开发者模式、Xcode 签名和证书过期问题。`@midscene/ios-esp32` 基于 [esp32-iphone-agent](https://github.com/onehumanbeing/esp32-iphone-agent) 与 [Midscene Connect](https://github.com/web-infra-dev/midscene/tree/main/packages/connect)，通过一块外置 ESP32 硬件板子完成屏幕采集与蓝牙 HID 操控，让你用 Midscene 的自然语言交互与断言能力（`aiAct` / `aiAssert` / `aiQuery` / Playground）直接测试任意 iPhone 真机应用——既不需要改动手机，也不强依赖 Mac 原生蓝牙（如需纯 Mac 方案可看 [`ios-airlink`](../ios-airlink/README.zh.md)）。

## 🔌 工作原理

```text
 Midscene GUI Agent / Playground / CLI
               ▲    │
   Screenshots │    │ Actions
               │    ▼
┌───────────────────────────┐                                           ┌────────┐
│  Midscene Connect (HTTP)  │                                           │        │
├───────────────────────────┤ <-- AirPlay 截图 -------- ┌───────────┐   │ iPhone │
│        ios-esp32          │                           │   ESP32   │◀──┤        │
│    (esp32agent CLI)       │ --- BLE / Wi-Fi 控制 ---> │   硬件板   │──▶│ (HID)  │
└───────────────────────────┘                           └───────────┘   └────────┘
```

## 📋 环境要求

- **硬件**：一块已完成电脑与 iPhone 配对的 ESP32 Agent 板子，且 iPhone 已开启「屏幕镜像」。
- **Node.js**：`20.19+`（20.x）、`22.12+`（22.x）或 `24+`。
- **CLI 与 FFmpeg**：安装 `esp32agent`（确保在 `PATH` 中）以及 FFmpeg。各板子的连接与 HID 模式配置见[上游文档](https://github.com/onehumanbeing/esp32-iphone-agent/blob/main/cli/README.zh-CN.md)，确认可执行：

```sh
esp32agent devices
esp32agent screenshot --device 0123456789ab
```

## ⚡ 快速开始

启动设备服务（单块在线板子自动连接，多块时终端选择；脚本可用 `--device <id>` 或 `ESP32AGENT_DEVICE` 指定）：

```sh
npx @midscene/ios-esp32
```

```text
  Midscene Connect
  http://127.0.0.1:5820

  Docs     http://127.0.0.1:5820/api/docs/
  Token    Not required on localhost

  Device   0123456789ab · My iPhone
```

另开一个终端打开 Playground：

```sh
npx @midscene/connect playground --url http://127.0.0.1:5820
```

<details>
<summary>从本地仓库源码运行</summary>

```sh
pnpm install --frozen-lockfile
pnpm --filter @midscene/ios-esp32... -r build
pnpm --filter @midscene/ios-esp32 start
```

</details>

## 🧪 运行测试

除了在 Playground 中交互调试，也可以通过 SDK 编写并运行自动化测试脚本：

```js
import { agentOverConnectProtocol } from '@midscene/connect';

const agent = await agentOverConnectProtocol({
  url: 'http://127.0.0.1:5820',
  // token: process.env.MIDSCENE_CONNECT_TOKEN, // 监听非回环地址时传入终端打印的 Token
});

try {
  await agent.aiAct('打开「设置」App，然后点击「通用」');
  await agent.aiAssert('屏幕上显示设置里的「通用」页面');
} finally {
  await agent.destroy();
}
```

## ℹ️ 设备能力与说明

- **滚动**：支持单次方向滚动（`singleAction`），底层执行一次滑动，滑动速度由板子决定。
- **键盘输入**：先点击输入框聚焦，再输入可打印 ASCII 文本。替换时用 `Cmd+A` 全选后直接输入新文本，清空时用 `Cmd+A` 全选后发送 `Backspace`，实际效果取决于 iPhone 上当前聚焦的应用。
- **过期截图重试**：收到 `esp32agent` 标记为过期的截图后，默认最多再花 10 秒重试。可用 `--stale-retry-ms 30000` 延长等待，或用 `--stale-retry-ms 0` 关闭重试。

## 🛠️ 故障排查

| 现象 | 排查方向 |
| --- | --- |
| 提示 `esp32agent was not found on PATH` | 全局安装 `esp32agent`，或通过 `npm exec --yes --package=esp32agent -- ...` 启动。 |
| 提示 `No online, paired iPhone boards found` | 确认板子已上电、按需执行 `esp32agent pair`，并用 `esp32agent devices` 检查状态。 |
| 过期截图重试超时 | 确认 iPhone 屏幕镜像未断开且 `esp32agent screenshot` 能正常截图，或调大 `--stale-retry-ms`。 |
| 输入非 ASCII 文本报错 | 为保证 HID 输入稳定，当前仅支持可打印 ASCII；其他字符请通过屏幕键盘点击输入。 |
| 更新 ESP32 固件后点击偏移或新增按键无效 | iOS 会按已配对设备缓存蓝牙 HID 报告描述符。修改固件中的 HID 描述符后，请在 iPhone 蓝牙设置中「忽略此设备」并重新配对（固件开发调试期间，每次修改描述符后更改蓝牙广播名或地址可避免缓存干扰）。 |
