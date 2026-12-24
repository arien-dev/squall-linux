# SQUALL – Linux-Desktop-App

Eigenständige Linux-Desktop-App (Electron + React + TypeScript) für den Ende-zu-Ende-verschlüsselten Messenger **SQUALL**. Dieses Repository enthält **ausschließlich** die Dateien der Linux-App und einen GitHub-Actions-Workflow, der das AppImage baut. Web-App, Worker und Server sind nicht Teil dieses Repositories und werden hier nicht verändert.

- App-ID: `de.arien-dev.squall`
- Version: `3.1.0`
- Ziel: Linux x86_64, AppImage
- Electron `45.8.2`, React `19`, TypeScript (strict), electron-vite `6`, electron-builder `26.18.0`
- Laufzeit-Abhängigkeiten: `ws`, `qrcode`, `jsqr`, `zod` – **keine** nativen Module, kein `keytar`

## Architektur

Der **Main-Prozess besitzt sämtliche Geheimnisse und Netzwerkzugriffe**: private Schlüssel, Session-Token, Vault-DEK, API- und WebSocket-Kommunikation, Krypto, Entschlüsselung, Zwischenspeicher, Bild-Proxy, Benachrichtigungen, Anrufverwaltung, Tray und Fenster. Der **Renderer** ist eine reine Darstellungsschicht ohne Node-Integration und ohne direkten Netzwerkzugriff (`connect-src 'none'` im Produktions-CSP, `contextIsolation`, `sandbox`, `nodeIntegration: false`). Er erhält vom Main-Prozess nur fertige, bereits entschlüsselte Sichten (`AppSnapshot`, `ChatSummary`, `MessageView`, Mediendaten).

```
src/
  main/                 Electron-Hauptprozess (alle Rechte)
    index.ts            App-Lifecycle, app://-Protokoll, CSP, Permissions, Fenster, Tray, Deep Links, Benachrichtigungen
    session.ts          Sitzungs-Controller: Login/Registrierung, Vault, E2EE, Chats, Medien, Einstellungen, Sperren, Dead-Man
    ipc/register.ts     Explizite IPC-Allowlist mit Zod-Validierung und Sender-Prüfung
    api/client.ts       HTTP-API-Client (nur Main)
    ws/socket.ts        WebSocket-Client (nur Main)
    crypto/crypto.ts    WebCrypto: P-256 ECDH, AES-256-GCM, PBKDF2, scrypt, Schlüssel- und Medienverschlüsselung
    vault/              Vault (DEK-Wraps, Passcode, Kontopasswort, Keyring, Panik-Verifier), Safety-/Prefs-Store, Dateirechte
    cache/cache.ts      Verschlüsselter Cache (cache.enc)
    calls/manager.ts    Anrufverwaltung, Signalisierung, ICE-Puffer, Fenstersteuerung
    media/imageProxy.ts SSRF-sicherer Bild-Proxy (nur erlaubte Hosts, keine privaten Netze, Größen-/Typgrenzen)
    notifications/      Inhaltsaufbau, Vorschau-Regeln, Dedup
    system/             Autostart, Desktop-Integration, Deep Links (squall://)
  preload/              contextBridge-APIs (window.squall, window.squallCall) – nur feste, explizite Methoden
  renderer/             React-19-Oberfläche (Auth, Workspace, Einstellungen, Support, Admin, Anruffenster)
  shared/               Gemeinsame Typen, Wire-Protokoll, Krypto-Hilfsfunktionen, Link-/Kartenlogik, Anruf-Zustandsmaschine
tests/                  Vitest: Unit-Tests (Krypto, Vault, Anrufe, Benachrichtigungen, Links, System) und Renderer-Tests
build/                  App-Icons und Build-Ressourcen
scripts/sha256.mjs      Erzeugt .sha256 neben dem gebauten AppImage
```

### E2EE und Formate

