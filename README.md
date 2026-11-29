# Radlers Dito

Online-Mehrspieler-Partyspiel für 3–15 Personen, digitale Umsetzung von „Dito!“: Denk so wie die anderen, am besten wie **genau einer** von ihnen.

- **Server:** Node.js, Express und Socket.IO. Es ist ein einziger Dienst, der auch das Frontend ausliefert, deshalb gibt es kein CORS.
- **Der Server ist die einzige Quelle der Wahrheit:** Spielstand, Sperrregeln, Abgleich und Punkte werden nur dort berechnet. Begriffe der anderen schickt er erst ab der Auswertung an die Clients.
- **Speicher:** Alles liegt im Arbeitsspeicher, es gibt keine Datenbank. Räume werden automatisch gelöscht: nach 2 h ohne Aktion, nach 15 min ohne verbundene Spieler oder 30 min nach der Endwertung.

## Dateien

```
server.js           Spiellogik + Webserver
package.json        Abhängigkeiten (express, socket.io, qrcode)
public/index.html   komplettes Frontend (HTML/CSS/JS)
public/karten.json  Kartenset
README.md
```

## Karten erweitern

`public/karten.json` ist eine Liste von Karten. Jede Karte hat genau 2 Kategorien:

```json
{ "id": "std-11", "kategorien": ["Etwas Rundes", "Dinge im Büro"], "quelle": "standard" }
```

- `id` muss eindeutig sein.
- `quelle` ist `"standard"` oder `"eigen"`. So kannst du dein eigenes Kartenset dauerhaft in derselben Datei pflegen.
- Alle Karten der Datei kommen in den Stapel. Nach einer Änderung startet Render den Dienst automatisch neu.
- Zusätzlich kann der Spielleiter in der Lobby Karten nur für die laufende Sitzung hinzufügen.
- Innerhalb eines Spiels wird keine Karte doppelt gezogen.

## Einstellungen (Umgebungsvariablen)

| Variable    | Pflicht | Bedeutung                                              |
|-------------|---------|--------------------------------------------------------|
| `HOST_PIN`  | ja      | Spielleiter-PIN zum Erstellen von Spielen              |
| `PORT`      | –       | setzt Render automatisch                               |
| `MAX_ROOMS` | –       | maximale Anzahl gleichzeitiger Räume (Standard 20)     |

Ohne `HOST_PIN` kann niemand ein Spiel erstellen.

## Lokal starten

```bash
npm install
HOST_PIN=1234 npm start     # dann http://localhost:3000 öffnen
```

## Auf Render veröffentlichen (kostenloser Tarif)

1. Auf <https://dashboard.render.com> in deinem Workspace: **New + → Web Service**.
2. **Git Provider → GitHub**, Repository **Radlers-Dito** auswählen (eventuell erst bei „Configure account“ den Zugriff auf das Repo erlauben).
3. Einstellungen:
   - **Name:** `radlers-dito` (ergibt `https://radlers-dito.onrender.com`; ist der Name vergeben, hängt Render etwas an)
   - **Region:** Frankfurt (EU Central)
   - **Branch:** `main`
   - **Runtime / Language:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** **Free**. Dafür ist keine Zahlungsmethode nötig.
4. Unter **Environment Variables → Add Environment Variable**: `HOST_PIN` = deine geheime PIN.
5. **Deploy Web Service** klicken und warten, bis „Live“ erscheint. Dann die URL öffnen.
6. Optional: Unter **Settings → Health Check Path** `/healthz` eintragen.

Hinweis zum Kaltstart: Der kostenlose Dienst schläft nach ca. 15 min ohne Besucher ein. Der erste Aufruf danach dauert bis zu einer Minute, in dieser Zeit zeigt Render selbst eine Warteseite. Steht die Seite, zeigt das Spiel „Server wird gestartet …“, bis die Verbindung aufgebaut ist. Tipp: Die Seite ein paar Minuten vor dem Spieleabend einmal öffnen.

## Testcheckliste

Am besten mit mindestens 3 Geräten testen: iPhone (Safari), Google Pixel (Chrome), Samsung (Samsung Internet oder Chrome).

