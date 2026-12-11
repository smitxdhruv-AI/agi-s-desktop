# AGI-S Desktop

The AGI-S app in a native window, plus an agent that can work on your computer.
Built on Electron, the same foundation as Claude's desktop app.

## Run it

```
cd desktop
npm install
npm start            # opens AGI-S against https://agi-s.onrender.com
npm run dev          # against your local frontend on http://localhost:5173
npm run dist         # builds the Windows installer into desktop/release/
```

Set `AGIS_APP_URL` to point the app at a different deployment.

## What the agent can do on this PC

Open **Agent** in the sidebar. Inside the desktop app the agent gets extra tools:

| Tool | Needs your OK |
| --- | --- |
| List and read files in granted folders | no |
| See the screen (window, clickable elements, screenshot description) | no |
| Write files, run shell commands, click, type, press keys, open apps | yes — once, or always for that task |

- **Folders:** the agent only touches folders you add (Agent rail → *Add folder*, or the tray menu).
  Links that point outside a granted folder are refused.
- **Passwords:** typing into a password field is always refused.
- **Stop:** `Ctrl+Alt+Esc` stops the running task from anywhere. `Ctrl+Alt+Space` shows or hides AGI-S.
- **Closing the window** keeps AGI-S in the tray; quit from the tray menu.

Screen reading uses NVIDIA Nemotron 3 Nano Omni (set `AGIS_MODEL_VISION` on the server to change it)
plus Windows UI Automation for exact click positions.