Die Formate sind byte-kompatibel zur Web-App: P-256-Schlüsselpaare, öffentlicher Schlüssel als Base64-JWK ohne `d`, verschlüsselter privater Schlüssel (`encryptedJwkB64`/`saltB64`/`ivB64`, PBKDF2), gemeinsames Geheimnis direkt als AES-256-GCM-Schlüssel, Nachrichten-Envelope (`ivB64`/`ciphertextB64`), optionales Padding (`padded_msg`, Zielgrößen 2048 + n·1024), Mediendateien als `IV || Ciphertext`, Steganografie in RGB-LSBs mit Präfix `AEGIS_STEGO:` (Alpha unverändert), Sicherheitsnummer (12 Gruppen à 5 Ziffern) und Schlüssel-Fingerprint. Alle Krypto-Operationen laufen im Main-Prozess; der Renderer sieht keine privaten Schlüssel.

### Vault und Sicherheit

- **Vault** (`vault.json`): Daten sind mit einem zufälligen 256-Bit-DEK AES-256-GCM-verschlüsselt. Der DEK liegt in mehreren Wraps vor: App-Passcode (scrypt), optional Kontopasswort (scrypt) und optional Systemschlüsselbund.
- **Keyring**: Nur mit echtem `safeStorage`-Backend (`gnome_libsecret`, `kwallet*`, …) – `basic_text`/`unknown` werden abgelehnt. Der schnelle Schlüssel wird zusätzlich per AES-GCM an den DEK gebunden.
- **Panik-Passwort**: Gespeichert wird nur ein salted scrypt-Verifier (konstanter Vergleich). Bei Eingabe werden Vault, Cache, Safety-Dateien, Schlüssel und Sitzung gelöscht; die App zeigt eine generische Fehlermeldung ohne Hinweis auf die Panik-Funktion.
- **Dead-Man-Switch**: Modi `off`, `24h`, `48h`, `7d`; Aktivität wird nur bei laufendem, entsperrtem Prozess aktualisiert. Ablauf führt beim nächsten Tick/Start zur Bereinigung.
- **Sperre**: optional automatisches Sperren nach Inaktivität; Fehlversuche werden exponentiell verzögert (30 s bis max. 15 min).
- **Dateirechte**: Verzeichnisse `0700`, Dateien `0600`, atomare Schreibvorgänge.
- **Cache**: verschlüsselt (`cache.enc`), wird beim Panik-Wipe und Logout entfernt.
- **IPC**: vollständige Allowlist, jede Nutzlast Zod-validiert; Main prüft Absender-WebContents und Frame-URL (`app://squall/` bzw. Dev-Server).
- **CSP (Produktion)**: `default-src 'self'`; `connect-src 'none'`; `object-src 'none'`; `frame-src 'none'`; `base-uri 'none'`; `form-action 'none'`; `worker-src 'none'`; Bilder nur `self`/`data:`/`blob:`.
- **Fenster**: `contextIsolation`, `sandbox`, kein Node im Renderer, kein `<webview>`, `setWindowOpenHandler` verweigert neue Fenster, Navigation nur auf eigene URLs, eigenes `app://squall/`-Protokoll mit Pfadprüfung.
- **Berechtigungen**: ausschließlich `media`; Kamera nur für aktive QR-Scan-Sitzung, Mikrofon nur für aktive Sprachaufnahme, beides im Anruffenster nur für den laufenden Anruf (Kamera nur bei Videoanruf). Alle anderen Berechtigungen werden abgelehnt.
- **Externe Links**: nur `http://`/`https://` (bzw. erlaubte Ziele) nach Whitelist-Prüfung über `shell.openExternal`; `javascript:`, `file:` usw. werden blockiert.
- **Bild-Proxy**: SSRF-Schutz (nur `https`, öffentliche Hosts, kein localhost/privates Netz/Link-Local, DNS-Auflösung und IP-Prüfung, Redirect-Kontrolle, Typ-/Größenlimit).
- **AppImage-Härtung**: Electron-Fuses (`runAsNode`, `NODE_OPTIONS`, `--inspect`, `onlyLoadAppFromAsar` deaktiviert), asar, **keine Source Maps**, kein `--no-sandbox`-Flag im Start (Chromium-Sandbox bleibt aktiv; Gearbeitet wird ausschließlich mit normalen Nutzerrechten).
- **Deep Links**: `squall://chat/<kennung>`, `squall://action/{new-chat,settings,support}`, `squall://admin/dashboard`; strenge Zeichen- und Längenprüfung. Werden im Fenster erst nach dem Entsperren ausgeführt.
- **Autostart / Desktop-Integration**: schreibt nur eigene `.desktop`-Dateien unter `$XDG_CONFIG_HOME`/`$XDG_DATA_HOME`, korrektes Exec-Quoting (`%%`, Anführungszeichen).