- [ ] **Kaltstart:** Nach längerer Pause öffnen. Die Ladeanzeige erscheint, danach die Startseite.
- [ ] **PIN:** Mit falscher PIN kommt ein Fehler, mit richtiger PIN wird der Raum erstellt.
- [ ] **Beitritt:** QR-Code mit 2 Handys scannen, der Raum-Code ist vorausgefüllt. Ein doppelter Name wird abgelehnt.
- [ ] **QR-Code:** Er ist bei jedem Spieler in der Lobby sichtbar, „Link teilen“ funktioniert.
- [ ] **Eigene Karte:** In der Lobby hinzufügen, sie taucht im Spiel irgendwann auf.
- [ ] **Start:** Mit 2 Spielern ist „Spiel starten“ gesperrt, ab 3 aktiv.
- [ ] **Kategorie:** Nur die ziehende Person (und der Admin) sieht beide Kategorien. Nach der Wahl sehen alle die Kategorie groß.
- [ ] **Eintragen:** Feld antippen und Begriff eingeben. Die Tastatur geht auf, das Feld zeigt die Kartennummer, das Handy vibriert (Android; iOS unterstützt keine Vibration).
- [ ] **Max. 3 pro Karte:** Ein vierter Begriff zur selben Karte geht nicht.
- [ ] **Geheim:** Die Begriffe der anderen sind vor der Auswertung nicht sichtbar.
- [ ] **Auto-Wechsel:** Sobald alle 3 Begriffe haben, folgt die nächste Karte. Bisherige Felder zeigen 🔒 und lassen sich nicht ändern.
- [ ] **Admin weiterschalten:** Ein Spieler trägt nur 2 Begriffe ein, der Admin schaltet weiter. Dieser Spieler sieht „Nachtragen“ (orange) und kann den fehlenden Begriff zur früheren Kategorie in ein freies Feld eintragen. Das Feld ist mit „nachg.“ markiert.
- [ ] **Reconnect:** Ein Handy 30 s sperren, dann zur App wechseln. Den Flugmodus kurz an und aus. WLAN ↔ Mobilfunk wechseln. Jedes Mal ist man wieder im Spiel, das Raster ist erhalten.
- [ ] **Wiederbeitritt:** Den Tab schließen und die Seite neu öffnen, man landet automatisch wieder im Raum.
- [ ] **Warteliste:** Während des Spiels tritt jemand Neues bei und landet auf der Warteliste. Nach „Neues Spiel“ spielt diese Person mit.
- [ ] **Admin-Wechsel:** Der Admin tippt „Spiel verlassen“, ein anderer Spieler wird sofort Spielleiter. Ist der Admin nur offline, wechselt die Rolle nach ca. 45 s.
- [ ] **Spieler entfernen:** Der Admin tippt ✕ bei einem Spieler, dieser fliegt raus.
- [ ] **Auto-Abgleich:** „Apfel“, „ apfel “ und „APFEL“ ergeben Gruppen mit der richtigen Farbe: 2 Spieler gold, ab 3 Spielern grün. Nicht erkannte Begriffe bleiben weiß.
- [ ] **Doppelt:** Derselbe Begriff zweimal in einer Kategorie ergibt einmal „doppelt“ (rot).
- [ ] **Manuell verknüpfen:** Eigenes weißes Feld antippen und unten „Verknüpfen“ wählen. Der andere sieht die Anfrage, nimmt an, und beide Felder färben sich live. „Lösen“ macht es wieder rückgängig. Eine Ablehnung lässt das Feld weiß.
- [ ] **Auswertung beenden:** Nur der Admin kann das. Weiße Felder werden rot, die Punkte erscheinen.
- [ ] **Linienbonus:** Eine volle Zeile oder Spalte aus gold/grün wird eingerahmt, am Rand steht der Bonus. Werte: oben 3, Mitte 2, unten 1; links 1, Mitte 2, rechts 3. Diagonalen zählen nicht.
- [ ] **Zwischenwertung:** Feldpunkte + Linien pro Spieler. Ein Antippen eines Namens zeigt dessen Raster.
- [ ] **Endwertung:** Rangliste nach 3 Rastern, Gewinner mit 👑 hervorgehoben, bei Gleichstand geteilter Platz.
