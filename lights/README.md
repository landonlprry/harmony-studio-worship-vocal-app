# Houselights

A light controller for iPhone. No app to buy, no subscription, nothing to install. It is separate from Harmony
Studio and lives entirely in this folder.

## What an iPhone browser can really do

| System | From Safari? | How |
| --- | --- | --- |
| LIFX | Yes | LIFX's cloud API officially supports web pages. Free personal token. |
| Govee | Yes | Its cloud API answers web pages. Free personal API key. Only models Govee has opened to its API. |
| Philips Hue | Yes, with the relay | Hue's cloud API and a free developer account. Needs a Hue Bridge linked to your Hue account. |
| Tuya, Smart Life | Yes, with the relay | Free Tuya developer project. The free trial has a monthly limit and needs renewing. |
| Nanoleaf | No | Local network only, over plain http, which Safari blocks from a secure page. |
| WiZ | No | Local UDP messages, which browsers can't send. |
| Kasa | No | Raw local network connection, which browsers can't open. |
| Tapo | No | Encrypted local session that secure web pages can't open. |
| Matter | No | Pairing needs Bluetooth and local discovery, so only native apps can do it. |

For the last five, the free iPhone option is Apple's **Home** app, for models that support HomeKit or Matter. If you ever
have an always-on computer at home, the free Home Assistant software can control all of them, and this app can control
Home Assistant.

A web page can't scan your Wi-Fi. "Discovery" here means the maker listing the lights on the account you signed in to,
plus a link to Philips' own page that reports a Hue Bridge on your internet connection.

## Put it on your iPhone

### LIFX and Govee (simplest): GitHub Pages

In this repository: Settings, Pages, Deploy from a branch, pick the branch and `/ (root)`. The app will be at
`https://<owner>.github.io/<repo>/lights/public/`. There is no relay there, so Hue and Tuya can't connect.

### LIFX, Govee, Philips Hue and Tuya: Cloudflare Workers

This hosts the app and its relay together on your own free account. The relay is `worker.js`.

1. Make a free account at dash.cloudflare.com, then tap Create app and import this repository from GitHub.
2. Project name `houselights`, build command empty, deploy command `npx wrangler deploy`, path (root directory) `lights`.
3. The first build uses the `main` branch. If this folder isn't on `main`, that build fails: go to Settings, Build, and set
   the production branch to the one that has it. The next push to that branch starts a new build.
4. Open the `workers.dev` address it gives you in Safari, then Share, Add to Home Screen.

Use the Home Screen icon, not a Safari tab: Safari may delete a site's saved data after a week without a visit.

## Safety rules, enforced in `public/js/engine.js`

- A light must report an ID, a maker and a model, and you must switch it on under Connect, before anything is sent to it.
- Original settings are read and saved before the first change. If they can't be read, nothing is sent. They survive a
  reload and are only forgotten when the light's system accepts the restore or you tap Keep.
- Effects never change a light more than once every 3 seconds, and a rainbow never jumps more than 45° of hue. No strobe.
- There is no code to reset a device or change its network settings, and the relay's list of addresses excludes them.

## Limits

- iPhone pauses web pages when the screen locks. Rainbow, random colors and pranks need the app open. The app asks to keep
  the screen on. A prank that comes due while paused is reported as missed, not sent late.
- LIFX and Hue run dimming inside the light, so a plain dim continues after you lock the phone.
- Govee and Tuya can't fade, so effects on them move in small steps every 10 seconds.
- "Online" and "confirmed" repeat what the maker's cloud reports. Except for LIFX, that means the command was accepted, not
  that the bulb was seen to change.
- An animated scene started in LIFX, Hue or Govee's own app can't be read back, so restore returns the color and brightness only.
- A light that was already off, and is off again when you restore, stays off. Except on LIFX, its last color isn't reset.
- Sign-ins are stored unencrypted in the app's storage on your iPhone.

## Tests

`npm test` checks the adapters, safety rules, effects, restore and relay. `node test/ui.mjs shots` drives the whole app in an
iPhone-sized browser (needs Playwright). Both use stand-in
clouds in `test/cloud.mjs`; the app itself has no demo mode.