## Voraussetzungen und Build

Voraussetzungen: Node.js ≥ 22 (getestet mit Node 26), npm, Linux x86_64. Für den AppImage-Build lädt `electron-builder` das statische AppImage-Runtime-Toolset (`toolsets.appimage: "1.0.3"`) herunter; FUSE 2 wird nicht benötigt.

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run dist:linux
```

Weitere Skripte:

| Skript | Zweck |
| --- | --- |
| `npm run dev` | Entwicklungsmodus (electron-vite) |
| `npm run start` | Vorschau des Produktions-Builds |
| `npm run test:watch` | Tests im Watch-Modus |
| `npm run dist:linux` | AppImage x86_64 bauen + SHA-256 schreiben |
| `npm run dist:linux:arm64` | AppImage arm64 bauen (experimentell) |

Ergebnis des AppImage-Builds:

- `release/SQUALL-3.1.0-x86_64.AppImage`
- `release/SQUALL-3.1.0-x86_64.AppImage.sha256`

Das AppImage ist eigenständig (Electron, App-Code und Icons enthalten) und kann direkt gestartet werden:

```bash
chmod +x release/SQUALL-3.1.0-x86_64.AppImage
./release/SQUALL-3.1.0-x86_64.AppImage
```

**Systemabhängigkeiten zur Laufzeit:** ein übliches Linux-Desktop-System mit X11 oder Wayland (XWayland), GLib/GTK-Bibliotheken der Distribution, ein Benachrichtigungsdienst (für Desktop-Benachrichtigungen), ein Systemschlüsselbund (GNOME Keyring/KWallet, nur für die optionale Schnellentsperrung), ein Audiogerät und eine Desktop-Umgebung mit Tray-Unterstützung (für „In Tray schließen“). Der AppImage-Start nutzt die eingebaute Chromium-Sandbox; Systeme mit deaktivierten unprivilegierten User-Namespaces benötigen den AppArmor-Eintrag unten.

## GitHub Actions

`.github/workflows/build-appimage.yml` baut bei Push auf `main`, bei Pull Requests und manuell (`workflow_dispatch`) auf `ubuntu-24.04` mit Node 22: `npm ci`, Typecheck, Lint, Tests, Build und `npm run dist:linux`. Das erzeugte AppImage samt `.sha256` wird als Workflow-Artefakt (`SQUALL-AppImage-x86_64`) hochgeladen. Es werden keine Secrets und kein Deploy benötigt.

## AppArmor (Ubuntu 24.04+)

Auf Systemen, die unprivilegierte User-Namespaces per AppArmor einschränken, kann der Chromium-Sandbox-Start eines AppImages mit `Failed to create a user namespace` scheitern. Dann hilft ein eng begrenztes AppArmor-Profil, das nur `userns` für genau diese AppImage-Datei erlaubt. Profil anlegen als `/etc/apparmor.d/squall-appimage` (Pfad ggf. an den tatsächlichen Ablageort anpassen):

```apparmor
abi <abi/4.0>,
include <tunables/global>

