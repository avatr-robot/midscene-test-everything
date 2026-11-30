<p align="center">
  <img alt="Midscene Test Everything" width="160" src="https://github.com/user-attachments/assets/f60de3c1-dd6f-4213-97a1-85bf7c6e79e4"><br />
</p>

# DOBOT MG400 device service

English / [简体中文](./README.zh.md)

`@midscene/mg400-service` connects a DOBOT MG400 and an overhead camera to Midscene through [Midscene Connect](https://github.com/web-infra-dev/midscene/tree/main/packages/connect). The camera captures the screen, and a stylus mounted on the robot arm taps and swipes the physical touchscreen. This lets you test in-car displays and embedded interfaces without changing the device software.

## Run locally

From the repository root, run the following commands.

```sh
pnpm install
pnpm dev
```

Open the URL printed in the terminal and confirm that the MG400 is connected in the management UI.

Run `pnpm dev --manual` to specify the controller IP address. Run `pnpm dev:mock` to try the management UI with a simulated arm.

## Intel RealSense depth camera

Install the RealSense helper dependencies with the Python interpreter used by
the service:

```sh
python -m pip install -r packages/shared/vision/native/realsense-depth/requirements.txt
```

The RealSense RGB and depth endpoints appear automatically in the camera rail.
For a depth camera, use the stage controls to switch between the 2D depth
preview and the 3D point cloud. Hover over the 2D image to read aligned depth,
and open **Depth controls** to change sensor parameters. Saving those settings
restarts the running depth stream.

Camera mapping calibrates the RealSense RGB imaging settings through the
RealSense SDK. Exposure, gain, white balance, brightness and contrast are
available when reported by the connected RGB sensor; focus remains available
only on color sensors that expose a focus control.

## Camera snapshots

The camera toolbar's **Photo** action stores the raw frame, corrected frame, and metadata under
`.midscene/arm-kit/cameras/snapshots`. Folder names use local time, for example
`2026-11-30_10-10-38-007__ab7d562e`.

At startup, existing folders are migrated to this format and expired snapshots are checked. By
default, each camera/screen pair keeps at most 500 records for 15 days, and all snapshots share a
2 GB limit. The latest record for every camera/screen pair is always retained. Cleanup runs at
startup and then every 24 hours.

The policy can be changed with these environment variables; set a value to `0` to disable that
limit:

```sh
MIDSCENE_CAMERA_SNAPSHOT_RETENTION_DAYS=15
MIDSCENE_CAMERA_SNAPSHOT_MAX_RECORDS_PER_PAIR=500
MIDSCENE_CAMERA_SNAPSHOT_MAX_TOTAL_BYTES=2147483648
MIDSCENE_CAMERA_SNAPSHOT_CLEANUP_INTERVAL_HOURS=24
```

## Calibrate a touchscreen

Secure the stylus, screen, and overhead camera with the full touch area in view. The target screen must be able to open the calibration page over the local network. Open **Calibration** in the management UI.

### 1. Touch Tool

Configure the touch tool once per arm. All screens use the same tool settings.

- **Required** — Enter the combined weight of the stylus, holder, and adapters (0–0.75 kg). The MG400 mounts the tool straight down (`-Z`).
- **Mounting** — For a straight-down, coaxial mount, confirm the mounting in the wizard. Calibration uses the flange pose at contact.

  Use **Advanced Tool Settings** to enter a measured stylus length or the X/Y/Z offset and contact direction in the flange frame. For length, measure from the flange origin to the tip, including the holder and adapters. Keep the MG400 contact direction straight down.

  ![Measure the stylus from the flange origin to the contact tip](./docs/calibration/touch-tool.en.svg)
- **Done when** — The wizard opens **Camera Mapping** after you select **Save and Continue**.

### 2. Camera Mapping

- **Required** — Select an online camera and target screen. Use **Connect Phone** to open and bind the calibration page on the target screen, then keep it fullscreen. Select **Detect screen markers** and check that the four corners and orientation match the full touch area.

  ![Match the four touch-area corners and check the corrected preview](./docs/calibration/camera-mapping.en.svg)

- **Optional** — If marker detection misses the outline, adjust the four corners in **Set Up Perspective** or **Correct Perspective**. If system bars remain visible, follow the page's fullscreen confirmation prompt.
- **Done when** — Save the perspective and confirm if prompted. The checklist shows **Camera mapping confirmed**.

### 3. Teach Installation

- **Required** — For new teaching, enable the arm and enter drag mode as prompted. Record these three poses.
  - **Reference position.** Hold the tip still 20–50 mm above the screen centre and record it as the minimum travel height.

    ![Reference position and minimum travel height above the screen](./docs/calibration/reference-height.en.svg)

  - **Camera-side boundary.** Record A and B at the reference height, at least 20 mm apart. Keep the reference position and screen on the allowed side, with clearance for the whole arm.

    ![Boundary points A and B separate the camera side from the screen side](./docs/calibration/camera-boundary.en.svg)

- **Optional** — If the installation still matches, choose **Use Saved Teaching** when offered. If there is no live boundary overlay, check the line from A to B directly.
- **Done when** — Confirm the screen is horizontal, the stylus vertical, and the travel area clear. Select **Save and Calibrate** to open **Screen Calibration**.

### 4. Screen Calibration

- **Required** — After mapping and teaching, keep the screen's calibration page connected and fullscreen. In drag mode, place the tip 20–50 mm above the screen centre, release the arm, and record the sampling start. Confirm the workspace is clear and start automatic calibration.
- **Optional**
  - Choose **Fast** for a horizontal, securely fixed screen and a compliant stylus. Use **Regular** for individual contact searches or retry in Regular mode if offered.
  - If the fit needs review, inspect the results and follow the prompt to continue boundary verification or resample.
  - If automatic parking fails, record a **Safe Position** clear of the screen and camera, then check that the full screen is visible.
- **Done when** — Hover and contact boundary checks pass and the safe position is set. Confirm the screen, camera, and tool have stayed in place, then select **Save and Use** and check for **Calibration complete**.

When a batch supplies VLM settings, automatic sampling also uses the model as a recovery planner. Recoverable failures such as lost touch, invalid measured heights, or transient visual loss produce a structured evidence pack instead of immediately ending the screen. The planner can retry the current point or height segment, restart the screen, fall back to measured standard sampling, or stop. Model failures automatically use the existing fixed recovery policy, and each decision/result is appended beside the controller audit log in `calibration-recovery.jsonl`.

### Saved setups and multiple screens

- Restore a saved setup if the hardware is still in place. Recheck camera mapping and controller readiness.
- Camera moved → recheck and confirm camera mapping. Arm moved → redo mechanical calibration. Screen moved → redo both.
- For multiple screens on one camera, map them and keep their pages open. Use **Calibrate multiple screens** to set the order and follow the prompts for a shared safe position.
- Camera imaging is calibrated for each screen independently. All mapped screens are scored during one shared focus, exposure, white-balance and tone sweep, then switching the active screen in the management UI applies that screen's saved values.

## Run a test

1. Open the calibrated device in the management UI. Check the corrected preview, then try a tap or swipe to confirm the stylus lands where expected.
2. On the service computer, open the management UI through `localhost`. In settings, under **Midscene Connect**, select **Show connection details** and copy a screen URL and the token.
3. Run a Midscene test with `agentOverConnectProtocol({ url, token })` from `@midscene/connect`, or open the Playground with `npx @midscene/connect playground --url <screen URL> --token <token>`. Each calibrated screen has its own URL (`/devices/<screen-id>`). The [connect example](../../../examples/connect.ts) shows how to connect and query what's visible on screen.

## Tuning tips

Open **Robot settings → Motion & history → Motion Settings** for the calibrated screen.

- **Press depth.** If the tip lands in the right place but taps intermittently fail, increase **Press Depth (mm)** in small increments. Reduce it if the stylus compresses too far or the screen flexes. Test a tap after each change and use the shallowest depth that registers reliably.
- **Speed.** Lower **Base Speed** and **Base Acceleration** for gentler taps and swipes on the selected screen. To change the whole arm's speed, let it come to a stop, disable it, and adjust **Global Speed (%)** in **Controller Motion Parameters**. Test a motion after re-enabling.
