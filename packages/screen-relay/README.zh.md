<p align="center">
  <img alt="Midscene Test Everything" width="160" src="https://github.com/user-attachments/assets/f60de3c1-dd6f-4213-97a1-85bf7c6e79e4"><br />
</p>

<h1 align="center">Screen Relay</h1>

<p align="center">
  <strong>用 Midscene 测试本机、远程或虚拟桌面应用</strong><br />
  底层基于 <a href="https://github.com/vercel-labs/screen-relay">screen-relay</a> 获取桌面截图、发送键鼠输入，并通过 <a href="https://github.com/web-infra-dev/midscene/tree/main/packages/connect">Midscene Connect</a> 接入 Midscene GUI Agent。
</p>

<p align="center">
  <a href="../../README.zh.md">Midscene Test Everything</a> ·
  <a href="./README.md">English</a> / 简体中文
</p>

<table align="center">
  <tr><td width="480"><video src="https://github.com/user-attachments/assets/e2c4ab5f-9780-46f4-a8e1-8480e5669d1d" controls width="100%"></video></td></tr>
</table>

## 🔌 工作原理

```text
测试机 / CI                                     被测桌面（本机 / 远程 / 虚拟桌面）
                                                +----------------------------------+
Midscene GUI Agent                              |                                  |
        | Midscene Connect                      |                                  |
        v                                       |                                  |
@midscene/screen-relay  --- 键鼠指令 ---------->| screen-relay <--> 桌面应用       |
                        <-- 屏幕截图 -----------|                                  |
                                                +----------------------------------+
```

## 📋 环境准备

- **被测桌面**：Linux、macOS 或 Windows，安装 Node.js `22+` 和被测应用（也可用于 CI 中的无头 Linux 虚拟桌面）。首次在被测机器上运行 `npx screen-relay install --yes` 安装桌面组件。macOS 还需为终端授予录屏和辅助功能权限。
- **测试机**：安装 Node.js `22.12+`（22.x）或 `24+`。运行 Agent 脚本时，在测试项目的 `.env` 中配置视觉模型，详见[模型配置指南](https://midscenejs.com/zh/model-api-setup)。

## ⚡ 快速开始

### 1. 在被测桌面启动共享

```sh
npx screen-relay up -d
```

同机测试时，直接使用终端打印的完整 **Viewer URL**。跨机测试请参考 [screen-relay 远程访问文档](https://screen-relay.dev/docs/remote-access)。

### 2. 在测试机上启动 Midscene Connect

将 `<viewer-url>` 替换为上一步的完整 **Viewer URL**，运行以下命令。

```sh
npx @midscene/screen-relay --relay-url "<viewer-url>"
```

保持服务运行。将终端打印的 **Connect URL** 填入测试脚本。

要在 Playground 中预览桌面，请将 `<connect-url>` 替换为上面的 **Connect URL**，再在另一个终端运行以下命令。

```sh
npx @midscene/connect playground --url "<connect-url>"
```

<details>
<summary>可选配置</summary>

- 在 CI 或共享终端中，可通过环境变量 `MIDSCENE_SCREEN_RELAY_URL` 传入 Viewer URL，省去 `--relay-url`，避免桌面访问令牌留在命令历史中。
- Connect 默认监听 `127.0.0.1:5820`。可用 `--host` 和 `--port` 修改监听地址和端口。
- 用 `--token` 设置 Connect API 的访问令牌。监听非回环地址时，Connect 默认生成并打印该令牌。

</details>

<details>
<summary>从本地仓库源码运行</summary>

参考[贡献指南](../../CONTRIBUTING.md)配置好 pnpm 后，在仓库根目录构建并运行：

```sh
pnpm install --frozen-lockfile
pnpm --filter @midscene/screen-relay... -r build
pnpm --filter @midscene/screen-relay exec midscene-screen-relay --relay-url "<viewer-url>"
```

</details>

## 🧪 运行测试

在被测桌面打开浏览器。在测试项目运行 `npm install @midscene/connect`，将以下脚本保存为 `desktop-test.mjs`。

```js
import { agentOverConnectProtocol } from '@midscene/connect';

const agent = await agentOverConnectProtocol({
  url: 'http://127.0.0.1:5820',
  // token: process.env.MIDSCENE_CONNECT_TOKEN, // 监听非回环地址时传入终端打印的 Token
});
try {
  await agent.aiAct('点击浏览器地址栏，输入 https://example.com 并回车');
  await agent.aiAssert('网页正文中显示了 Example Domain 标题');
} finally {
  await agent.destroy();
}
```

```sh
node --env-file=.env desktop-test.mjs
```

测试结束后，在适配器终端按 Ctrl+C 关闭 Connect 服务。在被测桌面运行 `npx screen-relay down` 停止共享。

## 🛠️ 故障排查

| 现象 | 检查方法 |
| --- | --- |
| 有截图，但键鼠操作报 `Another controller holds control` 或 `A viewer took control` | 检查是否有 Viewer 持有控制权。空闲时打开 Viewer 也可能自动取得控制权，点击 **Release control** 或关闭页面后重试。 |
| macOS 上画面黑屏或输入无响应 | 在被测 Mac 的「系统设置 → 隐私与安全性」中，给启动 relay 的终端授予录屏和辅助功能权限，然后重启 relay。 |
| 文本输入报剪贴板错误 | 支持剪贴板时，Windows 优先粘贴所有文本。其他桌面缺少输入法（IME）支持时，优先粘贴含非 ASCII 字符的文本。仅备份和恢复纯文本。请确认剪贴板可访问，且原有文本和待粘贴文本按 UTF-8 编码后均不超过 256 KiB。 |
