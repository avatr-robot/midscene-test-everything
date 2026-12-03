<p align="center">
  <img alt="Midscene Test Everything" width="160" src="https://github.com/user-attachments/assets/f60de3c1-dd6f-4213-97a1-85bf7c6e79e4"><br />
</p>

<h1 align="center">Screen Relay</h1>

<p align="center">
  <strong>Test local, remote, or virtual desktop apps with Midscene</strong><br />
  Connects a desktop to Midscene's GUI Agent through <a href="https://github.com/web-infra-dev/midscene/tree/main/packages/connect">Midscene Connect</a>, using <a href="https://github.com/vercel-labs/screen-relay">screen-relay</a> to capture screenshots and send mouse and keyboard input.
</p>

<p align="center">
  <a href="../../README.md">Midscene Test Everything</a> ·
  English / <a href="./README.zh.md">简体中文</a>
</p>

<table align="center">
  <tr><td width="480"><video src="https://github.com/user-attachments/assets/e2c4ab5f-9780-46f4-a8e1-8480e5669d1d" controls width="100%"></video></td></tr>
</table>

## 🔌 How it works

```text
Test machine / CI                               Target desktop (local / remote / virtual)
                                                +---------------------------------------+
Midscene GUI Agent                              |                                       |
        | Midscene Connect                      |                                       |
        v                                       |                                       |
@midscene/screen-relay  --- mouse & keyboard -->| screen-relay <--> desktop app         |
                        <-- screenshots --------|                                       |
                                                +---------------------------------------+
```

## 📋 Requirements

- **Desktop under test**: Linux, macOS, or Windows with Node.js `22+` and the app you want to test (or a headless Linux virtual desktop in CI). Run `npx screen-relay install --yes` on this machine once to install the desktop components. On macOS, grant screen recording and accessibility permissions to the terminal.
- **Test machine**: Node.js `22.12+` (22.x) or `24+`. To run Agent scripts, configure a vision model in your test project's `.env` file (see [Model setup](https://midscenejs.com/model-api-setup)).

## ⚡ Quick start

### 1. Share the desktop

```sh
npx screen-relay up -d
```

On the same machine, use the full **Viewer URL** printed in the terminal. For testing from another machine, see [Remote access](https://screen-relay.dev/docs/remote-access).

### 2. Start Midscene Connect on the test machine

Replace `<viewer-url>` with the full **Viewer URL** from step 1 and run the command below.

```sh
npx @midscene/screen-relay --relay-url "<viewer-url>"
```

Leave the service running. Copy the **Connect URL** from the terminal into your test script.

To preview the desktop in Playground, replace `<connect-url>` with the printed **Connect URL** and run this command in another terminal.

```sh
npx @midscene/connect playground --url "<connect-url>"
```

<details>
<summary>Optional settings</summary>

- In CI or a shared shell, supply the Viewer URL through the `MIDSCENE_SCREEN_RELAY_URL` environment variable and omit `--relay-url` to keep the desktop access token out of shell history.
- Connect listens on `127.0.0.1:5820` by default. Use `--host` and `--port` to change the address and port.
- Use `--token` to set the Connect API bearer token. On non-loopback addresses, Connect generates and prints this token by default.

</details>

<details>
<summary>Run from a repository checkout</summary>

See the [contributing guide](../../CONTRIBUTING.md) to set up pnpm, then build and run from the repo root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @midscene/screen-relay... -r build
pnpm --filter @midscene/screen-relay exec midscene-screen-relay --relay-url "<viewer-url>"
```

</details>

## 🧪 Run a test

Open a browser on the desktop under test. In your test project, run `npm install @midscene/connect` and save the script as `desktop-test.mjs`.

```js
import { agentOverConnectProtocol } from '@midscene/connect';

const agent = await agentOverConnectProtocol({
  url: 'http://127.0.0.1:5820',
  // token: process.env.MIDSCENE_CONNECT_TOKEN, // required when listening on a non-loopback host
});
try {
  await agent.aiAct('Click the browser address bar, enter https://example.com and press Enter');
  await agent.aiAssert('The page displays the heading Example Domain');
} finally {
  await agent.destroy();
}
```

```sh
node --env-file=.env desktop-test.mjs
```

Press Ctrl+C in the adapter terminal to close the Connect service. Run `npx screen-relay down` on the desktop to stop sharing it.

## 🛠️ Troubleshooting

| Symptom | What to check |
| --- | --- |
| Screenshots work, but input fails with `Another controller holds control` or `A viewer took control` | A viewer can take control automatically when the desktop is idle. Select **Release control** in the viewer or close it, then retry. |
| A Mac shows a black screen or ignores input | In **System Settings → Privacy & Security** on the Mac under test, grant screen recording and accessibility permissions to the terminal running the relay, then restart the relay. |
| Text input fails with a clipboard error | When clipboard access is available, Windows prefers pasting all text. Other desktops prefer pasting non-ASCII text when IME support is unavailable. Only plain text is backed up and restored. Check that the clipboard is accessible and that both its existing text and the text to paste are each at most 256 KiB in UTF-8. |
