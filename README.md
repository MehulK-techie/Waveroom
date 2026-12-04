# WaveRoom

A local-first and internet-capable watch party, lossless audio streamer, video call room, collaborative queue, and headset media controller. Guests join from any phone or laptop browser with zero app downloads.

## Why WaveRoom vs. Google Meet

| Capability | WaveRoom | Google Meet |
| :--- | :--- | :--- |
| **Audio fidelity** | Uncompressed **48 kHz 16-bit stereo PCM** on LAN; **510 kbps stereo Opus** over internet | Speech-compressed mono/low-bitrate audio |
| **Screen share** | Up to **12 Mbps at 60 fps** with cinema motion or sharp text modes | Throttled bitrate (~1.5–2 Mbps) |
| **Offline / Hotspot mode** | Works with **zero internet** on local Wi-Fi or mobile hotspot (<20 ms latency) | Requires constant internet |
| **Session limits** | Unlimited duration, no account sign-in required | 60-minute cap on free group calls |
| **Collaborative queue** | Anyone can queue YouTube links, upload audio/video files, and upvote tracks | Not supported |
| **Headset & Bluetooth sync** | Control host playback via TWS earbud taps; 0–300 ms Bluetooth lip-sync offset | Not supported |

## Quick Start (No Code Editor Required)

### Windows 11
1. Extract the ZIP folder.
2. Double-click **`Start-WaveRoom.bat`**.
   - Automatically installs dependencies on first run, configures Windows Firewall ports (`3443` and `3000`), starts the local server, and opens WaveRoom in a standalone app window.
3. *(Optional)* Double-click **`Install-Desktop-App.bat`** to pin WaveRoom to your Desktop and Start Menu.
4. *(Optional)* Double-click **`Go-Online.bat`** to generate a public HTTPS link so friends on different networks can join.

### Linux (Fedora / Ubuntu) & macOS
```bash
chmod +x start.sh
./start.sh
```

### Connecting Phones on Wi-Fi
- Scan the QR code shown in the WaveRoom sidebar, or open the `https://<LAN-IP>:3443` link (tap **Advanced → Proceed** once for the local self-signed certificate).
- If a mobile browser blocks self-signed HTTPS, open the **`http://<LAN-IP>:3000`** fallback link shown right below the QR code.