profile squall-appimage /home/*/Applications/SQUALL-3.1.0-x86_64.AppImage flags=(unconfined) {
  userns,
}
```

Aktivieren und prüfen:

```bash
sudo apparmor_parser -r -W /etc/apparmor.d/squall-appimage
aa-status | grep squall-appimage
```

Zum Entfernen genügt das Löschen der Profildatei und `sudo apparmor_parser -R /etc/apparmor.d/squall-appimage`. Das Profil wird nicht mitgeliefert und nicht automatisch installiert; es ist ein System-Eingriff und optional auf Distributionen, auf denen die Sandbox ohne es startet. Es wird **weiterhin ohne `--no-sandbox`** gestartet.

## Funktionen und Grenzen

Die Linux-App bildet die Kernfunktionen der Web-App als Desktop-Client ab: Anmeldung/Registrierung (mit optionalem Einladungscode), Vault mit Passcode, optionalem Kontopasswort, Systemschlüsselbund-Schnellentsperrung, Panik-Passwort und Dead-Man-Switch, Chats (Direkt, Gruppen, Support, Burner), E2EE-Nachrichten mit Tippen/Lesen/Bearbeiten/Löschen/Reaktionen, verschlüsselte Medienanhänge, Sprachnachrichten, Standort- und Event-Nachrichten mit OpenStreetMap-Links, Bild-Vorschau, Steganografie (Einbetten/Decodieren in PNG-Bildern), QR-Code-Anzeige und -Scan für Kontakte, Kontaktkarten, Sicherheitsnummer/Fingerprint, Gruppenverwaltung, Einstellungen (Design, Schriftgröße, Blasengröße, Chat-Themes, eigene Blasenfarbe, Padding, Wasserzeichen, Benachrichtigungen, Vorschau, Stumm, Tray, Autostart, Auto-Lock, Auto-Unlock, Dead-Man, Desktop-Integration), Support-Tickets, Admin-Bereich (Statistiken, Einladungen, Einstellungen, Nutzer, Tickets) und ein eigenes Anruffenster für 1:1- und Gruppenanrufe (Audio/Video, Mesh, Klingelton, Stimm-Maske, Vollbild, immer im Vordergrund).

**Bewusste Einschränkungen (keine tote UI, nicht angeboten):**

- **Passkeys**: In der Linux-App nicht verfügbar; Passkeys werden nur in der Web-App unterstützt. Die Anmeldung erfolgt per Kennung/Passwort.
- **Push/FCM**: Kein Firebase/Web-Push. Benachrichtigungen und Anrufe funktionieren **nur, solange der SQUALL-Prozess läuft und der Vault entsperrt ist**; bei gesperrtem Vault oder beendetem Prozess gibt es keine Anrufbenachrichtigung und keine Anrufannahme. (Der Dead-Man-Switch wird ebenfalls nur bei laufendem Prozess bzw. beim nächsten Start ausgewertet.)
- **Stealth-/Tarnmodus, Biometrie, Bild-in-Bild, GPS-Ortung**: nicht Teil der Linux-App.
- **Autoupdate**: nicht implementiert; Updates erfolgen durch Austausch des AppImages.
- **Gruppenanrufe** nutzen vollständiges Mesh (ein Peer pro Mitglied), kein SFU; die praktische Teilnehmerzahl hängt von Bandbreite/CPU ab.
- **Wayland**: Anruffenster-Vordergrund/Fokus und `alwaysOnTop` sind unter Wayland compositorabhängig; unter X11 (oder XWayland) ist das Verhalten zuverlässig.
- **Tray**: hängt von der Desktop-Umgebung ab (StatusNotifier/AppIndicator). Ohne Tray beendet das Schließen des Hauptfensters die App.

## Tests und Verifikation

Automatisiert getestet (`npm test`, Vitest, 44 Tests in 6 Dateien):

- **Krypto**: P-256-Schlüsselerzeugung, öffentlicher JWK ohne `d`, verschlüsselter Private Key (richtig/falsch), WebCrypto-Referenzvektor für ECDH→AES-GCM, Padding-Grenzen, Medien-IV||Ciphertext inkl. falschem Schlüssel, Sicherheitsnummer/Fingerprint, Base64, Voice-Mask-Parameter, Theme-Kontrast.
- **Steganografie**: Roundtrip mit Präfix, Alpha unverändert, unabhängiger Referenzdecoder (MSB-first), zu kleines Bild.
- **Vault/Safety**: Anlage mit Passcode- und Kontopasswort-Wrap, Dateirechte `0700`/`0600`, falsche/richtige Passwörter, Passcode-Änderung (DEK bleibt, alter Passcode ungültig), Account-Wrap-Ersetzung, Wipe, Keyring nur mit echtem Backend (Mock; `basic_text`/nicht verfügbar abgelehnt), Panik-Verifier (kein Klartext, konstant), Fehlversuchs-Lockout (30 s → max. 15 min), Dead-Man-Zeitlogik/Aktivität/Clear.
- **Anrufe**: Call-Signal-Envelope, frische/veraltete/doppelte Offers, Busy, ICE-Puffer (max. 100) und Drain, Gruppen-Peer-Offers/Answer/End, Mesh-Regeln, Glare-Entscheidungen, 45-s-Ring-Timeout, Pending-Signal-Filter (max. 50).
- **Benachrichtigungen**: Vorschau nur bei Aktivierung + entsperrt, 140-Zeichen-Kürzung, Unterdrückung bei gesperrt/stumm/sichtbarem Chat/Dedup, Gruppen-/Support-Fälle, kritische Anrufbenachrichtigung ohne Call-ID/SDP.
- **Links/System**: URL-Extraktion, Karten-Koordinaten (OSM/Google/Apple), Adresserkennung, OSM-Link, Event-/Standorttexte, Deep-Link-Parsing/Allowlist, Exec-Quoting, Autostart-Datei in Temp-XDG, Desktop-Integration (nur eigene Datei, kein `--no-sandbox`).
- **Renderer (jsdom, gemockte Brücke)**: Login-Flow (ein Aufruf, Passkey-Hinweis), Lock-Screen mit falschem/richtigem Passcode, Panik-Fehlermeldung, Sandbox-Warnung und Sperrhinweis, Support-Ticket-Liste/Erstellung, Anruffenster mit Ablehnen (`declined`).

Zusätzlich verifiziert:

- `npm run typecheck`, `npm run lint`, `npm run test`, `npm run build` laufen fehlerfrei.
- `npm run dist:linux` erzeugt das AppImage und die `.sha256`; das AppImage wurde entpackt (`--appimage-extract`) und auf Inhalt geprüft: `.desktop`-Eintrag (`de.arien-dev.squall.desktop` mit `Exec=AppRun %U`, `MimeType=x-scheme-handler/squall;`), Icons in allen Größen, `resources/app.asar` (nur `out/**`, `package.json` und Laufzeitabhängigkeiten), 0 Source Maps, keine `.env`-/Secret-Dateien oder Token-Muster, Fuses gesetzt (RunAsNode, NODE_OPTIONS, `--inspect`, OnlyLoadAppFromAsar). `no-sandbox` kommt im Code nur als lesende Erkennung (`commandLine.hasSwitch('no-sandbox')`) für die Sandbox-Warnung vor, nicht als Startflag.
- Smoke-Test: Das AppImage wurde mit isoliertem `HOME`/`XDG_*` auf dem vorhandenen Display gestartet und lief 12 Sekunden ohne Absturz (per `timeout` beendet, Exit 124); es legte `prefs.json`, `safety.json` und Chromium-Profile an. Eine visuelle Prüfung der Oberfläche oder Interaktion war damit nicht verbunden.

**Nicht getestet (Umgebungsgrenzen):** echte Anrufe mit einem zweiten Peer (WebRTC-Medien, Mesh mit mehreren Teilnehmern), Mikrofon/Kamera, tatsächliche Desktop-Benachrichtigungen und Tray unter einer realen GNOME/KDE-Sitzung, Fokus/`alwaysOnTop` unter Wayland, AppArmor-Profil, Autostart/Desktop-Integration in einer realen Sitzung (nur Dateierzeugung in Temp-Verzeichnissen), echte Login-/API-/WebSocket-Kommunikation gegen den Produktiv-Worker, Systemschlüsselbund mit echtem Secret Service (nur Mock), sowie Verhalten auf anderen Distributionen als der Build-Umgebung.

## Build-Report

Wird nach dem lokalen AppImage-Build ergänzt (Dateiname, Größe, SHA-256).

- Datei: `release/SQUALL-3.1.0-x86_64.AppImage`
- Größe: 119.587.785 Bytes (ca. 114,0 MiB / 115 MB)
- SHA-256: `a3443210e2dc191677280a3225b10607589cefd4556c3e88cd6f0c058486385a`
- Checksumme verifiziert mit `sha256sum -c release/SQUALL-3.1.0-x86_64.AppImage.sha256` und unabhängig mit `sha256sum`.
- Build-Umgebung: Linux x86_64 (Arch, Kernel 7.3.9), Node 26.15.1, npm 12.2.3, electron-builder 26.18.0; AppImage-Toolset `appimage-tools-runtime-20251108` (statisch, kein FUSE 2 nötig).

## Hinweis zum Repository

Dieses Repository ist eigenständig (`arien-dev/squall-linux`) und enthält nur die Linux-Desktop-App. Die Web-App und der Worker im Repository `arien-dev/SQUALL-Messenger` bleiben unverändert; es ist **kein Worker-Deploy und keine Worker-Änderung** erforderlich. Die App kommuniziert mit dem bestehenden API-/WebSocket-Endpunkt.
