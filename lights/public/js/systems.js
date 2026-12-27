// What an iPhone browser can and can't do with each system.
// reach: 'web' works from Safari, 'relay' needs this app hosted with its relay, 'local' can't be done from a web page.
export const SYSTEMS = [
  {
    id: 'lifx', name: 'LIFX', reach: 'web', connect: true,
    why: 'LIFX’s cloud officially accepts calls from web pages.',
    steps: ['Open <a href="https://cloud.lifx.com/settings" target="_blank" rel="noopener">cloud.lifx.com/settings</a> and sign in with your LIFX app account.', 'Tap Generate New Token, name it, and copy it. LIFX shows it once.', 'Paste it below.'],
    fields: [{ id: 'token', label: 'Personal access token', secret: true }],
  },
  {
    id: 'govee', name: 'Govee', reach: 'web', connect: true,
    why: 'Govee’s cloud accepts calls from web pages, using a free personal API key. Models Govee hasn’t opened to its API won’t be listed.',
    steps: ['In the Govee Home app: Profile, then Settings, then Apply for API Key. Govee emails you the key.', 'Paste it below.'],
    fields: [{ id: 'key', label: 'Govee API key', secret: true }],
  },
  {
    id: 'hue', name: 'Philips Hue', reach: 'relay', connect: true,
    why: 'Safari can’t talk to the Bridge on your Wi-Fi from a secure page, so this uses Hue’s own cloud. You need a Hue Bridge that is linked to your Hue account; Bluetooth-only bulbs won’t work.',
    steps: ['Not sure you have a Bridge? On your home Wi-Fi, open <a href="https://discovery.meethue.com/" target="_blank" rel="noopener">Philips’ Bridge finder</a>. An empty <code>[]</code> means none was found.', 'Make a free account at <a href="https://developers.meethue.com/my-apps/" target="_blank" rel="noopener">developers.meethue.com</a> and add a Remote Hue API app.', 'Use this callback address: <code id="cb"></code> <button class="link" data-act="copycb">Copy</button>', 'Paste the ClientId and ClientSecret below. You’ll then approve access on Philips’ page.'],
    fields: [{ id: 'clientId', label: 'ClientId' }, { id: 'secret', label: 'ClientSecret', secret: true }],
    submit: 'Continue to Philips Hue',
  },
  {
    id: 'tuya', name: 'Tuya and Smart Life', reach: 'relay', connect: true,
    why: 'One connection covers both apps, plus many store-brand bulbs that pair with them. Tuya’s trial is free but has a monthly call limit and must be renewed on their site.',
    steps: ['Make a free account at <a href="https://platform.tuya.com/" target="_blank" rel="noopener">platform.tuya.com</a> and create a Cloud project in your region’s data center.', 'In the project: Devices, then Link App Account. Scan the QR code from the Smart Life or Tuya app’s Me tab. With only one iPhone, screenshot the code and try picking it from Photos in the scanner; otherwise show it on any other screen.', 'Copy the Access ID and Access Secret from the project’s Overview.'],
    fields: [
      { id: 'id', label: 'Access ID' }, { id: 'secret', label: 'Access Secret', secret: true },
      { id: 'host', label: 'Data center', options: [['openapi.tuyaus.com', 'Western America'], ['openapi-ueaz.tuyaus.com', 'Eastern America'], ['openapi.tuyaeu.com', 'Central Europe'], ['openapi-weaz.tuyaeu.com', 'Western Europe'], ['openapi.tuyain.com', 'India'], ['openapi.tuyacn.com', 'China']] },
    ],
  },
  { id: 'nanoleaf', name: 'Nanoleaf', reach: 'local', why: 'Its open API lives only on your Wi-Fi, over plain http. Safari blocks a secure page from calling it, and there’s no public cloud API.', instead: 'Add it to Apple’s Home app; most Nanoleaf lights support HomeKit or Matter.' },
  { id: 'wiz', name: 'WiZ', reach: 'local', why: 'WiZ’s local control uses UDP network messages. No browser can send those.', instead: 'If your bulb supports Matter, share it from the WiZ app to Apple’s Home app.' },
  { id: 'kasa', name: 'Kasa', reach: 'local', why: 'Kasa bulbs use a direct network connection that browsers can’t open, and TP-Link has no public API for personal use.', instead: 'Use the Kasa app’s Siri Shortcuts, or Apple’s Home app for HomeKit and Matter models.' },
  { id: 'tapo', name: 'Tapo', reach: 'local', why: 'Tapo uses an encrypted session on your Wi-Fi that a secure web page isn’t allowed to open. TP-Link has no public API for personal use.', instead: 'Matter models can be added to Apple’s Home app from the Tapo app.' },
  { id: 'matter', name: 'Matter', reach: 'local', why: 'Pairing needs Bluetooth, local network discovery and a stored security key. Only native apps get those on iPhone.', instead: 'Apple’s Home app is a free Matter controller that is already on your iPhone.' },
  {
    id: 'ha', name: 'Home Assistant', reach: 'server', connect: true,
    why: 'Optional. Free software for an always-on computer at home. It can control Nanoleaf, WiZ, Kasa, Tapo and Matter lights, and this app can control it.',
    steps: ['You need an https address for your Home Assistant.', 'Add <code id="origin"></code> to <code>cors_allowed_origins</code> under <code>http:</code> in its configuration.', 'As an administrator, create a long-lived access token in your profile’s Security tab.'],
    fields: [{ id: 'url', label: 'Home Assistant address', placeholder: 'https://…' }, { id: 'token', label: 'Long-lived access token', secret: true }],
  },
];
