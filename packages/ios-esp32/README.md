<p align="center">
  <img alt="Midscene Test Everything" width="160" src="https://github.com/user-attachments/assets/f60de3c1-dd6f-4213-97a1-85bf7c6e79e4"><br />
</p>

<h1 align="center">iOS ESP32</h1>

<p align="center">
  <strong>End-to-end testing on real iPhones, powered by an ESP32 board.</strong>
</p>

<p align="center">
  <a href="../../README.md">Midscene Test Everything</a> ·
  English / <a href="./README.zh.md">简体中文</a>
</p>

<table align="center">
  <tr><td width="480"><video src="https://github.com/user-attachments/assets/85f0fa37-1629-4aab-9c3d-3fbcec7fcec2" controls width="100%"></video></td></tr>
</table>

## 💡 Overview

Traditional iOS E2E testing is often held back by Developer Mode, Xcode signing, and expiring certificates. Built on [esp32-iphone-agent](https://github.com/onehumanbeing/esp32-iphone-agent) and [Midscene Connect](https://github.com/web-infra-dev/midscene/tree/main/packages/connect), `@midscene/ios-esp32` offloads screen capture and Bluetooth HID control to an external ESP32 board, bringing Midscene's natural-language E2E testing (`aiAct`, `aiAssert`, `aiQuery`, and Playground) to any real iPhone without touching device settings or relying on macOS native Bluetooth (for a Mac-only setup without extra hardware, see [`ios-airlink`](../ios-airlink/README.md)).

## 🔌 Architecture

```text
 Midscene GUI Agent / Playground / CLI
               ▲    │
   Screenshots │    │ Actions
               │    ▼
┌───────────────────────────┐                                           ┌────────┐
│  Midscene Connect (HTTP)  │                                           │        │
├───────────────────────────┤ <-- AirPlay Screenshots -- ┌───────────┐  │ iPhone │
│        ios-esp32          │                            │   ESP32   │◀─┤        │
│    (esp32agent CLI)       │ --- BLE / Wi-Fi Control -> │   Board   │─▶│ (HID)  │
└───────────────────────────┘                            └───────────┘  └────────┘
```

## 📋 Prerequisites

- **Hardware:** An ESP32 Agent board paired with both your computer and the iPhone, with Screen Mirroring active on the iPhone.
- **Node.js:** `20.19+` (20.x), `22.12+` (22.x), or `24+`.
- **CLI & FFmpeg:** `esp32agent` on your `PATH` and FFmpeg installed. Follow the [ESP32 Agent setup instructions](https://github.com/onehumanbeing/esp32-iphone-agent/blob/main/cli/README.md) for your board's HID mode, then verify:

```sh
esp32agent devices
esp32agent screenshot --device 0123456789ab
```

## ⚡ Quick Start

Start the device service (auto-connects when one paired board is online, or prompts to pick one; pass `--device <id>` or `ESP32AGENT_DEVICE` in scripts):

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

In another terminal, open Playground:

```sh
npx @midscene/connect playground --url http://127.0.0.1:5820
```

<details>
<summary>Run from a repository checkout</summary>

```sh
pnpm install --frozen-lockfile
pnpm --filter @midscene/ios-esp32... -r build
pnpm --filter @midscene/ios-esp32 start
```

</details>

## 🧪 First Test

Beyond interactive debugging in Playground, you can also run automated test scripts with the SDK:

```js
import { agentOverConnectProtocol } from '@midscene/connect';

const agent = await agentOverConnectProtocol({
  url: 'http://127.0.0.1:5820',
  // token: process.env.MIDSCENE_CONNECT_TOKEN, // required when listening on a non-loopback host
});

try {
  await agent.aiAct('Open Settings and tap General');
  await agent.aiAssert('The General settings page is visible');
} finally {
  await agent.destroy();
}
```

## ℹ️ Device Capabilities & Notes

- **Scrolling:** Single directional scrolling (`singleAction`), backed by an ESP32 Agent swipe. Swipe speed is controlled by the board.
- **Keyboard input:** Tap a text field to focus it before entering printable ASCII text. Replace selects all with `Cmd+A` and types over the selection. Clear sends `Cmd+A` followed by `Backspace`; actual behavior depends on the focused iPhone app.
- **Stale screenshot retry:** When `esp32agent` marks a frame as stale, the adapter retries within an additional 10-second budget by default. Use `--stale-retry-ms 30000` to wait longer, or `--stale-retry-ms 0` to disable retries.

## 🛠️ Troubleshooting

| Symptom | What to check |
| --- | --- |
| `esp32agent was not found on PATH` | Install `esp32agent` globally or start with `npm exec --yes --package=esp32agent -- ...`. |
| `No online, paired iPhone boards found` | Power on the board, run `esp32agent pair` if needed, and verify with `esp32agent devices`. |
| Stale screenshot timeout | Confirm Screen Mirroring is active on the iPhone and `esp32agent screenshot` succeeds, or increase `--stale-retry-ms`. |
| Non-ASCII text rejected | Only printable ASCII is supported for reliable HID input; for other text, tap the on-screen keyboard. |
| Taps land in the wrong place or new keys don't work after updating ESP32 firmware | iOS caches the Bluetooth HID report map per bonded device. After changing the HID report descriptor in firmware, forget the board in iPhone Bluetooth settings and pair again (or change the advertised name/address during firmware development). |
