# Registro de cambios (CHANGELOG)

> **Convención (para Cristian y para Claude):** cada vez que hacemos `git push`,
> anotamos acá lo que quedó: **qué** se cambió, **cómo** se hizo y **por qué**.
> Sirve para entender el estado actual sin leer todo el código —
> especialmente si Claude pierde el contexto. Lo más nuevo va arriba. Cada
> entrada lleva el hash del commit.

---

## 2027-01-01 Chat: mensajes de hasta 20000 caracteres

- **Qué:** `CHAT_TEXT_MAX` 2000 → 20000 (server `chat-util.ts` y client `lib/chat.ts`).
- **Por qué:** los textos largos no se enviaban (el server los rechazaba y solo sonaba el "thunk"). Requiere reiniciar el servidor.

## 2026-12-26 Bitrate adaptativo v2 (por sender, con deltas reales)

- **Fallas de v1:** aplicaba la peor pérdida/RTT de cualquier sender a todos (un peer malo te bajaba con todos) y releía `fractionLost` viejo cada 2 s, que dividía el tope hasta el piso → todos a 6 kbps.
- **v2:** tope por sender; pérdida = Δperdidos/Δenviados del intervalo (sin paquetes nuevos no decide); ignora RTT; baja x0,7 solo tras 2 intervalos seguidos con >8 % de pérdida, piso 16 kbps; sube x1,25 tras 10 s con <2 %.

## 2026-12-26 Bitrate adaptativo APAGADO

- **Qué:** `ADAPTIVE_BITRATE = false`.
- **Por qué:** bajó a todos al piso a la vez (Cristian, en la LAN del Pi sin pérdida, mandaba 6 kbps) → todos se escuchaban horrible. Toma la peor pérdida/RTT de cualquier sender (cualquier peer con mala conexión en P2P) y se la aplica a todos los senders. No reactivar sin rediseñarlo por sender y con límites más sanos.

## 2026-12-25 Bitrate adaptativo: piso 8 kbps y baja más rápido

- **Qué:** el adaptativo ahora baja x0,5 por paso (antes x0,6) hasta un piso de 8 kbps (antes 24). Opus sigue siendo inteligible a 8 kbps.
- **Por qué:** con datos malísimos (Edu) 24 kbps seguía siendo demasiado para su subida.

## 2026-12-25 Servidor: pingTimeout 30 s → 60 s

- **Por qué:** con datos muy malos (Motorola de Edu) la red se corta más de 30 s y el servidor lo echaba por "ping timeout", forzando una reentrada completa que corta el audio. Con 60 s esos baches se sobreviven sin reentrar. Requiere reiniciar el servidor.

## 2026-12-25 Android: socket se queda en polling (sin upgrade a WebSocket)

- **Qué:** `upgrade: !isAndroid` en `io()`.
- **Por qué:** en el Samsung de Edu el polling conectaba bien pero el WebSocket (conexión TCP aparte) moría con "transport error" a los ~80 s con mala señal.

## 2026-12-25 Android con mala señal: no forzar reconexión por cambios de estimación de red

- **Qué:** la sonda de socket muerto ya no se dispara con cada `navigator.connection` change, solo si cambia el tipo de red (wifi/celular). Además tolera más: 3 pings de 12 s (antes 2 de 8 s).
- **Por qué:** en Android ese evento salta todo el tiempo con mala señal; un enlace lento pero vivo fallaba la sonda y se reconectaba a la fuerza cada ~1 min (Edu, Samsung). iPhone no tiene ese evento, por eso Franco no se cortaba en el mismo lugar.

## 2026-12-25 Teléfonos: socket arranca por polling y sube a WebSocket

- **Qué:** en Android/iPhone `io()` usa `transports: ["polling", "websocket"]` (en computadoras sigue WebSocket primero).
- **Por qué:** con mala señal el Samsung de Edu cargaba la página pero la conexión WebSocket aparte nunca llegaba al servidor; el polling usa la conexión HTTP/2 que ya anda y después sube a WebSocket.

## 2026-12-25 Bitrate adaptativo de subida + compresión en Caddy

- **Bitrate adaptativo:** cada 2 s se leen los reportes RTCP de los senders de audio (P2P y productor SFU). Con pérdida > 5 % o RTT > 800 ms el tope baja (x0,6, piso 24 kbps); tras 10 s limpios vuelve a subir (x1,3) hasta el bitrate de la sala. Local, no cambia la sala. Por qué: con mala señal (iPhone en la calle, Samsung de Edu) los 128 kbps fijos saturaban la subida y los demás te perdían.
- **Caddy `encode zstd gzip`:** la app viajaba sin comprimir (~730 KB); en datos malos la carga se cortaba (Edu no podía entrar desde el Samsung). Ahora ~1/3. Config en `deploy/pi/caddy`.

## 2026-12-25 Samsung mudo al entrar (micrófono guardado)

- **Qué:** en `getSelectedMicStream`, en Android se cierra el micrófono abierto antes de volver a abrir el micrófono guardado por id exacto.
- **Por qué:** abría el segundo con el primero todavía abierto, Chrome no entraba en modo comunicación y el Samsung de Edu mandaba silencio (lo oían a él, él no se oía). Mismo patrón que el arreglo del 6b3b14f.

## 2026-12-21 Apagado el diagnóstico de teléfonos (batería)

- **Qué:** el diagnóstico temporal de celulares (muestreo cada 50 ms + getStats de todos los peers y un fetch cada 10 s) queda apagado con `PHONE_DIAG = false` en `useMediasoup.ts`.
- **Por qué:** seguía activo en todo Android/iPhone y gastaba batería (Edu, Android/APK, reportaba que se le drenaba y lo sacaba).

## 2026-12-21

### Zumbidos (Alt+Z) en ráfaga llegan a todos

**Qué:** al mandar varios zumbidos seguidos, el que los mandaba oía la ráfaga pero los demás solo uno.
**Por qué:** el servidor descartaba cualquier zumbido a menos de 5 s del anterior del mismo remitente
(`NUDGE_MIN_MS`); el emisor los oía igual porque se reproducen localmente antes de enviarse.
**Cómo:** se quitó el límite del servidor (sin límite, decisión de Cristian). Del lado que recibe suena
cada zumbido; el anuncio para lector de pantalla y la línea del chat salen una vez por ráfaga y por
remitente (3 s), para no inundar NVDA ni el chat. **Requiere reiniciar `sonicroom`.**

---

## 2026-12-05

### iPhone sin supresión: más volumen (solo iOS) + Milu a la izquierda

**Milu se oía a la izquierda:** el centrado del micro mono del iPhone (que copia L→R si R viene
vacío) se resolvió tras recargar; telemetría temporal confirmó R=0 y centrado activo. Telemetría quitada.
**Volumen sin supresión en iPhone:** con supresión ON, el VPIO de iOS aplica AGC (voz fuerte y pareja);
sin supresión el micro crudo se percibía bajito (picos ~0.4 medidos, promedio bajo). Se agregó una
ganancia de compensación (~+11 dB, `MIC_MAKEUP_NO_SUPPRESSION`) antes del limitador.
**Corrección (c5fa4f2 → este commit):** la compensación se había aplicado a TODOS (escritorio/Android)
y metía cada voz en el limitador → compresión fuerte para todos. Ahora es **solo iOS**, solo sin
supresión y fuera de jam; en el resto la ganancia es 1 (transparente, igual que antes).

---

## 2026-10-04

### Samsung: al activar la supresión en plena llamada dejaban de oírla

**Qué:** Maga (Samsung) activaba la supresión de ruido en la llamada y nadie la oía; al desactivarla
volvía. Solo funcionaba si la activaba, salía y volvía a entrar.
**Por qué (código fuente de Chromium, `AudioManagerAndroid::MakeAudioInputStream`):** Android pone el
teléfono en **modo comunicación** (`MODE_IN_COMMUNICATION`) solo cuando se abre un micrófono con
procesamiento (AEC) y **no hay otro micrófono abierto** (`has_input_streams`). Nuestro cambio de
supresión abría el micrófono nuevo (con procesamiento) mientras el viejo (sin procesamiento) seguía
abierto → nunca se activaba el modo → en Samsung esa captura da silencio. Al entrar de cero con la
supresión ya activada no hay otro micrófono abierto, por eso ahí funcionaba.
**Cómo (`client/src/hooks/useMediasoup.ts`, efecto de cambio de micrófono):** en **Android** se cierra
primero el micrófono viejo, se espera 200 ms y recién ahí se abre el nuevo; si falla, se vuelve a la
configuración anterior para no dejarla sin micrófono. Cubre también salir del modo ensayo y cambiar de
micrófono. Escritorio/iOS sin cambios.
**Verificado** (Edge headless con user-agent de Samsung, P2P y SFU): el viejo se cierra antes de pedir
el nuevo (0 micrófonos abiertos al pedirlo), el otro la vuelve a oír tras un corte de ~250 ms por
cambio, silencio respetado, doble cambio rápido OK, sin errores. El hardware Samsung en sí solo lo
confirma Maga.

---

## 2026-09-30 (b)

### Grabación: pistas completas (se perdía el principio y el final de cada una)

**Qué:** en la verificación en producción las pistas salían ~4 s más cortas que la grabación.
**Por qué (medido en la Pi con su ffmpeg):** (1) **final:** al detener se mandaba SIGINT a ffmpeg y en
el MISMO instante se cerraba el consumidor → no llegaba más RTP, y ffmpeg solo atiende el primer SIGINT
cuando recibe un paquete: quedaba colgado hasta que otro corte lo mataba ("Immediate exit requested",
sin trailer, se perdía el audio que tenía en buffer — prueba: 4,0 s guardados de ~6). (2) **inicio:**
ffmpeg tarda ~420 ms en abrir su puerto UDP (Pi en reposo; más con varias capturas a la vez) y se
esperaba fijo 250 ms → se tiraban los primeros paquetes.
**Cómo (`server/src/recording.ts`, `recording-util.ts`):** cierre ordenado: SIGINT con el RTP todavía
fluyendo y se cierra el consumidor recién cuando ffmpeg terminó (medido: cierra en 62 ms con archivo
completo); si no puede (persona silenciada o que se fue → sin RTP) se corta a los 1,5 s. Páginas Ogg de
100 ms (`-page_duration 100000`): aun con corte forzado no se pierde nada (medido: 6,1 s de 6 vs 5,0 s
por defecto). Al iniciar se espera a que el puerto esté realmente abierto (`/proc/net/udp`), con los
250 ms como respaldo fuera de Linux. Un descarte durante la espera no libera un puerto dos veces.
También: `follow-file` acumulaba listeners `close` en cada espera (warning `MaxListenersExceeded`).
Tests: 122/122 (nuevos: cierre limpio sin segunda señal, corte tras la espera, carrera descarte/puertos
— falla sin el arreglo, fuga de listeners — falla sin el arreglo).

---

## 2026-09-30

### Estabilidad de llamadas: "deja de escuchar a algunos hasta que actualiza"

**Qué:** auditoría completa de P2P, SFU y reconexión (con subagentes) y corrección de todo lo que podía
dejar a alguien sordo o mudo para otro hasta refrescar, o hacer caer la llamada con datos móviles.
**Por qué (evidencia, no suposición):** logs de 14 días en la Pi: el relay de coturn tenía solo 41 puertos
y se agotó 164 veces ("no available ports") → teléfonos que dependen del TURN no podían conectar con
algunos; y el código tenía carreras reales (abajo).
**Cómo:**
- **Puertos (servidor):** el SFU usa ahora un **WebRtcServer por worker** con puertos FIJOS
  (`40000-40007` en la Pi, 4 workers × 2 IPs) que comparten todos los transportes; antes cada transporte
  abría su propio puerto (≈4 por persona en SFU). El relay WebTransport pasa a `40008` y **coturn a
  `40009-40100` (92 puertos, antes 41)**. El rango propio de los workers (44000-44999) queda solo para
  los PlainTransport de grabación (loopback). Si el WebRtcServer no puede abrir su puerto, reintenta y
  si no, sale para que systemd reinicie (no queda un modo roto).
- **P2P:** negociación con **generación** (`gen`) en offer/answer/candidatos: ya no se aplica una
  respuesta vieja a una conexión nueva ni se pierden candidatos entre reconstrucciones (dejaba la
  conexión trabada). La respuesta a un offer ya superado no se manda. "Renegotiate" se ignora si la
  conexión es recién creada. La recuperación **nunca se rinde** (antes abandonaba tras 40 intentos):
  espera creciente 3→30 s. Una persona que se fue no deja trabajos encolados que creen conexiones
  fantasma. Construir la conexión ya no espera al micrófono (podía tardar 12 s y trabar todo).
- **SFU:** no se consume dos veces el mismo productor (antes cada resync de 15 s podía re-consumir,
  cortar el audio y dejar consumidores huérfanos en el servidor gastando ancho de banda);
  `close-consumer` en el servidor; `connect-transport` idempotente (en enlaces lentos el reintento
  dejaba el transporte inutilizable); silenciar en SFU ya no deshabilita la pista compartida (al pasar a
  P2P y desilenciar se mandaba silencio); un fallo al pasar a SFU fuerza un reingreso en vez de quedar
  sordo.
- **Servidor:** dos personas entrando a la vez a una sala nueva ya no la parten en dos salas;
  una sala no borra a otra más nueva del mismo nombre; sin "fantasmas" si el socket se cae durante el
  ingreso; `p2p-signal` solo entre miembros de la misma sala; la reconexión duplicada (mismo token)
  conserva silencio/cámara/transmisión y registra caster/p2p-off antes del reemplazo (antes hacía
  SFU→P2P→SFU en cada reconexión); silencio/cámara/transmisión solo se anuncian si cambian.
- **Reconexión / datos móviles:** **detección de socket muerto**: al cambiar la red (online,
  `navigator.connection`, volver a la pestaña, o una conexión de medios que falla) se hace ping al
  servidor; si no responde 2 veces (≈16 s) se reconecta ya, en vez de esperar el heartbeat (≈55 s
  sordo). Funciona también en polling. Los reingresos forzados tienen espera creciente (sin bucles).
  Al reconectar se reenvía el estado real (silencio, cámara, transmisión, nombre cambiado). Si el
  primer ingreso falla, se cierra el socket (antes podía entrar en segundo plano como fantasma). Si el
  micrófono se muere en plena llamada (auricular BT, USB) se vuelve a pedir. El watchdog no "repara"
  mientras hay una transición en curso ni con el socket caído. Una tecla también reactiva el audio.
**Verificado** (Edge headless, tonos distintos por persona, RMS medido de cada pista recibida):
P2P 8/8 escenarios (4 entradas simultáneas ×7, entradas/salidas rápidas, cortes de 8 y 40 s, conexión
cerrada a la fuerza, silencio a través de una reconexión, 5 min continuos, cortes intermitentes: malla
completa en ~7 s); SFU 7/7 (6 personas, puertos fijos, P2P↔SFU ×3, consumidores constantes 3 min,
`?p2p=off` con cortes, silencio entre modos, carreras de señalización 20/20 y 30/30, grabación).
Revisión adversarial del diff: sus 3 bugs confirmados corregidos. Tests servidor 118/118.
**Desplegado** (`50d2275`) el 2026-09-30 09:06: `sonicroom` reiniciado y `/etc/turnserver.conf` a
`min-port=40009` (backup `/etc/turnserver.conf.bak-2026-09-30`), coturn reiniciado. En la Pi escuchan
40000-40007 (SFU) y 40008 (WebTransport).

## 2026-09-29 (b)

### Grabación: la descarga en un solo archivo ya no es lenta

**Qué:** el archivo mezclado (`/api/recordings/:id/download`) bajaba lentísimo comparado con el zip de
pistas. **Por qué (medido en el Pi 400 con la grabación real de 13 pistas, 77 min):** la mezcla se
generaba AL VUELO mientras se descargaba, y ffmpeg 5.1 decodifica las 13 pistas y mezcla en UN solo
núcleo → 4,7× tiempo real ≈ 16 min para 77 min (~57 KB/s). El encoder Opus no era el problema (sin él:
5,2×); lo era decodificar + mezclar. El zip solo lee archivos del disco.
**Cómo (`server/src/recording.ts`, `recording-util.ts`, `follow-file.ts`, `index.ts`):**
- **Pre-render al detener:** al parar la grabación se genera el mixdown en segundo plano (`mix.ogg`,
  baja prioridad, tras esperar que las capturas cierren su Ogg). La descarga lo sirve **desde disco**
  (Content-Length y Range, tan rápido como el zip).
- Si se descarga mientras aún se genera, **sigue el archivo mientras crece** (no lanza una segunda
  mezcla que compita).
- **Mezcla en árbol** (4+ pistas): 3 ffmpeg decodifican y pre-mezclan grupos balanceados por tamaño en
  paralelo y uno final suma y codifica (`buildMixPlan`). Salida idéntica. Se usa en el render y al vuelo
  (grabación en curso). Todo con `nice 19` para no afectar las llamadas.
**Medido con el código real en el Pi** (13 pistas × 5 min): antes 7,1×, al vuelo nuevo 10,9×, pre-render
listo en 28 s y luego la descarga es un archivo. Tests: 113/113 (plan, pipeline en árbol, pre-render,
seguimiento del archivo). **Requiere reiniciar `sonicroom`.**
**Verificado de punta a punta en la app real** (5 participantes, Edge headless, grabación por la UI):
durante la grabación el archivo sale válido; al detener, 186 descargas lanzadas entre 0 y 3000 ms dan
todas 200 y byte-idénticas al `mix.ogg` final, sin ninguna mezcla extra; desde disco 168–213 MB/s con
Content-Length/Range (el zip: ~150 MB/s). Cortar una descarga no deja ffmpeg colgados.
**Bug encontrado y arreglado en la verificación:** una descarga en los primeros ~240 ms tras detener
daba HTTP 500 (el archivo aún no existía). Ahora el estado "generando" se crea al detener, el `.part`
vacío se crea antes de lanzar ffmpeg, el seguimiento espera a que aparezca y, si el pre-render falla,
se mezcla al vuelo. Tests: 118/118.
**Ojo (sin cambiar):** una grabación detenida se borra sola a los 15 min (`finishedTtlMs`).

## 2026-09-29

### Android: sin "pitch subido" — la llamada sale por la salida propia del AudioContext

**Qué:** Edu (Android) seguía oyendo agudo con la salvaguarda de "settle". **Causa:** en Android la
mezcla salía por un `<audio>` (para los botones de volumen), y ese camino pasa por el `AudioShifter`
de Chromium (remuestreo variable ±10 %) que se pasa de rosca ante cualquier tirón del render. Se
probó dejar el contexto con sink `none` y **empeoraba** (medido) → descartado. **Cómo (`useMediasoup.ts`,
solo Android con `setSinkId`):** sin elemento; el `AudioContext` se construye con `sinkId:{type:"none"}`
(no abre ninguna salida MEDIA) y, con el micro abierto y estable, `setSinkId("")` crea su salida
real EN ese momento → nace con el uso del modo de llamada (botones OK) y **sin shifter** (sin pitch).
El modo de llamada lo fija solo el primer micro de la llamada (Chromium `has_input_streams`), así
que los cambios de supresión no requieren nada; si el micro MURIÓ antes de re-abrirse, se re-crea
la salida. Si el teléfono no soporta `setSinkId`, vuelve al camino del elemento (rotación + settle).
**Medido** (Edge con UA Android, captura real de la pestaña): 0 cents estable; tras una perturbación
vuelve a 0 al segundo siguiente (el elemento: +342…+3500 c y cortes); nivel −0,01 dB; salida física
nueva creada tras el micro (media-internals); cambios de supresión sin cortes; fallback, escritorio e
iPhone sin cambios. **Falta confirmarlo en el teléfono de Edu** (botones + pitch). Diagnóstico de
teléfonos vuelto a activar (con ritmo del AudioContext) para esa prueba.

## 2026-09-28

### Android: botones de volumen confirmados + salvaguarda del "pitch subido"

**Botones (confirmado en teléfono real).** La re-apertura de la entrada (c) NO servía: Chromium
guarda 5 s la salida física detenida y la reusa para un sink con los mismos parámetros
(`AudioOutputDispatcherImpl`), así que volvía la salida MEDIA. Diagnóstico de campo lo confirmó
(la salida arrancaba antes que el micro). Fix (`9798b01`): rotar el `channelCount` del
MediaStreamAudioDestinationNode (2/4/6/8, clave no usada en 6 s) → salida física nueva creada con
el modo de llamada activo. **Confirmado por el usuario en Android: los botones suben y bajan.**
iPhone ya andaba con la ruta `<audio>` de (c).

**Pitch subido al entrar (Android).** El `<audio>` que reproduce un MediaStream local pasa por el
`AudioShifter` de Chromium (remuestreo variable ±10 %); si se crea durante una perturbación (cambio
a modo llamada, suspend/resume del contexto) se pasa de rosca y todo suena agudo ~15 s (crbug
410721827, misma topología). **Reproducido**: +165 cents (el tope del ±10 %) capturando el audio
real de la pestaña. Fix: rotar solo con el contexto estable ≥1,5 s (tope 6 s) y, 3 s después de
cada rotación y tras cada resume del contexto, re-enganchar el elemento una vez (shifter nuevo con
relojes limpios) reusando la misma salida física (verificado en media-internals → los botones
siguen andando). Medido: con la salvaguarda vuelve a 0 cents en <0,4 s; corte ~120 ms por rotación
o re-enganche.

**Confirmado por Cristian (2026-09-29):** los botones de volumen con supresión activada funcionan
en el Android de Edu y en su iPhone.

**Diagnóstico temporal** (`b312ecb`, `7ec78fc`): estado de audio y stats por participante de los
teléfonos al access log de Caddy. **Quitado** al cerrar el tema (el lector `/tmp/diagread.py` del
Pi sirve si se vuelve a poner: está en el historial de git de esos commits).

## 2026-09-27 (c)

### Botones físicos de volumen que no bajaban nada con la supresión activada (Android + iPhone)

**Qué:** Edu (Chrome Android): con "supresión de ruidos" activada los botones de volumen del
teléfono no bajaban NADA; sin supresión andaban. La entrada (b) lo había atribuido a un "piso" de iOS
sin comprobarlo — **era incorrecto**; esta es la causa real.
**Por qué (código fuente):**
- **Chrome Android** (`media/audio/android/audio_manager_android.cc`, `AudioManagerAndroid.java`):
  abrir el micrófono CON cancelación de eco pone Android en `MODE_IN_COMMUNICATION`, y cada salida de
  audio fija su uso al CREARSE (`VOICE_COMMUNICATION` si ese modo está activo, `MEDIA` si no). El
  `AudioContext` de la app se crea antes del micrófono → sale como `MEDIA`, mientras que en modo llamada
  los botones manejan el volumen de LLAMADA → no tocaban lo que se escucha.
- **iPhone** (WebKit): con cancelación de eco corre la unidad VPIO de Apple; los `<audio>` con
  MediaStream salen por su bus (volumen de llamada) y el `AudioContext` por un RemoteIO aparte que iOS
  atenúa y que no sigue los botones. El workaround que recomienda WebKit es sacar Web Audio por
  `MediaStreamAudioDestinationNode → <audio>` (bugs.webkit.org 218012 #c31, 236219).
**Cómo (`useMediasoup.ts`, solo Android e iOS; escritorio sin cambios):** la mezcla final sale por
`masterVolume → MediaStreamAudioDestinationNode → <audio>` (`callOutEl`). En Android se re-abre ese
elemento ~600 ms después de cada apertura del micrófono (`scheduleReopenCallOutput`), así la salida se
recrea con el uso del modo actual. Red de seguridad: si el elemento no reproduce estando el contexto en
marcha, a los ~6 s vuelve solo a `ctx.destination` (nunca silencio). El altavoz elegido se aplica al
elemento.
**Verificado** (Edge headless con UA de Android y de iPhone, app real): nivel idéntico al de escritorio
(0,00 dB), volumen de llamada 100/50/0 %, mute de altavoces, avisos y jam OK; una re-apertura por cambio
de supresión, sin errores; fallback probado saboteando el elemento (dispara a los 6 s, una vez, audio
correcto después); 79 s de sesión sana sin falsos fallbacks; escritorio igual que antes. **Falta la
prueba con botones físicos en un teléfono real** (no hay emulador acá): la hace Edu.

Solo cliente: `git pull && pnpm --filter client build` en el Pi, sin restart.

## 2026-09-27 (b)

### Mismo volumen con y sin supresión de ruidos + "Volumen de la llamada" (iPhone)

**Qué 1 — el volumen cambiaba con la supresión.** El toggle de supresión encendía también el
**AGC** (`autoGainControl = voiceProcessingEnabled` en `client/src/lib/microphone.ts`), que sube a
quien tiene el micrófono bajo. **Cómo:** `autoGainControl: false` siempre; EC/NS siguen el toggle.
**Medido E2E** (app real, Edge headless con mic falso de voz, P2P y SFU, lo que recibe el otro):
voz baja **+15,9 dB → 0,3 dB** de diferencia on/off; voz normal ~0,2 dB. El residuo es lo que quita
el supresor, no ganancia. Textos de la UI ya no prometen "nivel automático".
**Además:** al cambiar de modo el mic se re-abre y el centrado mono se reseteaba a estéreo → ~1,2 s
solo por la IZQUIERDA (−6 dB para receptor mono). `detectMonoCentering` ahora arranca centrado y pasa
a estéreo apenas R tiene señal (~20-50 ms); con el track muteado no decide. Verificado: 0 bloques
solo-izquierda en todas las transiciones (incluido cambiar el modo con el mic silenciado).
**Límite Safari/iPhone:** WebKit solo soporta `echoCancellation`; con EC usa el VPIO de Apple, cuyo
AGC viene "On by default" (header `AudioUnitProperties.h`) y WebKit no lo apaga → en Safari la
supresión puede seguir cambiando el nivel. No se puede corregir desde la web sin perder el control
de eco.

**Qué 2 — en iPhone el botón físico no baja la llamada a cero.** ⚠️ Diagnóstico INCORRECTO (ver
entrada (c)): se atribuyó a un piso del volumen de llamada de iOS sin comprobarlo; la causa real era la
salida del `AudioContext` fuera del canal de llamada con la supresión activada. **Cómo:** nuevo slider
**"Volumen de la llamada"** en la tarjeta propia (0-100 %, también sin micrófono), persistido en
`jdh-speak:outputVolume`. Nodo `masterVolume` (masterMute → masterVolume → destination) + gemelo
`jamVolume` en modo ensayo; avisos (`setCueOutput` en `sounds.ts`) y metrónomo pasan por él; el
monitor de red en placa dedicada usa `el.volume`. Arranca con el valor guardado (no suena fuerte al
entrar). **Medido:** 100 % = 0 dB, 50 % = −6,02 dB, 0 % = silencio digital; avisos, jam, mute de
altavoces y recarga OK. Los caminos de jam aparcados (WT mesh/monitor, generator) no lo aplican.

Solo cliente: `git pull && pnpm --filter client build` en el Pi, sin restart.

## 2026-09-27

### Grabación: capturas vacías fuera de la mezcla y del zip (`f49e692`)

**Qué:** la descarga mezclada a veces salía de ~1 KB. Se probó a fondo con el ffmpeg del Pi
(5.1.9) y la mezcla (`buildMixArgs`) funciona con audio real en todos los casos: una o
varias pistas, con retardo, leyendo mientras se graba, con cortes de RTP y con una pista vacía
mezclada con una real. El único caso que da ~200 bytes es cuando **todas** las entradas son
capturas vacías. **Cómo:** `captureHasAudio` / `MIN_CAPTURE_BYTES=1024` en `recording-util.ts`;
`mix()` y `getTrackFiles()` lo usan en vez de `fileSize > 0`. **Por qué:** una captura que no
recibió RTP igual es un Ogg válido de ~150-250 bytes (solo cabeceras), y antes se colaba en la
mezcla. Ahora se descarta, y si no queda ninguna los endpoints dan 404 claro en vez de un
archivo de 1 KB. Cristian probó en el Pi (antes de este fix) grabaciones de 2-3 min y andan
las dos descargas; queda por ver si el 1 KB aparece en grabaciones largas (media hora o más).
**Requiere `git pull` + `sudo systemctl restart sonicroom` para llegar al Pi.**

Además, los 3 tests de `recording.test.ts` que "siempre fallaban" eran solo en Windows (rutas con
`/` fijas); ahora usan `path.join`/`path.dirname`. Suite server: 98/98.

### Configuración del Pi versionada en `deploy/pi/` (para rollback)

**Qué:** copia de lo que vive fuera del repo en el Pi: unidades systemd (`sonicroom`, watchdog
`sonicroom-healthcheck`, `sonicroom-announce-ip`), sus scripts de `/usr/local/bin`, el
`Caddyfile`, `turnserver.conf` y la página de mantenimiento, con un README de dónde va cada cosa
y cómo restaurar. **Por qué:** poder hacer rollback también de la config, no solo del código.
Email ACME, IP pública y credenciales del TURN van **censurados**. `.env`, `tv/db.json` y
`sounds/` siguen fuera de git (secretos o contenido del operador).

## 2026-09-18

### Robustez máxima de la malla P2P tras reconexión rápida (los demás dejaban de escuchar a uno)

Cuando un peer se desconectaba y reconectaba MUY rápido, los demás dejaban de escucharlo (a lo
sumo uno lo escuchaba). Con 2 agentes + una **simulación determinista** encontramos DOS causas
raíz combinadas:

1. **GLARE por convención inconsistente de quién ofrece.** El que entraba ofrecía a TODOS, pero
   `switch-to-p2p`/recuperación/watchdog usaban "el id menor ofrece". En los pares donde el que
   entra tiene id mayor, AMBOS ofrecían la misma pata → las credenciales ICE no matcheaban → la
   pata quedaba cross-wired y muda. Los únicos que lo escuchaban eran los de id mayor → "a lo
   sumo uno". `createP2pConnection` no manejaba glare (cerraba a ciegas el PC bueno).
2. **Las patas ATASCADAS no se recuperaban.** La recuperación solo curaba patas "failed" o
   AUSENTES. Una pata a medio negociar ("connecting"/"new" para siempre — oferta/answer o un
   candidato ICE perdido en el enlace flojo del celular, o el cross-wire del glare) quedaba
   PRESENTE y NO "failed" → nadie la tocaba → mudez permanente hasta refrescar.

Fixes (todo cliente, sin restart):
- **Una sola regla en TODOS los caminos: el id menor ofrece** (join, peer-joined, switch,
  recuperación). El que entra ofrece solo a los de id mayor; los de id menor le ofrecen a él
  (peer-joined ahora arma la pata bidireccional). Un solo ofertante por pata → **glare imposible**.
- **Recuperación de patas atascadas por timeout** (`P2P_STUCK_MS`=8s): una pata presente que no
  llega a "connected" se reconstruye. Es el backstop universal: sana cualquier pata rota
  (oferta perdida, glare, candidato perdido) sin importar la causa.
- **Guard "impolite"** (perfect-negotiation): el ofertante designado ignora una oferta entrante
  del lado que no corresponde en vez de romper la suya.
- **ontrack destruye el pipeline previo** (antes lo pisaba → "conectado pero mudo" o doblado + fuga).
- **Limpieza de timers/contadores de recuperación** en peer-left y al reconstruir; tope de
  reintentos subido (reintenta ~minutos, no se rinde a los 80s); re-aplica la ganancia en
  peer-joined (evita "conectado en volumen 0"); peer-joined no pisa el volumen elegido.

**Verificado con simulación** (300-400 semillas por config; pérdida 0-50%, reordenamiento, 1-3
reconexiones rápidas seguidas): la lógica VIEJA rompe la malla en la gran mayoría (incluso SIN
pérdida, por el glare); la NUEVA converge SIEMPRE a malla completa. **Verificado en la app real**:
malla de 3 completa, y tras una reconexión rápida se rearma en ambos sentidos sin fantasmas ni
errores de negociación. typecheck+lint+build OK. **Cliente = build, sin restart** (aplica al
recargar cada uno).


### "Edu no escucha a Franco": el flapping P2P↔SFU en el borde 5↔6 (causa raíz)

Diagnosticado EN VIVO desde los logs (Edu quedó conectado sin recargar). La sala "jdh" era de
5, pero Edu (celular, red inestable) **reconectaba con un socket nuevo mientras el viejo seguía
vivo** (el ping timeout tarda ahora 30 s — que además había alargado yo al aflojar el
heartbeat). Ese Edu **duplicado** hacía 6 peers → la sala **flapeaba P2P↔SFU** en cada
reconexión, y cada switch reconstruye TODOS los transportes; en una de esas transiciones la pata
hacia Franco (el de peor red) quedaba muerta/sin crear y no se rearmaba → Edu no lo escuchaba.
Recargar a Edu lo arreglaba porque reconstruía todo su stack.

Tres fixes de raíz:
- **Deduplicación de sesión** (`signaling.ts`): al reconectar, el cliente reenvía su token de
  membresía; si ya hay un peer con ESE token en la sala (el socket viejo aún sin timeout), se lo
  tira al toque y se le cierra el socket — en vez de esperar 30 s. Un segundo DISPOSITIVO carga
  fresco y tiene otro token, así que nunca se lo dedupea por error. (`Peer.token` nuevo.)
- **Histéresis en `decideMode`** (`recording-util.ts`): se entra al SFU a los 6, pero una vez en
  SFU se queda hasta caer a 4 o menos. Entre 5 y 6 el modo es "pegajoso" → un peer que flapea en
  el borde ya no thrashea la sala entera. Test unitario nuevo.
- **Malla P2P completa** (watchdog, `useMediasoup.ts`): la recuperación previa arreglaba patas
  MUERTAS ("failed"), no patas FALTANTES. Ahora, cada ~9 s en P2P, si falta una conexión hacia un
  peer que la sala dice presente, se la (re)establece (id menor ofrece, id mayor manda nudge) —
  cierra exactamente el caso "no tengo pata hacia Franco".

**Verificado:** dedup con test de integración (socket viejo tirado, queda un solo Edu, aviso
peer-left); histéresis 6/6 unit; suite del server sin regresiones nuevas; typecheck+lint+build
OK. **Requiere restart del server** (cambió signaling/room-manager/recording-util) — reconecta a
todos brevemente, lo que además rearma el stack de Edu y le devuelve a Franco.


### Botón "Girar cám." — cambiar entre cámara frontal y trasera (celulares)

En el teléfono, un botón para alternar la cámara frontal ↔ trasera durante la videollamada.

- Antes la cámara estaba fija a la frontal (`facingMode: "user"` hardcodeado). Ahora la
  elección vive en el store (`cameraFacing`, persistida) y `flipCamera` la alterna: re-adquiere
  con el otro `facingMode` y hace `replaceTrack` en el producer de video **sin renegociar** (el
  video ya va por SFU) — cambio en caliente, sin cortar la llamada. Si el flip falla (un solo
  lente, o cámara ocupada) se queda con la actual y avisa.
- El botón se muestra **solo en dispositivos táctiles** (celu/tablet) y solo con la cámara
  encendida — en una laptop con una sola webcam no tiene sentido, así que se oculta.
- El self-view se **espeja solo con la cámara frontal**; la trasera muestra la escena real sin
  espejar. Anuncio a lector de pantalla ("Cámara frontal/trasera").
- **Verificado en el componente real** (viewport móvil + cámara falsa por el store): el botón
  aparece en móvil y se oculta en desktop, y el espejo se activa/desactiva según frontal/trasera.
  El switch real de lente (getUserMedia por facingMode) no se puede probar sin cámara en el
  entorno, pero es el patrón estándar. **Cliente = build, sin restart.**

### Galería de video de verdad (cámaras grandes, no "hileras" apretadas)

Kati: con las cámaras encendidas, la gente se veía como una hilera de miniaturas apretadas,
difícil de ver a cada uno. **Causa:** el video era una franja de 128px DENTRO de cada card de
participante, en una grilla de 2/3/4 columnas pensada para audio → con cámaras quedaban tiles
minúsculos y chatos.

- **Nuevo `VideoGallery`** (`client/src/components/VideoGallery.tsx`): cuando hay ≥1 cámara
  encendida, se muestra una galería aparte con tiles **16:9 grandes** cuya cantidad de columnas
  se adapta a cuántas cámaras hay Y al ancho de pantalla (`galleryColumns`): 1 cámara = un tile
  grande centrado; 2 = lado a lado; 3 = fila de 3; 4 = 2×2; 6 = 3×2; 9 = 3×3; con tope de
  columnas por viewport (móvil 2, tablet 3, desktop 4) que se reajusta al rotar/redimensionar.
  Nombre + estado de mic sobre cada tile, ring verde + "Hablando ahora" para quien habla,
  self-view espejado. Es puramente visual (`aria-hidden`) — el roster accesible de abajo sigue
  siendo la fuente de verdad para lectores de pantalla, así que no se pierde accesibilidad.
- El **video se sacó de las cards** (`ParticipantCard`): el roster vuelve a mostrar el avatar +
  nombre + estado + controles (compacto, para identificar y controlar), y la galería es donde se
  VE a la gente en grande — el patrón de toda videollamada (galería + lista de participantes).
- **Verificado VISUALMENTE con capturas en el componente real** (inyectando video falso por el
  store): 1, 4 y 6 cámaras en desktop, tema oscuro y claro, self espejado, ring de "hablando",
  punto de mic mute, y el caso SIN cámaras (galería oculta, roster normal); + el layout móvil
  (2 columnas) en un harness con el mismo CSS. **Cliente = build, sin restart.**

### El micrófono guardado se restaura de verdad (aunque el navegador le rote el id) + a11y de los selectores

Pablo: elegía un micro, salía y volvía, y le ponía el Quadcast. **Causa raíz:** el micro se
adquiría con el `deviceId` guardado **crudo** y constraint `ideal`; si ese id **rotó** entre
sesiones (Firefox lo regenera siempre; Chrome a veces), `ideal` cae **silenciosamente al
dispositivo por defecto del SO** (el Quadcast). La etiqueta que guardábamos NO se usaba al
capturar — solo el panel la usaba para el display, y solo si se abría. El fix anterior (match
por etiqueta) arreglaba el desplegable, no la captura.

- **Fix de raíz** (`getSelectedMicStream` en `useMediasoup.ts`, usado en el join y en cada
  re-adquisición): (1) resuelve el device guardado a un id PRESENTE por etiqueta antes de
  capturar; (2) captura con `ideal` (nunca cuelga si el device no está); (3) ya con permiso
  (etiquetas disponibles), si cayó en el device equivocado, **re-adquiere el correcto por id
  exacto** (salvo iOS, que expone un solo input); (4) recuerda el id+etiqueta reales del track
  — pero SOLO si es el device intencionado, así un fallback al default **nunca** pisa la
  elección guardada (si el device está ausente, se recuerda para cuando se reconecte). El
  cambio manual de micro también graba la etiqueta real del track.
- **Verificado:** 6 escenarios simulados con el `resolveSavedDevice` real (id estable, id
  rotado en Chrome, Firefox sin etiquetas pre-permiso, device ausente que NO sobrescribe,
  Predeterminado, iOS) — todos pasan; incluye el caso exacto de Pablo.

**Accesibilidad de los combos de dispositivos (auditoría WCAG 2.2 AA + outcomes de WCAG 3.0,
2 agentes):**
- **Foco visible (SC 2.4.11):** los `<select>` tenían `focus:outline-none`, que anulaba el
  outline global de 2px y dejaba solo un cambio de borde de 1px (~3.3:1). Quitado → vuelve el
  outline de 2px en foco de teclado. Verificado en vivo (outline 2px, antes ninguno).
- **Contraste (SC 1.4.3):** el token oscuro `--color-sonic-400` (#6b5fa0) daba ~3.0–3.3:1 en
  los textos de ayuda de 12px sobre las superficies oscuras. Subido a **#8b7fc0** (4.73–5.18:1,
  verificado en vivo), sin tocar el tema claro (que ya cumplía).
- **Diálogo de Ajustes:** al abrir, el foco va al CONTENEDOR del diálogo (no al primer select),
  con `aria-labelledby` al título → un lector anuncia "Ajustes de audio, diálogo". El engranaje
  ganó `aria-haspopup="dialog"`. La pista de "los nombres aparecen al dar permiso" ahora se
  asocia también al select de altavoces. (Se mantuvo NO-modal a propósito: sin trampa de foco,
  para no romper "seguir operando la app" ni los atajos globales.)
- Verificado en el DOM en vivo (diálogo enfocado + labelledby, engranaje haspopup, outline 2px,
  contraste 4.73–5.18:1). **Cambio de cliente = build, sin restart.**

### Robustez de conexión: recuperar cortes de media sin refrescar (P2P + SFU)

Franco (y a veces Edu) se caían seguido y a veces alguien quedaba mudo para otro (Edu oía a
todos menos a Franco) hasta refrescar. Cristian/Pablo casi no. En otras apps no les pasa.
**Causa raíz:** la app solo se recuperaba cuando se caía el WEBSOCKET de señalización. Pero
el media WebRTC (UDP, a veces por TURN) puede morir solo —NAT rebinding, cambio de ruta,
ráfaga de pérdida— con el websocket vivo. Ahí no había NI detección NI reconstrucción: la
pata quedaba muerta en silencio hasta un refresh. Le pega a quien tiene peor red.

Cuatro frentes, todos de raíz:

- **P2P — recuperación de ICE (el bug principal).** El `RTCPeerConnection` solo escuchaba
  `connectionstatechange` para reaplicar bitrate en "connected"; nunca actuaba ante
  "failed"/"disconnected". Ahora, ante fallo, la pata se reconstruye sola: el peer de id MENOR
  re-ofrece (convención anti-glare); el de id mayor manda un nudge `renegotiate` para que el
  menor re-ofrezca. "disconnected" espera una gracia (4s, suele auto-sanar); "failed"
  reconstruye ya. Reintentos acotados (máx 10) para no tormentear. Esto arregla "Edu oía a
  todos menos a Franco".
- **SFU — recuperación de transports.** Los transports mediasoup no observaban
  `connectionstatechange`. Ahora, ante fallo: ICE restart pidiendo nuevos `iceParameters` al
  server (nuevo handler `restart-ice`); si no engancha en 2 intentos, escala a reconexión
  completa (rebuild de todo el stack).
- **Resync de oyente.** Nuevo handler `get-producers`: tras reconectar / recuperar ICE (y cada
  ~15s por el watchdog), el cliente pide los producers actuales y consume el que le falte —
  cierra la carrera del `new-producer` perdido (lado oyente de "queda mudo alguien").
- **Menos caídas falsas en redes flojas.** El server aceptaba SOLO websocket → el fallback a
  polling del cliente no tenía a quién hablarle (se caía en redes que bloquean/degradan el
  WS). Ahora acepta **websocket + polling**. Heartbeat aflojado de 5s/10s (más estricto que el
  default) a **25s/30s** para aguantar un bache sin echar al usuario. `iceConsentTimeout` de
  mediasoup 20→30. Log server-side cuando un transport muere (antes era invisible).
- **Watchdog + limpieza.** Un intervalo (3s, solo en llamada) es red de seguridad sobre los
  eventos por si el navegador se pierde una transición. Todos los timers/estados de
  recuperación se limpian en teardown y al desmontar (sin leaks).

**Verificado antes de dar por cerrado:** simulación de TODOS los escenarios de corte (11 grupos:
P2P failed/disconnected/transitorio/sostenido/flapping/reset, oferta-vs-nudge por id, SFU
2×restart→reconexión, resync con/sin faltantes, clasificación de estados) — todo pasa; tests
del server sin regresiones (3 fallas de recording preexistentes); typecheck + lint + build OK;
prueba en vivo de 2 peers (conectan, P2P establecido RTT 1ms, sin errores de consola); e
integración real de los endpoints nuevos (polling aceptado, `get-producers`/`restart-ice`
cableados, `renegotiate` se relaya). **Requiere restart del server** (cambió `signaling.ts`).

### La placa primaria de reproducción ahora SÍ se guarda (match por etiqueta, no solo por id)

Edu: si elegía una de sus placas como salida primaria (Altavoz), al cerrar y volver a abrir le
quedaba la predeterminada; la secundaria sí se guardaba. **Causa raíz:** guardábamos solo el
`deviceId`, y el navegador puede darle al MISMO dispositivo físico un `deviceId` distinto entre
cierres/aperturas — pasa sobre todo con las salidas (`audiooutput`), no tanto con las entradas
(`audioinput`). Por eso la secundaria (una entrada) coincidía por id y persistía, y el altavoz
(salida) no coincidía → el selector caía a "Predeterminado". No era la persistencia en sí.

- **Fix de raíz:** ahora guardamos también la **etiqueta** (nombre) del dispositivo elegido, en
  `micDeviceLabel`/`speakerDeviceLabel`/`secondaryDeviceLabel`/`netMonitorDeviceLabel`.
  `resolveSavedDevice` (`lib/audio-devices.ts`) resuelve la selección: por id si sigue presente,
  si no **por etiqueta** (re-encuentra el dispositivo aunque su id haya rotado) y **sana** el id
  guardado con el nuevo; si de verdad no está, cae a Predeterminado (se sigue recordando por si
  se reconecta). Aplica a las 4 listas (mic, altavoz, secundaria, monitor de red). Al abrir
  Ajustes se sana y hace backfill de la etiqueta (una vez, idempotente, no cicla).
- **Nota:** una selección guardada ANTES de esta versión no tiene etiqueta todavía, así que Edu
  debe elegir su placa **una vez** después de actualizar; de ahí en más queda fija aunque el id
  rote.
- **Verificado:** resolver 7/7 y el sanado 6/6 en Node (convergente + idempotente); typecheck +
  lint + build OK; la página carga sin loop de render. **Cliente = build, sin restart.**

## 2026-09-13

### Botón "Silenciar altavoces" (mute de salida local, anti-acople)

Nuevo control en la barra, al lado de silenciar micrófono. Silencia **todo lo que sale
por tus altavoces** —los demás participantes, la cola de reverb, una pestaña compartida, un
archivo/URL/TV reproducido y los monitores de mic/segunda placa— **sin cortar lo que
transmitís**. Para quien transmite un evento con la reducción de ruido apagada: con los
altavoces en silencio, el audio del resto de la llamada no se le filtra al micrófono abierto
(no hay acople) y su propia fuente no se duplica por los altavoces → el audio sale limpio.

- **Cómo:** un único nodo `masterMute` (ganancia) entre TODO el audio local y el dispositivo
  de salida. Antes cada camino iba directo a `AudioContext.destination`; ahora `masterBus`
  (peers + monitor de red), `reverbWet`, `fileVolumeGain` (archivo/URL/TV), el monitor de la
  placa secundaria y el monitor del propio mic pasan por `masterMute` → `destination`.
  "Silenciar altavoces" pone su ganancia en 0 (con rampa, sin clic). En modo ensayo (jam) el
  mix de peers sale por su propio `<audio>` de baja latencia, así que además se silencia ese
  elemento. El metrónomo del jam queda fuera a propósito (ruta de latencia). El micrófono y
  todo lo que se envía a la sala **no** se tocan.
- **Estado:** local y por sesión (no se persiste, para no dejar a nadie sin oír tras recargar
  sin darse cuenta). Se anuncia al lector de pantalla ("Altavoces silenciados/activados"),
  transitorio (no va al chat, porque es local). Botón rojo + ícono de altavoz tachado cuando
  está silenciado, misma convención que el mute de micrófono.
- **Verificado:** typecheck + lint + build OK; la página carga sin errores del grafo de audio.
  La confirmación acústica final (que no haya acople al transmitir) es prueba de oído en la
  llamada real. **Cambio de cliente = build, sin restart.**

### Dispositivos/volúmenes persistentes + lista que no se traba en "Predeterminado"

Objetivo: que la elección de micrófono, altavoz, volúmenes y supresión se guarde por
navegador y vuelva al reconectar; y que si el dispositivo guardado ya no está, el sistema
detecte los disponibles sin quedar trabado en fantasmas ni bloqueado en "Predeterminado".

- **Ya estaba resuelto (verificado en el código):** todo se persiste en `localStorage` y se
  restaura al iniciar — micrófono (`micDeviceId`), altavoz (`speakerDeviceId`), monitor de red
  y dispositivo secundario, ganancia de mic (`micGain`), volumen de archivo (`fileVolume`) y la
  supresión (`voiceProcessingEnabled`). Ante un dispositivo fantasma: la captura cae al default
  (`getMicrophoneStream` pide `ideal` en el join y reintenta el default si un `exact` falla), la
  salida cae a `""` (`applySpeakerToContext`), y los selects muestran "Predeterminado" pero
  **conservan** el id guardado, así que **se vuelven a seleccionar solos** cuando el dispositivo
  se reconecta.
- **El hueco que faltaba (arreglado):** "que solo aparezca Predeterminado y no deje elegir
  ninguno". Pasa porque el navegador entrega la lista de `enumerateDevices()` **sin etiquetas**
  hasta que algún `getUserMedia` desbloquea el permiso en esa carga de página → la lista queda
  vacía y solo se ve "Predeterminado". Ahora `DeviceSettings` detecta la lista vacía/sin
  etiquetas y, **solo si el permiso ya está `granted`** (consultado con `navigator.permissions`,
  así nunca hay prompt sorpresa), hace un `getUserMedia` de un toque, lo cierra y re-enumera →
  la lista se puebla y se puede elegir un dispositivo específico. En Safari/iOS `permissions`
  no soporta micrófono → no dispara nada y sigue el gate por gesto de siempre (el gate de iOS
  queda intacto). En llamada el mic ya está vivo → la lista ya tiene etiquetas → no dispara.
- Verificado: typecheck + build del cliente OK; el desbloqueo no corre sin permiso (probado en
  el navegador con el micro bloqueado: no dispara, no hay loop). **Cambio de cliente = build,
  sin restart** (no corta llamadas activas).

## 2026-09-12

### Entrada: un consumo fallido ya no aborta el join ("Cannot consume")

Edu vio "Cannot consume" al entrar justo cuando su ingreso llevó la sala de P2P (5) a SFU
(6). El bucle que consume los producers existentes al entrar hacía `await
consumeProducer(...)` **sin try/catch**, así que un producer que se cerró o corrió la
transición P2P→SFU tumbaba **toda la entrada** y le mostraba el error. Ahora cada consumo se
protege por separado (como ya hacía el handler de `new-producer`): se saltea y sigue; si el
producer es real, re-llega por `new-producer`, así que ese peer no queda mudo. **Verificado**
end-to-end (dos pestañas: una produce, otra entra y consume en SFU — entra sin error).
Cliente = build, sin restart. El servidor además loguea el `canConsume` fallido como carrera
benigna (para visibilidad); se activa en el próximo restart, no se reinició ahora.

### iPhone built-in: mono CENTRADO (no "solo izquierda") + gate que se auto-recupera (no más limbo)

Seguimiento del de abajo. Dato real: los micrófonos INTEGRADOS del iPhone seguían saliendo
**solo por la izquierda** aun con `ideal:2` (el Maono externo sí anda estéreo).

- **Investigado con doc: el estéreo del mic INTEGRADO del iPhone NO es posible desde web.**
  Límite documentado de WebKit (bug #210231, abierto desde 2020: getUserMedia no soporta
  `channelCount` en Safari y las fuentes caen a un canal). El estéreo built-in solo existe en
  la API nativa AVFAudio, inalcanzable desde Safari. Estéreo real del iPhone = solo mic
  externo estéreo (Maono) o app nativa. No se puede prometer built-in estéreo en web.
- **Fix del "solo izquierda":** un "stereoizer" (GainNode 2ch explícito, up-mix "speakers")
  entre el limitador y `outDest` duplica el mono a **dual-mono (L=R, centrado)** y deja pasar
  el estéreo real intacto (Maono, música compartida). Sin renegociar Opus. Verificado el
  nodo en Chromium (mono→L=R iguales; estéreo→L/R distintos). Falta confirmar por oído en
  iPhone real que ahora suene centrado.
- **Fix del limbo:** tras una recarga con el micro ocupado, el auto-detect de Apple mostraba
  el gate "Entrar" sin reintentar → quien no podía tocar el teléfono quedaba afuera (le pasó
  a Franco en un corte). Ahora el gate se **auto-recupera**: reintenta getUserMedia en
  segundo plano (cada 4s, ~2 min) y entra solo cuando el micro se libera. El botón sigue para
  entrada manual. (Nota operativa: un cliente ya desconectado NO se recupera con un restart
  del server — solo recargando/tocando el teléfono; un restart corto tampoco fuerza recarga.)

### iPhone: audio en estéreo cuando el mic tiene varias cápsulas (se oía "solo a la izquierda")

**Síntoma:** el audio transmitido desde un iPhone se oía por un solo micrófono, a la
izquierda, no en estéreo — incluso con la supresión de ruido desactivada, y aunque un mic
estéreo externo (Maono Wave T5) SÍ sonaba en estéreo en otras apps. No era límite de Safari.

**Causa (investigada con agentes + documentación — Apple forum, addpipe, RFC 7587, MDN):**
`client/src/lib/microphone.ts` FORZABA `channelCount: 1` en iOS. Al pedir 1 canal a un
device de varias cápsulas (los micros del iPhone, o un Maono), Safari devuelve solo la
cápsula IZQUIERDA y descarta la derecha → mono/izquierda. El resto del pipeline (grafo Web
Audio + Opus) ya iba estéreo; el único cuello era la captura.

**Fix (solo cliente):** `channelCount: { ideal: 2 }` en todas las plataformas (nunca
`exact` — Safari puede tirar OverconstrainedError). El device entrega sus canales REALES:
estéreo si tiene varias cápsulas, mono si tiene una. El estéreo real necesita la supresión
de ruido OFF (echoCancellation colapsa a mono en WebKit), que ya es el default = la ruta de
alta calidad. NO se tocó el Opus (sigue estéreo end-to-end), así que no se rompe el estéreo
de la música compartida ni el caso mono actual.

**Verificado end-to-end** con un mic sintético estéreo (300 Hz en L, 900 Hz en R): la pista
producida Y la recibida por otro peer tienen 2 canales distintos (L≈300/R≈900, mismo nivel),
tanto en P2P como en SFU. Queda pendiente confirmar en el iPhone real si el mic INTEGRADO
entrega 2 canales por getUserMedia (el externo Maono seguro que sí); el diagnóstico `micCh`
loguea el conteo real de canales al server cuando alguien entra.

## 2026-09-11

### Ronda de UI + accesibilidad (auditoría con 4 agentes)

Auditoría visual y de accesibilidad (2 agentes en paralelo), arreglos (1 agente) y
verificación (1 agente), para incluir mejor a usuarios videntes sin romper nada de lo que
ya funciona para los ciegos con NVDA. Todo cliente. Regla: la accesibilidad manda sobre lo
visual, y el modo oscuro quedó idéntico.

- **Diálogos nativos centrados**: `dialog { margin: auto }` (Tailwind Preflight los pegaba
  arriba-izquierda). URL/TV/Serieteca/Ambience/Spatial.
- **Atajos de teclado**: el guard ahora excluye `<select>`/contenteditable, así teclear
  en un select (m/a/f/Ctrl+End) no dispara la acción global.
- **Prompt "Cambiar nombre"**: `aria-modal`, Escape + botón Cancelar al reabrirlo en sala,
  y el foco vuelve al disparador. Primera visita sin Cancelar (deben poner nombre).
- **Contraste en tema claro**: badges de estado (P2P/SFU/REC, "Hablando ahora") pasan a
  colores theme-aware (variables `--status-ok/-info/-danger`; verde-800 en claro para
  WCAG-AA estricto). El dark usa los mismos tonos de antes (idéntico).
- **Tarjeta de participante**: nombre y estado del micro en dos líneas visibles (un nombre
  largo ya no oculta el estado) + una frase combinada `sr-only` para el lector (lee una
  sola vez, con el estado incluido).
- **Foco y móvil**: cerrar el chat devuelve el foco al botón; el chat es pantalla completa
  en móvil (antes quedaba una franja muerta); botones "idle" con borde (visibles en claro).
- **Sliders de volumen**: `step` 0.05 + `aria-valuetext` en % (usables con lector en móvil).
- **Etiquetas**: el select de avisos del chat muestra "Avisos" (campana) visible; el conteo
  de participantes expone "N participantes".
- **Pendiente (a propósito, sin tocar)**: validar la fiabilidad de la live-region en
  VoiceOver iOS en un dispositivo real.

### Video (videollamada opt-in): botón "Cámara" por usuario, por defecto apagado

Nueva función: quien quiera puede encender su cámara y hacer videollamada; quien no la
pulse sigue en solo audio. La cámara arranca SIEMPRE apagada (no se persiste) y solo se
enciende con el botón, deliberadamente.

**Decisión de arquitectura:** el video va SIEMPRE por el SFU. Encender una cámara **fuerza
la sala al SFU** (como ya hacen grabación/caster/`?p2p=off`/Ctrl+Alt+S), así se reusa el
camino probado de producir/consumir del servidor y se evita reconstruir la renegociación
P2P en caliente (que no existe en este código y sería frágil). La pista de video es
SEPARADA de la de audio (nunca se mezcla en `outDest`), así mutear el micro no toca el
video y viceversa.

- **Servidor:** codecs de video en el router (VP8 + H264 constrained-baseline, para cubrir
  Chrome/Firefox/Android y Safari/iOS) — `mediasoup-config.ts`. Nuevo `set-camera {on}` que
  marca `peer.camera`, fuerza/relaja el SFU (`shouldForceSfu`), avisa a la sala
  (`peer-camera`) y, al apagar, cierra el producer de video del peer. `produce` acepta
  `source:"camera"`. `signaling.ts` + `room-manager.ts`.
- **Cliente:** `toggleCamera` (adquiere la cámara dentro del click — Safari/iOS necesita el
  gesto —, emite `set-camera`, produce el video en el SFU vía `ensureVideoProducer`, que se
  reejecuta en cada (re)armado de SFU para sobrevivir reconexión/cambio de modo).
  `consumeProducer` ramifica por `kind`: el video se envuelve en un `MediaStream` por peer y
  va al store, no al grafo de audio. Self-view local + `<video>` por peer en
  `ParticipantCard` (self espejado). Botón "Cámara" con `aria-pressed` en `AudioControls`.
- **Accesibilidad:** el `<video>` es `aria-hidden` (visual); el estado se transmite por
  texto (", cámara encendida" junto al nombre) y por anuncios al lector de pantalla
  ("X encendió/apagó su cámara", "Encendiste tu cámara") vía `announceEvent`. Claves i18n
  `controls_camera*`, `event_camera_*`, `card_camera_on`, `camera_error`.

## 2026-09-09

### ✅ RESUELTO y CONFIRMADO — iPhone: el problema era el bundle viejo cacheado

Confirmado con datos del propio iPhone de Cristian (iOS 18.7 / Safari 26.6, capturado por
un diagnóstico temporal ya retirado): con el código nuevo el `probe` da `probe-ok`, permiso
`granted`, detecta los dos micros (EarPods + iPhone) y entra **con micro y sin botón**.

**El bloqueante real era la caché** (ver la entrada del `Cache-Control` más abajo): Safari
servía un `index.html` viejo que apuntaba al bundle anterior (botón incondicional + `exact`
del micro), así que **ninguno de los fixes llegaba** ("me sigue todo exactamente igual").
Al cargar el bundle nuevo (pestaña privada / tras el header `no-cache`), los dos arreglos
de abajo (`ideal` para el micro + auto-detección sin botón) funcionan. Quedó andando.

Se retiró el diagnóstico temporal (`POST /api/client-diag` + el reporte del cliente) una vez
leído el dato real.

### iPhone: no fijar (`exact`) el micro guardado en el join — usar `ideal` (la causa real del botón)

El intento anterior no alcanzó. Causa real (dicha por Cristian, no supuesta): su
`micDeviceId` guardado apunta al **último micro que usó y que ahora NO está conectado**.
La captura inicial pedía ese id con `deviceId: { exact }`, que sobre un dispositivo
desconectado **falla o se cuelga** en iOS — el probe se agotaba (6s) y por eso SIEMPRE
aparecía el botón "Entrar", y como nunca se capturaba nada, iOS tampoco poblaba la lista
de micrófonos (solo "por defecto").

Fix (solo cliente): la captura **inicial** (join + probe de Apple) ahora pide el micro
guardado como **preferencia** (`deviceId: { ideal }`), no fijado (`exact`). Un micro
guardado que no está conectado ya no falla: el navegador cae al micrófono por defecto.
Con el permiso en "Permitir", esa captura limpia funciona sin gesto → entra con micro y
**sin botón** (igual que le pasó a la amiga con iOS). El `exact` se mantiene SOLO para
cuando se elige un micro a propósito en Ajustes (ahí sí debe forzar el cambio).
`microphoneConstraints`/`getMicrophoneStream` reciben `pinDevice` (default true; el join
lo pasa false). Al capturarse el default, la lista de micrófonos en Ajustes se puebla.



Seguimiento del gate de abajo. En iPhone con el permiso de micrófono en "Permitir" no se
detectaba **ningún** micrófono y, además, no se quería tener que pulsar "Entrar".

Dos causas y dos arreglos (solo cliente, sin restart):
1. **`micDeviceId` guardado obsoleto** (`client/src/lib/microphone.ts`): iOS rota los ids de
   dispositivo entre sesiones, así que un micro elegido antes deja de existir; con
   `deviceId:{exact}` eso fallaba. El reintento al micro por defecto solo cubría
   `OverconstrainedError`; Safari a veces devuelve `NotFoundError` → te quedabas SIN micro
   pese a haber uno por defecto. Ahora reintenta el default ante cualquier error de
   selección de dispositivo (Overconstrained/NotFound/NotReadable); se re-lanzan los de
   permiso (NotAllowed/Security).
2. **El botón era incondicional en Apple** (`client/src/components/Room.tsx`): ahora, en
   Apple, primero se **auto-detecta el micro sin tap** (`tryAppleAutoJoin`, con timeout de
   6s). En iOS/macOS moderno, con permiso "Allow", `getUserMedia` funciona sin gesto → se
   entra directo **con micro y sin botón**. Solo si eso falla (iOS que aún exige gesto, o
   permiso no concedido) se cae al gate "Entrar" como respaldo. `join` acepta un
   `preStream` para reutilizar el micro del probe y no pedirlo dos veces. `?mic=off` y los
   navegadores no-Apple quedan igual que antes.

**Verificado** por un agente (constraints probe↔join idénticas, sin doble getUserMedia, sin
loop de efecto, sin fuga de micro tras cerrar el caso late-resolve, cero regresión no-Apple,
typecheck limpio, servidor intacto). **Pendiente de confirmar en un iPhone real** que ya
toma el micro sin botón — no hay Safari en la máquina de desarrollo.

### Safari/Apple: el micrófono ya no cae en "solo texto" (faltaba el gesto de usuario)

**Síntoma:** en Safari (iPhone iOS y macOS) se entraba y NO aparecía el prompt de
micrófono (aún con Safari en "preguntar"), cayendo a modo "solo texto/chat".

**Causa (confirmada con agentes, sin especular):** WebKit solo muestra el prompt de
`getUserMedia()` si la llamada ocurre **dentro de una activación de usuario** (un tap/
click real); fuera de un gesto lo deniega en silencio. Cuando ya había nombre guardado
(`?displayName=` o localStorage), la sala se **auto-unía en un `useEffect` de montaje**,
o sea sin ningún tap → Safari denegaba el micro sin prompt → modo sin-micro. Chrome/
Firefox son permisivos y por eso ahí nunca se notó.

**Fix (solo cliente, sin reiniciar el servicio):**
- Nuevo `isAppleWebKit` (`client/src/lib/microphone.ts`): `isIOS` (Safari + Chrome/
  Firefox de iOS, todos WebKit) más Safari de macOS (`navigator.vendor` de Apple, no
  Chromium/Firefox). No se tocaron `isIOS` ni los constraints (la captura mono de iOS
  queda igual).
- Nuevo estado de join `"gate"` (`client/src/components/Room.tsx`): en Apple WebKit, en
  vez de auto-unir, se muestra una pantalla con un botón **"Entrar"**; el join — y por
  ende `getUserMedia` — corre **dentro del `onClick`**, síncrono (sin `await` antes que
  rompa la activación), así que Safari muestra el prompt. Chrome/Firefox/Android siguen
  con el auto-join instantáneo de siempre. `?mic=off` salta el gate.
- Botón con `autoFocus`, encabezado y descripción claros (doble accesibilidad: sirve
  igual a lector de pantalla y a vidente). Claves i18n `room_enter_*` en `es.json`.

**Verificado:** dos agentes (uno resuelve, otro comprueba) confirmaron la causa con
evidencia, que la cadena de activación no se rompe, que la detección Apple no clasifica
mal a Chrome/Firefox de Mac, cero regresiones (modo sin-micro legítimo, jam, reconexión,
robustez previa), typecheck limpio y servidor intacto. **Pendiente de confirmar en un
Safari real** (iPhone/Mac) que el prompt aparece al tocar "Entrar" — no hay Safari en la
máquina de desarrollo.

---

## 2026-09-07

### Robustez: que un fallo al entrar sea SIEMPRE culpa de la red del usuario, no de la Pi

Auditoría con agentes de los timeouts/errores "aleatorios" que a veces impedían entrar.
Se cerraron todos los caminos por los que la Pi, la URL o un timeout evitable podían dejar
a alguien fuera. Ahora si algo falla es por su internet o porque yo paré el servidor a mano.

**Servidor:**
- **Red de seguridad global** (`index.ts`): `unhandledRejection`/`uncaughtException` ahora
  se **loguean y el servidor sigue**, en vez del comportamiento por defecto de Node (tirar
  el proceso entero). Una promesa mediasoup que rechaza suelta ya no corta la sala a todos.
  (El worker de mediasoup muriendo sigue saliendo con `exit(1)` a propósito → systemd
  reinicia.)
- **`producer-pause`/`producer-resume`** (`signaling.ts`): envueltos en try/catch + saltan
  el producer ya cerrado + **siempre llaman al callback**. Antes, `pause()` sobre un
  producer cerrado (carrera mute vs. cambio de modo) rechazaba sin handler y el cliente
  quedaba colgado en el `await` (un timeout que no debía existir).
- **`index.html` cacheado en memoria por mtime, con `stat`/`readFile` async**
  (`index.ts`): antes se hacía un `readFileSync` **síncrono en CADA carga** — en la SD de
  la Pi eso bloquea el event loop (todo HTTP + socket.io, incl. "join") mientras lee. Ahora
  se sirve de memoria y solo re-lee si cambió el mtime (comprobado como mucho 1 vez cada
  2s). Un build de cliente se sigue viendo en ~2s, sin restart.
- **`create-transport` cierra el transport anterior antes de reemplazarlo**
  (`signaling.ts`): un reintento (reconexión, cambio a SFU) dejaba el transport viejo
  huérfano con sus puertos/consumers abiertos — una fuga lenta que agotaba el rango
  40000-40058 y hacía fallar entradas nuevas.

**Cliente (`useMediasoup.ts`):**
- **Fallback a long-polling** (`transports: ["websocket","polling"]` + `tryAllTransports`):
  era **solo WebSocket**, y en redes que bloquean el upgrade WS (algunas móviles/CGNAT/
  proxies) el socket no conectaba nunca → el join colgaba para siempre. Esta era la causa
  más probable del "a algunos no les carga, aleatorio".
- **Timeout de conexión** (25s): si la primera conexión no entra, se **rechaza el join con
  un error recuperable** ("no se pudo conectar", recargar reintenta) en vez de un spinner
  eterno. `connect_error` se loguea (socket.io sigue reintentando solo).
- **Timeout de captura de micro** (12s): `getUserMedia` puede **colgarse** (prompt sin
  responder, device ocupado); ahora se entra en modo escucha/chat en vez de no cargar.
- **Reintento si falla el rejoin**: si un rejoin tras reconexión falla, el socket seguía
  conectado pero fuera de la sala (mudo para el mundo, sin que nada lo reintente); ahora
  fuerza un ciclo de reconexión limpio.
- **Sondeo de mantenimiento exige 2 respuestas 502/503 seguidas** antes de recargar: un
  502 transitorio (Caddy que no alcanza el upstream durante un restart normal) ya no
  rebotea a nadie fuera de una llamada que iba a recuperarse.

### Modo mantenimiento (parar el servicio) + fix de fiabilidad del corte

- **Mantenimiento:** `sudo systemctl stop sonicroom` (por ssh) pausa la plataforma; Caddy
  sirve una página "En mantenimiento" (`/var/www/maintenance/index.html`, `handle_errors`
  en el Caddyfile) en vez de un 502. `start` (o `sudo reboot`, el servicio es `enabled`)
  la devuelve; la página se auto-refresca cada 30s y vuelve sola a la app.
- **Cortar a TODOS, no solo a los nuevos:** en P2P el audio va directo entre peers, así que
  parar el servidor NO cortaba a los ya conectados. El cliente ahora, al desconectarse,
  **sondea el servidor** (`fetch /`): 502 (Caddy arriba, app parada = mantenimiento) →
  `location.reload()` a la página de mantenimiento; 200 (servidor arriba) o fallo de fetch
  (tu red) → NO recarga.
- **Fix de fiabilidad (regresión propia):** la primera versión recargaba tras cualquier
  desconexión de >6s, lo que **reboteaba a los clientes de red inestable** (uno hizo 106
  requests en 10 min recargando), y esas recargas fallidas eran el "a veces no carga". El
  sondeo lo resuelve: solo recarga si el servidor está realmente caído. **Verificado:**
  30/30 cargas OK vía Caddy, carga externa OK (WebFetch), sondeo 200 arriba / 502 parado,
  y el churn de reconexiones se detuvo. Todo cliente → build, sin restart.

## 2026-09-06 (2)

### Fix raíz de "algunos entran en calidad baja hasta ciclar el bitrate"

- **Aclaración de Cristian:** pasaba AUN estando la sala en 128 — un joiner (Franco/Edu)
  entraba bajo hasta que ciclaban el bitrate y lo volvían a 128; ahí quedaban todos alto.
  Es decir: no era el valor de la sala (eso fue el fix anterior), era el **arranque del
  encoder del que entra**.
- **Causa (medida en vivo, no supuesta):** en P2P el bitrate del sender se aplicaba en
  `addTrack()` — ANTES de negociar la conexión — y **nunca se re-aplicaba tras conectar**.
  Ese seteo temprano no "prende", así que el encoder quedaba en el default bajo de Chrome
  (~48k) hasta que un ciclo manual re-aplicaba `setParameters` en la conexión ya viva.
  Además `setSenderMaxBitrate` para 128 borraba el cap ("ilimitado"), que dejaba a Chrome
  en ese default en vez de forzar el target.
- **Fix (`1584cb2`):** (1) cap EXPLÍCITO de 128000 en vez de "ilimitado"; (2)
  `createP2pConnection` re-aplica el bitrate en `connectionstatechange='connected'`
  (inmediato + a los 1.2s), para offerer y answerer — automatiza el ciclo manual.
- **Verificado MIDIENDO el bitrate de salida real** (instrumenté `tx=Nkbps ch=N` en el log
  por peer): un joiner limpio (Franco) subió 113→128 en ~12s sin ciclar; en estado estable
  **edu 128k 100% del tiempo, franquito ≥96k 100%**, todos estéreo (ch=2) alcanzando 128-130.
  Los dips que quedan (sobre todo de Cristian, en la LAN pero con enlaces WAN largos a los
  remotos en Argentina) son **adaptación de congestión** — exactamente "bajar solo si el
  audio se pone malo", que es lo pedido. Forzar 128 sobre un enlace con pérdida cortaría.
- SFU (6+ peers) usa el bitrate del produce (`opusMaxAverageBitrate=128000`, post-conexión),
  cubierto por el mismo instrumento; no probado en vivo (hace falta 6+). Solo cliente → build.

## 2026-09-06

### Fix: el bitrate bajo se quedaba pegado entre sesiones → ahora se arranca en 128

- **Síntoma (Cristian):** a veces, al entrar, a algunos les entraba en calidad baja y se
  quedaba trabado hasta subir a 128 KBPS a mano.
- **Causa (deducida del código, no supuesta):** no hay auto-degradación en ningún lado —
  nada baja el bitrate solo. El produce (SFU) y el SDP (P2P) ya apuntan al bitrate del
  room. El ÚNICO camino a "entrar bajo" era `roomBitrates`, un Map por nombre de sala que
  guardaba el valor **para siempre** (incluso al vaciarse y recrearse la sala). Si alguien
  lo bajó una vez, cada joiner nuevo lo adoptaba → entraba bajo; los que ya estaban en 128
  seguían bien hasta reconectar (de ahí "a algunos"); subir a 128 lo arreglaba para todos.
- **Fix (`df3521a`):** al vaciarse la sala se borra su entrada en `roomBitrates`, así la
  próxima sesión arranca en 128 (full) y solo baja si se baja a propósito EN la sesión.
  El log de join ahora muestra `[Nkbps]` para verificar en vivo. El restart del deploy
  además limpió el Map en memoria → las salas ya pegadas volvieron a 128 al instante
  (**verificado:** la banda reconectó en `[128kbps]`). Cambio de servidor → restart.

## 2026-09-05

### UI más intuitiva para videntes no técnicos (sin romper el lector) + jam oculto por defecto

- **Meta:** que un amigo que ve y no sabe de tecnología entienda la plataforma sin que
  le expliquen botón por botón, y que un ciego siga usándola igual con el lector. Regla de
  doble accesibilidad guardada en la memoria de Claude.
- **Barra de controles:** cada botón ahora es **ícono + etiqueta de texto** visible,
  agrupado (Tu voz | Reproducir en la sala | Sala) con separadores. Estado on/off
  inequívoco (color + ícono + texto, no solo color): mute silenciado en **rojo** con
  "Activar audio" (convención universal). Los `aria-label` largos que usa el lector quedan
  intactos; las etiquetas visibles son `aria-hidden` (sin doble lectura).
- **Indicador de quién habla:** anillo verde + borde de tarjeta + insignia "Hablando ahora"
  con punto que pulsa, por cada peer y por vos mismo. Detección por analyser pasivo (no
  afecta el audio), ~10 Hz con hold anti-parpadeo, escrito al store solo en cambios. Todo
  `aria-hidden` (no satura al lector; el estado ya se anuncia por el nombre). Sliders de
  volumen con etiqueta visible.
- **Jam oculto por defecto:** todas las opciones de Modo ensayo (jam, buffer, metrónomo,
  Monitoreo de red) quedan ocultas en Ajustes hasta pulsar **Alt+Shift+J**, que alterna
  `jamUiVisible` (persistido) y lo anuncia para el lector. Los primerizos solo ven los
  controles estándar. Sin colisión con Alt+J de serieteca (ese es sin Shift).
- **Verificado por Claude en su navegador** (capturas): barra con etiquetas, estados
  rojo/verde/violeta, jam oculto y Alt+Shift+J revelándolo. `window.__roomStore` agregado
  como hook de debug (estilo `__jamClock`).
- Commits ahora en **`main`** (la rama `feat/webtransport-jam` se consolidó ahí por
  fast-forward; la Pi también sigue `main`). Corregida la nota de ruteo del CLAUDE.md: la
  ruta de sala es `/:roomName`, NO `/room/:roomName`. Solo cliente → build, sin restart.

## 2026-08-28 (2)

### Fix: `?p2p=off` ya no clava la sala en SFU para siempre — se libera al irse quien lo pidió

- **Síntoma (Cristian, en vivo):** 3 personas, sin Modo ensayo, y aun así en SFU. El log
  del servidor mostró que el Android de Edu había entrado antes con `?p2p=off`.
- **Causa:** `room.disableP2p` se ponía en `true` al entrar alguien con `?p2p=off` y era
  **sticky toda la vida de la sala** — nunca se recalculaba. Cuando ese cliente se iba, el
  flag quedaba pegado → SFU para siempre aunque no quedara nadie con p2p-off ni jam.
- **Fix (`69e28a8`):** `disableP2p` ahora se **deriva de `room.p2pOffPeers`** (los peers
  `?p2p=off` presentes AHORA): se agrega al entrar y se quita en `teardownPeer`, igual que
  `casters`, recalculando en ambos. Al irse el último que lo pidió, `applyModeDecision`
  devuelve la sala a P2P sola. **Verificado en vivo:** tras el restart, los 3 reconectaron
  sin flag y `txRtt` no-null ⇒ P2P. Cambio de servidor → requiere restart.
- Nota cliente (pendiente opcional): `?p2p=off` también queda en `sessionStorage` por
  pestaña (`jdh-speak:p2p-off:<sala>`), así que esa pestaña lo re-manda en cada F5 mientras
  siga abierta (ahora se libera al salir). Se podría agregar un atajo para limpiarlo en vivo.

## 2026-08-28

### Jam: el retorno de red es la REFERENCIA de tiempo (modelo Jamulus), no un eco rápido — bug de raíz

- **Lo que Cristian explicó (y yo no entendía):** el problema no era la sincronía del
  metrónomo (esa ya quedó, medida). Es el modelo de Jamulus: uno toca contra su PROPIO
  retorno vía servidor, mezclado con los demás (también vía servidor), y anticipa hasta
  que su retorno cuadra **en tempo** con los otros en ese monitor. Cuando cuadra para
  uno, cuadra para TODOS — porque alinear tu retorno a los peers de oído equivale a que
  tu audio **llegue al servidor alineado** con el de ellos (el servidor es el punto común).
- **La cancelación (y el invariante):** oís tu retorno en `t+subida+(bajada+buffer+salida)`
  y a un peer en `t'+subida'+(bajada+buffer+salida)`; alinearlos cancela el término común
  `bajada+buffer+salida` ⇒ llegan alineados al servidor. **Solo se cancela si el retorno
  pasa por el MISMO buffer y la MISMA salida que los peers.** La latencia absoluta da igual
  (funciona a 100 ms o a 5000 ms; solo anticipás más). Por eso "bajar la latencia del
  monitor" era el objetivo EQUIVOCADO.
- **El bug:** yo había construido el monitor para que fuera lo más rápido posible (buffer
  `≤8 ms`, rutas WT-2.5 ms/generator, su propia placa). Eso hacía que el retorno llegara
  ANTES que los peers → alinearte a él te dejaba adelantado para todos → "ni con el
  metrónomo podemos tocar juntos".
- **Fix (`1195ce0`):** en jam el retorno usa el **mismo buffer (`jamBufferMinMs`) que los
  peers** y se fuerza a la **misma salida (`masterBus`)** que los peers
  (`applyNetworkMonitor` + efecto de buffer en vivo + `routeNetMonitorOutput` fuerza
  `deviceId=""` en jam). Fuera de jam sigue siendo un eco-diagnóstico ajustado. El
  metrónomo NO es el mecanismo — el retorno del servidor sí. Solo cliente → build, sin
  restart. Requiere recargar.

## 2026-08-27 (4)

### Metrónomo compartido sincronizado — el "elemento que llega a todos igual" + verificación acústica

- **Necesidad real de la banda:** no un hub de audio de menor latencia, sino **una línea
  de tiempo común** contra la cual tocar mientras el audio de instrumentos va P2P a mínima
  latencia (compensás el retardo de red contra el beat compartido, estilo Jamulus: tocás
  al clic, no a lo que escuchás). Solución: **un clic generado localmente en cada máquina
  pero enganchado (phase-lock) al reloj del SERVIDOR**, no audio ruteado por el SFU.
- **Piezas:** `client/src/lib/clocksync.ts` (sync NTP-style, se queda con el sample de
  **menor RTT**), `client/src/lib/metronome.ts` (scheduler look-ahead ~50 ms que agenda
  cada beat con `getOutputTimestamp()` para que el SONIDO emerja en el instante-servidor
  objetivo, compensando la latencia de salida de CADA máquina), server `set-metronome`
  (mismo `anchorServerMs` para todos, incl. late joiners), UI en `DeviceSettings` (BPM,
  Iniciar/Detener, calidad de sync).
- **Dos bugs de raíz arreglados** (eran la desincronía gruesa "no llega al mismo tiempo"):
  1. `6d7568d` — el ack `time-sync` **necesita `ok:true`** (el wrapper `emit` del cliente
     rechaza sin eso). Sin el fix, la sync de reloj estaba **rota** → cada máquina usaba su
     reloj crudo, desfasado cientos de ms/segundos.
  2. `da7ccff` — compensar la latencia de salida **por máquina** con `getOutputTimestamp`
     (no el estimador `outputLatency`) → dos máquinas con distinta latencia de salida
     disparan juntas.
- **Verificado ACÚSTICAMENTE (no simulado):** dos clientes independientes de la app en una
  máquina, clics a frecuencias distinguibles, capturados por loopback WASAPI:
  **flam por correlación cruzada 0.17 ms, 16/16 beats < 2 ms**. Control (inyecté +25 ms de
  error de reloj): medido 24.62 ms → la medición es real y el pipeline es sub-ms. El
  residual que queda es la **asimetría de la sync de reloj sobre WAN** (el piso de
  Jamulus, ~unos–decenas de ms; en LAN medí ±2.5 ms), que solo la banda —oyendo ambos
  extremos físicamente— puede confirmar. Hook de debug: `window.__jamClock`.
- Commits `6d7568d`, `da7ccff`, `fcb9225` (código, ya desplegados en la Pi) + esta entrada.

## 2026-08-27 (3)

### Jam: DEJA de forzar SFU → usa P2P como el modo normal (raíz de "jam tiene más latencia")

- **Síntoma (medido por Cristian, no especulativo):** en jam, su voz llegaba a los
  parlantes de Iván con MÁS retardo que en modo normal, con todos. **Causa raíz:**
  `jamMode` estaba en `shouldForceSfu`, así que jam **forzaba el SFU** → la voz hacía un
  salto extra por el servidor (vos→Pi→peer) en vez del P2P directo del modo normal
  (vos→peer). Enumerando lo que cambia jamMode, SOLO el force-SFU sumaba latencia; el
  jitter buffer más chico la BAJA.
- **Fix:** saqué `room.jamMode` de `shouldForceSfu` (`server/src/signaling.ts`). Ahora
  jam usa el **mismo transporte que normal** (P2P ≤5, SFU 6+) + su buffer más ajustado ⇒
  **jam es más rápido que normal, no más lento.** El **monitoreo de red** sigue
  necesitando SFU y lo fuerza por su cuenta (`forceSfu`); grabación/caster/Ctrl+Alt+S
  también. El re-tuneo del jitter buffer se aplica en vivo en receptores P2P y SFU al
  togglear jam o mover el slider. Doctrina "jam ⇒ SFU" del CLAUDE.md **revertida**.
- **Cambio de servidor** → requiere reiniciar el servicio (corta las llamadas activas;
  reconectan).

## 2026-08-27 (2)

### Jam: el slider "Buffer de jitter" ahora controla el buffer REAL (en vivo)

Cristian aclaró lo que esperaba del slider: que baje/suba el buffer de **todo** lo que
escucha — menos = menos latencia general + más riesgo de cortes; más = estable. Estaba
inerte (controlaba la malla muerta). Ahora está cableado al `jitterBufferTarget` de NetEQ
de **cada receptor** (consumers SFU + P2P), y se aplica **en vivo** mientras lo movés (sin
reconectar) — `setReceiverJitterTarget(rcv, ms)` + `playoutDelayHint`, recorriendo
`peerAudiosRef` y `p2pConnectionsRef` en el effect del slider. El retorno propio (monitor)
se mantiene ≤8 ms (loopback) pero sigue al slider hacia abajo. Default 30 ms (limpio, <50
del normal). Descripción del slider actualizada. Solo cliente → build, sin reinicio.

## 2026-08-27

### Jam: abandonar la malla custom — usar el camino LIMPIO de mediasoup

**Corrección de rumbo.** Cristian dejó claro que **a TODOS** (él, Pablo, Edu, Franco) les
crujía/clipeaba en modo ensayo, en **cualquier máquina** (no son laptops), mientras el
**modo normal (mediasoup/WebRTC/NetEQ) suena limpio**. O sea: el problema NO era de red ni
de CPU — era que **la tubería de audio custom de jam** (malla WT con Opus 2.5 ms → nuestro
jitter buffer → `MediaStreamTrackGenerator`, y el bypass de NetEQ por `encodedInsertable
Streams`) produce audio malo para todos. Todos los fixes anteriores puleaban una tubería
rota de raíz.

- **Apagadas ambas rutas custom** (`JAM_WT_MESH=false`, `JAM_NETEQ_BYPASS=false` en
  `useMediasoup.ts`): la malla WT, el bypass NetEQ y el monitor WT quedan parkeados. Jam
  reproduce a los peers por el **mismo NetEQ limpio** que el modo normal.
- **`jitterBufferTarget` de jam pasó de 0 a 30 ms** (`JAM_JITTER_HINT`). El 0 hacía NetEQ
  entrecortado ante el mínimo reordenamiento (lo dice el propio comentario del código). 30
  ms = colchón real (limpio) pero por debajo de los 50 ms del modo normal → jam sigue más
  ajustado que normal, pero **limpio**, sobre el camino estándar.
- Cambio **solo de cliente** → build, sin reinicio, sin cortar llamadas.
- Pendiente (si quieren aún menos latencia): que jam NO fuerce SFU (que sea P2P como el
  normal) — es un cambio de servidor, va aparte. Y re-cablear el slider "Buffer de jitter"
  al `jitterBufferTarget` de NetEQ (ahora quedó inerte).

## 2026-08-26 (2)

### Jam: clipping + crackling de raíz (limitadores + resampler sin GC + RED anti-pérdida)

Franco/Edu clipeaban y crujían **aun con el buffer en 100** (buffer-independiente).
Diagnóstico en vivo (extensión en la máquina de Cristian, sala real): `lost:1004`,
`underruns:621` en ~5 s → **el crackle es PÉRDIDA DE PAQUETES**, que ningún buffer tapa.
Cuatro causas de raíz, cuatro arreglos:

1. **Clipping en origen** — el envío de jam saltea el limitador (micro crudo). Agregado
   un **limitador soft sin latencia** (tanh, rodilla 0.7) en `encodeFrame` (malla +
   monitor): un micro caliente ya no manda señal saturada.
2. **Crackle por GC en laptops** — el `StreamResampler` asignaba ~4 arrays por trama por
   canal (400 fps × N peers) → pausas de GC. Reescrito **sin asignar** (ring preasignado
   + buffers reusados). Verificado byte-idéntico al anterior.
3. **Clipping por SUMA** de varios que tocan a la vez — cada peer ≤1 pero la suma en la
   salida del SO clipea. Agregado un **limitador maestro**: todos los peers van por un
   `DynamicsCompressor` compartido → un `<audio>`. Cuesta ~10 ms de AudioContext; fail-safe
   al camino por-peer si no hay contexto.
4. **Pérdida de paquetes** (la raíz principal del crackle) — datagramas WT no son
   confiables. Agregado **RED**: cada datagrama lleva también los **2 frames Opus
   anteriores** (`RED_DEPTH=2`), así una pérdida aislada Y una **ráfaga de hasta 2
   seguidos** se recuperan de un datagrama posterior (a 2.5 ms/frame, latencia de
   recuperación mínima). Verificado: ráfaga de 2 caídos → recuperada entera, orden
   intacto; ráfaga de 3 → recupera 2, reporta 1 perdido. El lector en vivo muestra
   `recuperados` y `perdidos`. Costo: ~3× el payload Opus (que es diminuto).

- **⚠️ Cambió el formato de paquete** (RED + limitador) → **todos deben recargar a la vez**.

## 2026-08-26

### Cliente nativo de jam (romper el piso de WASAPI) + interop navegador

- **Qué:** nuevo `native/jam_native.py` — cliente headless en Python que hace el audio
  FUERA del navegador (WDM-KS/ASIO) y entra a la MISMA sala WT `/jam` que la malla del
  navegador. Rompe el piso de WASAPI-shared de Chrome bajando la salida de ~23 ms a
  ~10 ms (medido), interoperando con peers del navegador.
- **Reingeniería/medición (en la máquina de Cristian, PortAudio pip):** WASAPI shared y
  **exclusive** en la Focusrite USB quedan en ~20/34 ms (el driver USB fija el buffer —
  no se vence desde user-space); **WDM-KS (kernel streaming) = 10 ms in / 10 ms out**
  (–13 ms vs navegador); **ASIO ~3–5 ms** (necesita build con SDK). Opus 2.5 ms en
  Python (PyAV, 1 pkt/frame, ~22 B). Cliente WebTransport en aioquic: `CONNECT 200`,
  hello→ack, envía/recibe el fan-out del relay (sent≈recv, **RTT real ~1–2.5 ms**).
  Detalle clave que costó: aioquic necesita `max_datagram_frame_size` para RECIBIR
  datagramas (sin eso mandás pero no recibís).
- **Interop navegador (`useMediasoup.ts`):** la malla aplicaba `effectiveGain`, que
  devuelve 0 para un peer desconocido → **silenciaba al cliente nativo**. Ahora un
  `appId` desconocido en la malla suena a ganancia 1 (deafen sigue mandando). Cambio de
  cliente → build, sin reinicio.
- **Estado:** camino de baja latencia probado punta a punta. Falta (etapa GUI):
  señalización (que el nativo aparezca en la sala con nombre/volumen), portar el jitter
  buffer con resampling, ASIO, y estéreo. Ver `native/README.md`.

## 2026-08-24 (4)

### Jam: estéreo real (dejó de forzar mono) + no-stall en underrun

- **Qué:** el modo ensayo ya no colapsa todo a mono. La malla y el monitor WT ahora
  siguen el **conteo de canales real del micrófono/interfaz**: entrada mono → mono
  (igual que antes), interfaz estéreo → **estéreo de verdad** (Opus estéreo a 2.5 ms,
  128 kbps). Probado en el navegador real (Edge del usuario): captura mono `max:1` en el
  device por defecto, `createMediaStreamDestination` es estéreo (no era el culpable),
  Opus estéreo 2.5 ms encode/decode OK, `AudioData` estéreo de largo variable →
  generator OK.
- **Cómo:** `encodeMono` → `encodeFrame(encoder, ad, channels)` (downmix solo si el
  encoder es mono; si es estéreo, encodea los 2 canales directo). `applyJamMesh` /
  `applyNetworkMonitor` pasan `micTrack.getSettings().channelCount`. **Cada emisor
  estampa SU conteo de canales en el paquete** (`[0x01][idLen][appId][ch][seq][t][opus]`,
  el relay lo reenvía verbatim), así un oyente mono decodifica bien a un emisor estéreo y
  viceversa (arregla el bug latente de decoders con canales cruzados). Buffer y resampler
  ya eran por-canal. Verificado el formato de bytes de punta a punta (`node`).
- **⚠️ Cambió el formato de paquete** → todos deben recargar a la vez (mezclar clientes
  viejos/nuevos silencia entre ellos hasta recargar).

## 2026-08-24 (3)

### Jam: compensación de drift por RESAMPLING + un solo slider + fix a11y NVDA

- **Qué:** el buffer de jam ahora es **solo para el jitter** (un único slider "Buffer de
  jitter"). El desfase por diferencia de relojes —lo que hacía crecer el retardo con las
  horas— se corrige por **resampling continuo** (como SonoBus/AOO), no descartando frames.
  Se eliminó el slider "máximo" (ya no hace falta un techo de descarte).
- **Cómo (DSP):** nueva clase `StreamResampler` (interpolación lineal, cursor fraccional
  continuo entre frames) dentro de `AdaptiveJitterBuffer` (`jam-wt-mesh.ts`). Un
  controlador lento mide el nivel del buffer muy suavizado (τ=2 s) y **empuja la
  velocidad de reproducción** ±fracción de % (τ_corrección=4 s, clamp ±2 %) para que el
  buffer quede clavado en el cushion elegido. Prebufferea al cushion, y ante underrun
  real re-prebufferea. Queda un techo de seguridad (cushion+250 ms) que en la práctica no
  se toca. La ganancia por-peer se pasó a `push(ad, gain, write)` (se aplica al extraer
  el PCM, antes del resampler). Los tres caminos (malla, monitor, generador NetEQ) usan
  el mismo buffer.
- **Verificado:** resampler aislado (`node`) — a s=1 transparente, a ±1 % desplaza el
  pitch ±1 % sin clicks (salto máx = el de la propia señal), sin NaN/clip. Lazo de
  control (`node`, corridas de 10 min): con drift de −300/+300/−1000 ppm el buffer queda
  **plano, creep = 0.00 ms**, 0 descartes, 0 underruns; la velocidad se asienta justo en
  el ppm del drift. En navegador real: `AudioData` f32-planar de largo variable +
  escrituras al `MediaStreamTrackGenerator` OK, track `live`, sin errores; UI = un solo
  slider, accesible.
- **Fix accesibilidad (NVDA):** el lector de ms en vivo era `aria-live="polite"`, así que
  NVDA lo leía sin parar (cada cambio) y tapaba la navegación hasta el slider. Se quitó
  `aria-live` (un usuario de lector puede navegar y leer el snapshot cuando quiera), el
  sondeo bajó a 1 s, y los controles quedaron en un grupo etiquetado. El slider tiene
  `aria-valuetext` (“N ms”) y `aria-describedby` con la explicación.

## 2026-08-24 (2)

### Jam: barras deslizantes de buffer por-usuario (a lo Jamulus)

- **Qué:** dos sliders en Ajustes de audio (visibles con Modo ensayo activo) — **Buffer
  mínimo** (0–100 ms) y **Buffer máximo** (10–200 ms) — para que **cada uno** controle
  su jitter buffer, más un lector en vivo (`{buffered} ms · jitter · descartes`). Por
  usuario, local, persistido, y **en vivo** (sin reconstruir nada).
- **Cómo:** convertí `AdaptiveJitterBuffer` (jam-wt-mesh.ts) de "auto-mínimo fijo" a un
  buffer manual estilo Jamulus: **prebufferea a `min`** con frames reales (cushion real
  = latencia y tolerancia a jitter), reproduce, **descarta por encima de `max`** (techo
  de latencia + corta el creep de drift; descartar estando adelantado es inaudible), y
  **re-prebufferea ante un underrun** para reconstruir el cushion. El usuario ES la
  adaptación: bajás el mínimo para menos latencia, lo subís si hay cortes/crackling; el
  máximo pone el techo. Bounds vía un objeto compartido vivo (`jamBoundsRef` en
  useMediasoup) que los sliders mutan → los tres caminos de playout (malla de peers,
  monitor WT, generador NetEQ-bypass) lo leen al vuelo. Store: `jamBufferMinMs/MaxMs`
  con cross-clamp (min ≤ max). i18n en es.json.
- **Por qué el rediseño:** el target adaptativo anterior, al quedar pegado al `min`,
  **erosionaba** el cushion bajo jitter (simulado: con min=20 el buffer caía a ~11 ms
  promedio y rozaba underrun). El modelo manual lo arregla: simulado (`node`, 6 casos)
  → min=8 mantiene 8 ms; min=30 mantiene ~28; drift con max=25 queda clavado ≤25;
  jitter ±10 ms con min=20 aguanta sin un solo underrun ni descarte; recupera de un
  corte de 300 ms re-prebuffereando. Cero descartes/erosión donde antes había ambos.
- **Verificado en navegador** (además de types/lint/build): sliders aparecen solo con
  jam, valor actualiza+persiste, cross-clamp en ambos sentidos, `aria-valuetext` para
  lectores de pantalla, lector en vivo oculto sin datos.

## 2026-08-24

### Jam: buffer de jitter ADAPTATIVO (reingeniería de Jamulus/SonoBus)

- **Qué:** reemplacé el tope FIJO de 45 ms (+ descarte de frames) de la malla/monitor
  por un **buffer de jitter adaptativo** estilo Jamulus. Nueva clase
  `AdaptiveJitterBuffer` en `client/src/lib/jam-wt-mesh.ts`, usada en los tres caminos
  de playout: la malla WT de peers, el monitor WT (`jam-wt-monitor.ts`) y el bypass
  NetEQ por generador (`jam-neteq-bypass.ts`).
- **Cómo:** estudié el fuente real (son GPL, no hace falta desensamblar). Jamulus
  (`buffer.cpp`) corre buffers simulados en paralelo (2–11 bloques), mide la tasa de
  *underrun* de cada uno y elige el **más chico** cuyo error queda bajo un umbral, con
  filtro IIR + histéresis. SonoBus/AOO llega a lo mismo con DLL + resampling. Adapté el
  **principio** a nuestro playout (un `MediaStreamTrackGenerator` que consume a
  tiempo real, no un `Get()` por bloque): mido el jitter real de llegada (RFC 3550
  suavizado) y cada ~0,5 s muevo el cushion objetivo hacia `frame + 3×jitter` — sube
  rápido para cubrir un pico, baja lento cuando el enlace se calma (IIR up-fast/
  down-slow). Descarto un frame solo cuando paso ese objetivo **adaptativo**, así la
  latencia queda clavada en el mínimo que la red pide en cada momento.
- **Por qué:** el tope fijo de 45 ms era la versión cruda — en un enlace limpio dejaba
  ~30 ms sobre la mesa, y bajo *drift* de reloj el delay trepaba hasta 45 ms antes de
  recortar (el "el delay se va agrandando" que se sentía). Simulado (`node`,
  3 escenarios): **limpio** → objetivo 8 ms (vs 45); **con jitter ±8 ms** → 20 ms
  (cubre sin recortar, sigue < 45); **con drift** → fija el buffer en ~6 ms mientras el
  fijo dejaba trepar a ~19 ms en 60 s (y hasta 45 en sesiones largas). Es un
  **DROP-only** a propósito: subir el objetivo no evita underruns (no añadimos cushion
  deliberado, que subiría latencia sin beneficio reportado — no hay glitches), así que
  el objetivo es puro umbral de descarte y el término de jitter se autorregula.
- **Stat en vivo:** `window.__jamMeshStats` ahora expone `{bufferedMs, targetMs,
  jitterMs, drops}` para verificar en sesión real.
- **Honestidad de alcance:** esto recorta el buffer/creep (real), pero el piso duro
  sigue siendo I/O de WASAPI (~33 ms captura+salida en placas USB) + red. La malla
  suena parecido al P2P porque **no está pensada para bajar la latencia por-enlace**
  sino para dar el **reloj común** (modelo Jamulus, hub compartido en el relay); bajar
  de ~40 ms en navegador exige ASIO (el plan de la GUI en Python).

## 2026-08-19 (3)

### Modo ensayo: auto-SFU + hacks de latencia (fase 1)

- **Auto-SFU:** al marcar **Monitoreo de red**, si la sala no está en SFU, se
  fuerza automáticamente (`set-force-sfu`) — el retorno propio necesita el
  servidor en el bucle, así que ya no hay que activarlo a mano.
- **Captura de baja latencia:** en modo ensayo, `getUserMedia` pide el buffer de
  entrada **mínimo** (constraint `latency: { ideal: 0 }`). Ataca el "suelo fijo"
  del navegador (el buffer de captura suele ser 20-40 ms; esto empuja a ~10 ms o
  menos donde el dispositivo lo permite). Es la mayor reducción disponible.
- **Prioridad de red alta:** el audio saliente en ensayo se marca
  `networkPriority: "high"` (DSCP/QoS) para que la red lo encole antes que el
  tráfico masivo → menos jitter en enlaces cargados. Se re-aplica en cada
  (re)producción y conexión P2P nueva.
- **Buffer de jitter 0** en ensayo (ya estaba).
- **Bypass del grafo de envío (fase 2, hecho):** en ensayo se manda el **micro
  crudo** directo al productor/senders vía `replaceTrack` (no renegocia), saltando
  el grafo de Web Audio de salida — el _lookahead_ ~6 ms del limitador más el
  buffer `MediaStreamDestination→source`. Live y sin cortes; se re-aplica al
  (re)producir, en cada P2P nueva y al **cambiar de dispositivo** de micro
  (el productor apunta a la pista cruda nueva). Contras (asumibles al tocar): sin
  limitador de salida (una interfaz a nivel de línea no clippea) y el audio
  compartido/secundario no se envía mientras va crudo. Acotado a ensayo (opt-in):
  las llamadas normales no cambian. El mute sigue funcionando (desactiva la pista
  cruda aguas arriba).
- **FEC off (hecho, ver fase 3):** ya no queda pendiente.

---

## 2026-08-19 (4)

### Modo ensayo: hacks de latencia fase 3 (investigados, no de memoria)

Tras investigar el estado del arte actual (WebCodecs/WebTransport, la API nueva
`jitterBufferTarget`, `ptime` de Opus, y el proyecto selkies que exprime WebRTC
para streaming en vivo), tres palancas **reales y nuevas**, todas **solo en
ensayo** y apuntando al camino del **monitoreo de red** (mic → produce → consume
de vuelta):

- **`ptime=10` en el SFU (lo más gordo aquí):** el `produce` usaba la
  paquetización por defecto de **20 ms** — 20 ms de muestras acumuladas en el
  emisor antes de que salga el primer paquete. En ensayo se pone
  `opusPtime: 10` en los `codecOptions` → **10 ms menos** justo en lo que oís
  volver. (En P2P el `ptime=10` ya estaba vía `sdp-munger`; el hueco era el SFU,
  que es el camino del monitoreo de red.) Coste: ~+32 kbps de cabeceras, trivial.
- **`jitterBufferTarget = 0` (API nueva, Chrome 124+):** es el sucesor con
  especificación del viejo `playoutDelayHint` **no estándar** — y Chrome ya lo
  **honra** mientras ignora cada vez más el hint viejo. Se aplica en los tres
  sitios de recepción (P2P `ontrack`, consume SFU, retorno del monitoreo de red)
  vía `RTCRtpReceiver.jitterBufferTarget`; seguimos poniendo también el
  `playoutDelayHint` como respaldo para motores viejos/Firefox. Helper
  `setReceiverJitterTarget` con try/catch (el setter lanza `RangeError` fuera de
  `[0,4000]` y no existe en todo motor).
- **FEC off en ensayo:** in-band FEC recupera un paquete perdido **desde el
  siguiente**, así que el decodificador retiene un paquete "por si acaso" → suma
  un tiempo-de-paquete de latencia. Un músico quiere la muestra más temprana, no
  la más segura. `opusFec: false` en el produce (SFU) y `useinbandfec=0` en el
  `sdp-munger` (P2P). Se lee al producir (como hi-fi voice), aplica en la próxima
  llamada / cambio de modo; las llamadas normales mantienen FEC para resiliencia.

Descartado a propósito (por ahora): reescribir el transporte a
**WebCodecs + WebTransport** (buffer propio, sin NetEQ) — es la vía nuclear real
para bajar aún más, pero es un rework grande y aparte del stack mediasoup; se
deja anotado como la siguiente frontera si algún día hace falta.

---

## 2026-08-19 (2)

### Monitoreo de red (retorno propio, "a lo Jamulus")

- **Qué:** casilla **"Monitoreo de red (oír tu propio retorno)"**. En vez del
  monitor local, oís **tu propia señal de vuelta por el servidor** a la latencia
  de red — la referencia de tiempo con la que se toca en Jamulus: te adelantás a
  tu propio rebote para caer en tiempo con todos. Requiere **SFU** y auriculares.
- **Cómo:** el cliente **consume su PROPIO productor** (el servidor ya lo
  permitía; la app se auto-excluía solo del lado cliente). Ese retorno se
  reproduce por un pipeline dedicado (gain → destino) con `playoutDelayHint = 0`
  (la latencia que oís ES la de red). Se re-establece al (re)crear el productor
  (reconexión / cambio de modo); se cae solo en `teardownSfu` (P2P no tiene
  productor). Suprime el monitor local mientras está activo (para no oírte dos
  veces). Aviso hablado; si la sala no está en SFU, avisa que pulses Ctrl+Alt+S.
- **Por qué corrige el diseño:** el monitoreo de red **no** se puede en P2P (tu
  señal nunca vuelve); necesita el servidor en el bucle. Es la esencia del modelo
  de Jamulus (mezcla/retorno en servidor).

---

## 2026-08-19

### Modo ensayo (instrumentos) — casilla en Ajustes de audio

- **Qué:** casilla **"Modo ensayo (instrumentos)"** (bajo las de monitoreo) que
  exprime la latencia de WebRTC para tocar en vivo con amigos **cercanos**. Es
  per-usuario, local y persistido.
- **Cómo:** con jam **on**, la captura del micro va **sin procesar** (sin
  cancelación de eco / supresión de ruido / AGC) para tono real de instrumento y
  cero latencia de procesado, y el **buffer de jitter** de recepción baja a **0**
  (vs 50 ms). Ambas se re-aplican en vivo al alternar (re-adquiere el micro vía
  `effectiveProcessing = voiceProcessing && !jam`; ajusta `playoutDelayHint` de
  las pistas ya recibidas). Aviso hablado al activar con la guía honesta (interfaz
  + monitor directo por hardware, auriculares, P2P).
- **Honestidad / límites:** un navegador **no** iguala a Jamulus (la tubería de
  audio `getUserMedia`+WebAudio, ~40-60 ms, es infranqueable desde JS). Solo es
  *tocable* con RTT bajo (gente cercana) y en **P2P**; en SFU el audio pasa por el
  servidor y la latencia no baja (el aviso lo dice). El `.deb` de Jamulus es
  C++/Qt nativo, no reutilizable en navegador. Palancas siguientes posibles:
  puentear el limitador de envío y forzar P2P automáticamente en jam.

---

## 2026-08-05

### Auto-colarse desde la fantasma a la sala cerrada — `Ctrl+Alt+B`

- **Qué:** amplía la sala cerrada de Edu. Si te fantasmearon (entraste a una sala
  cerrada sin ser miembro y caíste en `#ghost:<sala>`), pulsar **Ctrl+Alt+B** ahora
  **te mete en la sala real** — quien conoce el atajo se cuela solo. La sala
  **sigue cerrada** para el resto: los que no conocen el atajo quedan fantasmeados
  como hasta ahora. Dentro de la sala real, el atajo sigue cerrando/abriendo como
  lo dejó Edu.
- **Cómo:** el join ahora devuelve `ghosted`. Con eso, Ctrl+Alt+B es contextual:
  si `ghosted` → `admitToRealRoom()` (nuevo), si no → `toggleRoomClosed()` (de
  Edu). `admitToRealRoom` pide al servidor un **token de miembro** de la sala real
  (evento `admit-to-room` → `realRoom.memberTokens.add(token)`), lo guarda en
  `sessionStorage` y **reconecta**: el rejoin presenta el token, el servidor lo
  reconoce como miembro y lo enruta a la sala real. Solo se añadió ESE token, así
  que la sala no se abre para nadie más.
- **Modelo de seguridad:** por oscuridad, igual que todo lo demás — conocer el
  atajo ES la llave. Aceptado explícitamente.

---

## 2026-07-22 (3)

### Cerrar la sala (privada) sin cartel — `Ctrl+Alt+B`

Para tener privacidad cuando ya están los que querés: `Ctrl+Alt+B` **cierra** la
sala. Con la sala cerrada, el que entra nuevo **no ve un cartel de "cerrada"** ni
nada — ve una **sala vacía**, como si fuera el primero y todavía no llegó nadie.
Así nadie se siente rechazado ni ustedes tienen que dar explicaciones.

- **Sala "fantasma"**: el recién llegado (sin token de miembro) se enruta a una
  sala aparte (`#ghost:<sala>`), invisible para el grupo real. Si entran **dos
  desconocidos**, se ven **entre ellos** (no a ustedes). Los de adentro **no
  reciben ningún aviso** de que alguien rebotó.
- **Reconexión protegida**: al entrar, cada uno guarda un **token** de la sala
  (sessionStorage). Si a un miembro se le corta el internet y vuelve, el token lo
  reconoce y **entra igual** aunque esté cerrada — no queda afuera por un corte.
- **Silencioso**: no se anuncia a la sala ni al chat. Solo quien pulsa escucha
  una confirmación local ("Sala cerrada" / "Sala abierta"). Es toggle: se reabre
  con la misma tecla. Estado de sala (cualquiera adentro puede cerrar/abrir).
- **Cómo**: `room.closed` + `memberTokens` (`room-manager.ts`); enrutado fantasma
  + emisión de token en el join (`signaling.ts`, evento `set-room-closed`/
  `room-closed`); estado en el store + token en sessionStorage. Probado con un
  test de integración por sockets (12/12: ghosting, reconexión por token,
  fantasmas que se ven entre sí, reapertura). Server + cliente → `git pull` +
  `pnpm build` + **reiniciar `jdh-speak`**.

---

## 2026-07-22 (2)

### Comando para forzar SFU (servidor) — `Ctrl+Alt+S`

Un comando para **pasar la sala al servidor (SFU) en cualquier momento**. Sirve
cuando la conexión anda mal: en P2P (malla, hasta 5 personas) cada uno **sube su
audio a todos los demás** (con 5 = 4 copias); en SFU **subís una sola vez** al
servidor y él reparte.

- **`Ctrl+Alt+S`** = interruptor "forzar SFU" (S de Servidor/SFU). Prendido fuerza
  el SFU; apagado vuelve al **automático** (P2P si son ≤5, SFU con 6+).
- **De sala**: el transporte es de toda la sala, así que cambia para todos (el
  server flipa el flag y re-evalúa el modo → todos hacen el switch).
- **Silencioso, como la grabación**: **no** se anuncia a la sala ni al chat —
  solo quien lo pulsa escucha una confirmación local ("Servidor forzado (SFU)" /
  "Modo automático"). Los demás adoptan el estado sin ruido.
- **Cómo**: flag `room.forceSfu` (toggleable, a diferencia de `?p2p=off` que es
  pegajoso) sumado a `shouldForceSfu`; evento `set-force-sfu`/`force-sfu`; estado
  en el join para late joiners. Server + cliente → `git pull` + `pnpm build` +
  **reiniciar `jdh-speak`**.
- (De paso corregí el `CLAUDE.md`: el umbral real es **≤5 P2P / 6+ SFU**, estaba
  escrito viejo como ≤2 / 3+.)

---

## 2026-07-22 (1)

### iPhone/iPad: capturan en MONO (sin supresión)

Los iPhone (y iPad) tienen micrófono **mono**, así que capturar en "estéreo"
genera un dual-mono falso que puede ensuciar. Ahora **cada iPhone se detecta a sí
mismo** (`isIOS`, en el cliente — no toca al server ni a los demás) y **captura en
1 canal (mono)**. Manda una señal mono limpia.

- **No supresado**: además, la supresión de ruidos (cancelación de eco / ruido /
  ganancia automática) pasa a venir **apagada por defecto también en iOS** (antes
  venía prendida en iPhone/iPad). Así el iPhone manda **mono, crudo** — no
  procesado. Igual se puede prender a mano si el entorno lo necesita.
- **Solo el iPhone**: el resto de los dispositivos siguen en estéreo, sin cambios.
- **Cómo**: `channelCount: isIOS ? 1 : 2` en `microphoneConstraints`
  (`lib/microphone.ts`) + `loadVoiceProcessing` default `false`
  (`stores/room.ts`). **Solo cliente**: `git pull` + `pnpm build`.

---

## 2026-07-21 (8)

### Ambientes desde el servidor + pack "Fields & Spaces" (exteriores)

Ahora el menú de **Ambiente** (Ctrl+Alt+A) puede crecer **sin recompilar el
cliente**: además de los espacios que vienen incluidos (los de OpenAIR en
`client/public/ir/`), el servidor sirve **impulsos extra** que se dejan en una
carpeta. Así sumamos el pack **Fields & Spaces** que pasó Cristian (exteriores:
callejón, cañón, ciudad, bosque, montaña, cantera, pueblo, etc.).

- **Carpeta del servidor** para extras (`AMBIENCE_IR_DIR`, por defecto una carpeta
  **`ir/`** en la raíz del repo — gitignored, vacía; **separada** de los incluidos
  para que no choquen): se dejan ahí archivos de audio (wav/ogg/flac/…) y **el
  nombre del archivo es el nombre que aparece en el menú**. `GET /api/ambiences`
  lista `{id,name}` (id = slug del nombre, mtime-cache como `tv/db.json`);
  `GET /api/ambiences/file?id=…` sirve el archivo **por id** (solo ids listados →
  sin traversal). El cliente los suma al menú arriba de los incluidos y **de-duplica**
  por id. Server: `server/src/index.ts`. (Para el pack de Cristian **no** usamos
  esto — lo curamos como incluidos, ver abajo.)
- **Cliente**: cada uno hace `fetch('/api/ambiences')` al entrar (así **todos**
  pueden resolver un ambiente del servidor aunque nunca abran el panel, cuando
  otro lo elige). `AmbienceDialog` muestra **incluidos + del servidor**;
  `ambienceIrUrl(id)` decide de dónde cargar el impulso (`/ir/<id>.ogg` incluido,
  o `/api/ambiences/file?id=…` del servidor). Store: `serverAmbiences`. El id del
  ambiente que se transmite subió de 32 a 128 chars (los slugs son más largos).
- **Pack Fields & Spaces → 32 exteriores incluidos (en español)**: el pack son
  **123 WAV estéreo 24-bit/48kHz (303 MB)**, con variantes de distancia. En vez de
  servir los 123 crudos (menú larguísimo, nombres en inglés, y 303 MB copiándose
  a `client/dist` en cada `pnpm build`), **curé 32 espacios distintos** (uno por
  lugar), pasados a **ogg estéreo (~2 MB total)** con **nombres en español**
  (Callejón, Cañón, Ciudad, Bosque, Montaña, Cantera, Pueblo, Represa, Colinas…),
  y los sumé como **ambientes incluidos** en `client/public/ir/` +
  `lib/ambience.ts`. Reemplacé los 2 "bosque" viejos de OpenAIR (mono) por los del
  pack (estéreo). Total del menú: **~62** (Seco + 29 interiores + 32 exteriores).
  **Para Cristian**: `git pull` + `pnpm build` + reiniciar `jdh-speak`, y **borrá
  el pack crudo** de `client/public/ir/` (los `.wav`), que ya no hace falta.

---

## 2026-07-21 (3)

### `feat/ambience` — Ambientes: efecto de espacio (reverb) para toda la sala

Para armar "fiesta sonora": un panel oculto **Ctrl+Alt+A** ("Ambiente") deja
elegir un **espacio acústico** — **Seco (sin efecto), Auto, Habitación, Baño,
Sala de concierto, Catedral, Estadio** — y **todo lo que suena en la sala** (voces
y música) sale con esa reverb, así toda la escena queda "dentro" del lugar.
Combina con el espacial (cada uno posicionado, todos en la misma sala).

- **Room-wide** como el on/off del espacial: quien lo elige lo aplica para todos
  (server `set-ambience` → `ambience`, en el join). Se **anuncia** quién lo puso.
- **Sin archivos de audio**: cada espacio es una **reverb por convolución** con un
  **impulso generado por código** (`lib/ambience.ts`) — su cola/tamaño/pre-delay
  por preset. El **húmedo (wet) está medido** para que las **voces sigan
  entendiéndose** (auto = sutil; catedral = más cola).
- **Cómo suena**: un **bus de reverb compartido** en `useMediasoup` — cada peer y
  la música mandan al bus (envío tomado post-volumen, así un peer silenciado o
  ensordecido no aporta), y el retorno húmedo va a tus parlantes. Seco hasta
  elegir. Panel `AmbienceDialog.tsx` (Ctrl+Alt+A), sin botón (como grabación/3D).
- **Deploy:** tocó server + cliente → en la Pi, `git pull` + **`pnpm build`** +
  **`systemctl restart jdh-speak`**.
- **Reverbs rehechos por geometría** (después, solo cliente): los primeros salían
  flojos. Ahora cada espacio se define por las **distancias a sus 6 paredes**, y de
  ahí se derivan **reflexiones tempranas** (un tap por pared, a su retardo real) y
  la **cola** según el tamaño. `lib/ambience.ts`.
- **Banco completo del plugin de referencia** (después): las **46 salas** con sus
  **medidas reales** (extraídas del manual del plugin) + el **brillo real de cada
  una** (de sus presets de fábrica) → Auto 1/2, Baño, Toilette, Cabina, Estudio,
  Living, Salas chica/media/grande, Oficinas, Sótano, Escalera, Pasillo, Cine,
  Conferencias, Depósito, Capilla, Iglesia, Catedral, Salón real, Sala de concierto
  1/2, Sala acústica, Grabación grande/chica, Escenario, Arena, Batería, Voces,
  Cuerdas, Ambientes/Placas, Calle, Callejón. Sin inventar nada. El convolver
  corre **sin normalizar** (energía cruda, con tope de pico para no clipear).

---

## 2026-07-21 (7)

### `ambience` — banco 100% REAL: 31 espacios grabados, fuera todo lo procedural

El motor procedural no daba realismo. Ahora **todos** los ambientes son
**impulsos reales grabados** (convolución de lugares de verdad) — se borró el
generador sintético entero. 31 espacios de **OpenAIR** (CC-BY, crédito en el
panel), bundleados en `client/public/ir/*.ogg` (~1,1 MB total, carga on-demand):
Catedral, Capilla, Iglesia (x2), Sala de concierto, Auditorio, Teatro, Salón
grande / de club / de mármol, Estudio, Sala, Aula, Atrio, Museo, Escalera, Túnel,
Mina, Cueva, Tumba, Cámara neolítica, Torre, Mausoleo, Reactor nuclear, Depósito,
Polideportivo, Mazmorra, Cancha techada, Horno de cal, Bosque (verano/nieve).
`lib/ambience.ts` quedó reducido a la lista + carga en `applyAmbience`. Si un
impulso no carga, queda seco (sin fallback sintético). Solo cliente → `pnpm build`.

---

## 2026-07-21 (6)

### `ambience` — impulsos REALES (convolución de espacios grabados) + fin de la saturación

- **Saturación arreglada:** el "energía cruda" (convolver `normalize=false`) hacía
  que las colas largas acumularan energía y **clipearan**. Volví a **normalizar** y
  bajé el wet a 0.3 — limpio en vez de reventado.
- **Impulsos reales:** 5 espacios ahora usan **IRs reales grabados** (convolución
  de verdad, no sintético): **Catedral** (St Paul's), **Capilla** (Lady Chapel, St
  Albans), **Sala de concierto 1** (Jack Lyons), **Salón real** (Central Hall),
  **Escalera** (todos de **OpenAIR**, CC-BY, con crédito en el panel). Van
  bundleados en `client/public/ir/*.ogg` (17–123 KB) y se cargan on-demand al
  elegir el ambiente (con caché). Los demás siguen procedurales (los espacios
  chicos/secos como auto/oficina no existen como IR real). Marcador `real` en
  `lib/ambience.ts`; carga en `applyAmbience` (`useMediasoup.ts`).
- **Deploy:** solo cliente → `git pull` + **`pnpm build`**.

---

## 2026-07-21 (4)

### `feat/music-centered` — la música no sigue el 3D: queda centrada

Antes, cuando un participante reproducía (archivo/URL/TV/serie o compartía audio),
esa música iba mezclada en su pista de voz y **se paneaba a su asiento 3D** — la
música "seguía" a la persona por la sala. Ahora **mientras alguien reproduce, su
pista queda centrada** (nunca espacializada), como el caster de música.

- **Cómo:** nuevo flag por peer `streaming` (server, espejo de `muted`): el cliente
  emite `set-streaming` cuando arranca/para de reproducir o compartir, el server
  lo difunde (`peer-streaming`) y lo manda en el join. `applySpatialLayout` centra
  a los peers con `isStreaming` (además de los casters `isMusic`).
- **Nota:** mientras alguien reproduce, su **voz también queda centrada** (es una
  sola pista) — es el trade-off para que la música no se mueva.
- **Deploy:** server + cliente → `git pull` + `pnpm build` + `systemctl restart jdh-speak`.

---

## 2026-07-21 (2)

### `feat/spatial-walk` — audio espacial: caminar con flechas, sin distancia, auto-ubicar

Reforma del **audio espacial** que había armado Cristian (asientos 3D room-wide,
Ctrl+Alt+E para prender, panel oculto Ctrl+Alt+U). Cambios pedidos por el usuario:

- **Posicionar "caminando" con las flechas** en vez de sliders de ángulo: en el
  panel Ctrl+Alt+U, con un participante elegido, **↑ adelante, ↓ atrás, ← izquierda,
  → derecha** te mueven por el piso; **Re Pág / Av Pág** suben y bajan la altura.
  También hay botones. La posición se **habla como dirección** ("Adelante a la
  izquierda, arriba"), nunca números. Modelo (x piso izq/der, z piso atrás/adelante,
  y altura) en `lib/spatial.ts`.
- **Se sacó la distancia** (el eje en metros que bajaba el volumen + el filtro de
  agudos). Ojo Cristian: **esto revierte a propósito** tu eje de distancia — el
  usuario lo consideró "inventado" (no parte del 3D real, solo volumen). Ahora el
  panner es **dirección pura** (`rolloffFactor 0`), así caminar nunca cambia qué
  tan fuerte suena nadie. La **altura se mantuvo** (aunque con HRTF genérico casi
  no se note).
- **Casilla "Posicionar automáticamente a todos"**: al marcarla, **todos** los
  participantes ocupan un lugar del reparto parejo (arco al frente, radio fijo,
  ninguno en el centro, sin dos en el mismo lugar), ignorando las posiciones
  configuradas — que **quedan guardadas**, así al desmarcarla cada uno vuelve a la
  suya. Es room-wide como el on/off (server `set-spatial-auto` → `spatial-auto`).
  El reparto se calcula sobre **toda la sala** (vos + los demás, por nombre), así
  es idéntico en cada cliente.
- **Modelo del asiento cambió** de `{az, el, dist}` a `{x, z, y}` — server
  (`room-manager.ts`, validación en `signaling.ts`) y cliente. El mapa es en
  memoria, no hay nada que migrar.
- **Deploy:** tocó server + cliente → en la Pi, `git pull` + **`pnpm build`** y
  **`systemctl restart jdh-speak`**.

---

## 2026-07-21

### `feat/serieteca` — Serieteca: biblioteca de series de audio en la sala

- **Qué:** botón **"Serieteca"** en la barra → diálogo con **buscador**, secciones
  **"Continuar escuchando"** y **"Últimas agregadas"**, y el resto del catálogo
  **agrupado por país**. Al elegir una serie **suena para toda la sala** y **el
  diálogo queda abierto** (se puede seguir buscando/eligiendo). El reproductor
  (en el pie, igual que TV) agrega selector de **temporada** y de **episodio**
  (se oculta el de temporada si la serie tiene una sola), botones **siguiente /
  anterior / reiniciar episodio**, atajos **Alt+K/J/L/S/A/R/I** y un
  `announce()` por episodio — todo gateado a que haya una serie activa para no
  taparle los atajos a TV/archivo/URL.
- **Cómo:**
  - **Un `.m4b` continuo por serie** en archive.org — no hay un archivo por
    episodio. Cada "capítulo" es un **rango en milisegundos** (`inicio`/`fin`)
    dentro de ese único archivo, y los offsets son **continuos entre
    temporadas**. La lista de episodios sale de aplanar y ordenar los
    `capitulos` de todas las `temporadas` por `inicio`; reproducir el episodio
    *i* es **buscar (`seek`) a `inicio/1000`** dentro del mismo `<audio>`, no
    cambiar de archivo. `client/src/lib/serieteca.ts` (Task 2).
  - **Catálogo** leído directo de `https://archive.org/download/m4bua/series.json`
    (tiene CORS, no necesita el proxy). El `.m4b` en sí **no** tiene CORS, así
    que su `src` sí va por `/api/audio-proxy` (mismo origen).
  - **Proxy:** el proxy sólo re-emitía audio con `Content-Type: audio/*`
    reconocido; archive.org sirve los `.m4b` como
    `application/octet-stream`, así que caían al **transcodificador**, que
    rompe el seek por Range que necesita el reproductor de episodios. Se le
    enseñó a `browserPlayableAudioType` (`server/src/audio-sources.ts`,
    `fac86aa`) a reconocer extensiones reproducibles conocidas (`.m4b`, `.m4a`,
    `.mp3`, …) cuando el content-type upstream es binario genérico, y a
    servirlas por la **vía directa con Range** en vez de transcodificar.
  - **Difusión a la sala:** reutiliza el mismo grafo que archivo/TV — un
    `<audio>` dedicado → `createMediaElementSource` → `fileVolumeGain →
    outDest`, **un solo productor de voz**, **sin forzar SFU**.
    `startSerie`/navegación de episodios en `useMediasoup.ts` (`e272d43`).
  - **Progreso ("continuar escuchando")** es **por navegador**, en
    `localStorage` (`jdh-speak:serieteca:progress`) — sin cuentas ni servidor.
  - Store (`client/src/stores/room.ts`, `300636d`/`dc00aa9`), diálogo
    (`SerietecaDialog.tsx` + botón en `AudioControls.tsx`, `44d217e`),
    controles de temporada/episodio + atajos (`Room.tsx`/`useMediasoup.ts`,
    `69b0442`).
  - **Sin binarios nuevos en el servidor** — `<audio>` HTML plano, nada de
    Shaka/DRM (a diferencia de TV en vivo).
- **Por qué / riesgos:** el `.m4b` sirve **audio-only** de por sí (no hay pista
  de video que filtrar, a diferencia de TV). El riesgo queda del lado del
  Range: falta la prueba en vivo con un **2º peer** confirmando que el seek por
  episodio funciona de punta a punta a través del proxy en producción (se
  verificó local/manual, no con dos participantes reales).
- **Fuera de v1 (YAGNI, no está en la app de referencia que copiamos):** cuentas
  de usuario, progreso/estadísticas en servidor, vinculación de dispositivos TV.
- **Deploy (para Cristian):** esto tocó **código de server** (el proxy
  `browserPlayableAudioType`), así que al hacer `git pull` en la Pi hace falta
  **`pnpm build`** (cliente) **y `systemctl restart jdh-speak`** (server) — no
  alcanza solo el build. **No hay archivo nuevo que colocar**: el catálogo se
  baja solo de archive.org (`series.json`), sin `db.json` ni binarios nuevos.

---

## 2026-07-20 (2)

### `feat/log-client-ip` — loguear la IP real del cliente junto al nombre

- **Qué:** el log del servidor ahora incluye la **IP real** del cliente en las
  líneas de conexión/entrada, p. ej.
  `[ws] abc123 joined jdh as "crichu" [186.122.224.201]`. Permite mapear IP↔nombre
  (para saber quién es quién en el log de Caddy, o quién machaca el servidor).
- **Cómo:** helper `clientIp(socket)` en `server/src/signaling.ts` que lee la
  **primera** entrada de `X-Forwarded-For` (Caddy la reenvía; `handshake.address`
  siempre sería el proxy `127.0.0.1`), con fallback a la dirección directa en dev.
  Se usa en los `console.log` de `connected` y `joined`.
- **Cómo consultarlo:**
  `journalctl -u sonicroom | grep -oP 'as "\K[^"]+" \[[^]]+' ` (o similar) da los
  pares nombre↔IP.
- **Privacidad:** deja las IP de los participantes en el journal del sistema
  (ya estaban en el log de Caddy). Aceptado a propósito.

---

## 2026-07-20

### `feat/tv-live-channels` — TV en vivo: canales de TV en la sala

- **Qué:** botón **"TV en vivo"** en la barra → diálogo con las **categorías como
  encabezados** (navegables con H en NVDA) y **un botón por canal** debajo (de
  `tv/db.json`, servido por el server). Al elegir un canal, **suena para toda la
  sala** y **el diálogo queda abierto** (se cambia de canal sin reabrir; se cierra
  con la X o Escape). Se controla desde el pie del reproductor (volumen + detener).
  **Escape ya no cierra el reproductor** (así seguís usando la plataforma con algo
  sonando).
- **Cómo:**
  - Server: `GET /api/tv-channels` lee `tv/db.json` (gitignored, dato de
    despliegue con llaves DRM; re-lee al cambiar el mtime). Parser + test en
    `server/src/tv-channels.ts`. Se versiona `tv/README.md`.
  - Cliente: DASH+ClearKey descifrado con **Shaka Player** en el navegador
    (`import()` diferido → chunk async propio, no infla el bundle). Un `<audio>`
    dedicado enrutado por `fileVolumeGain → outDest` (misma vía que un stream de
    URL, **sin productor aparte**, no fuerza SFU). `startTvChannel` en el hook;
    `TvDialog.tsx`; `lib/tv.ts`.
  - Al arrancar un archivo/URL mientras la TV suena, la TV se corta primero
    (evita doble audio).
  - **Solo audio** (`b2e843a`): `player.configure({ restrictions: { maxHeight: 0 } })`
    → Shaka elige la variante de solo audio y **nunca baja el video**. Verificado en
    el navegador: una sola representación `audio/mp4` (`.m4a`, ~49 KB/segmento),
    cero segmentos de video, ~150–200 kbps (comparable a compartir música, no video).
    **No sacar `maxHeight: 0`** o vuelve a bajar video de varios Mbps.
  - **Errores a la vista** (`8e5fa80`): si un canal no carga, se limpia todo, se
    **anuncia** (`tv_play_error` / `tv_unsupported`) y el diálogo muestra un aviso
    — clave para el usuario ciego (antes fallaba en silencio).
- **CORS:** el `fetch` directo a un segmento del CDN dio 200 con cuerpo legible, así
  que la re-emisión a la sala debería andar; falta el test final con un 2º peer real.
- **Fuera de v1:** timeshift, selección de idioma, grabación, panel de
  administración de canales.
- **Requisito:** Chrome (EME/ClearKey). `tv/db.json` en el servidor con
  `{ nombre, categoria, url(.mpd), key: "kid:key" }`.

---

## 2026-07-17

### `docs` — Guía para montar un TURN propio (tarea pendiente de infra)

- **Qué:** nueva **[`docs/turn-server.md`](docs/turn-server.md)** — runbook
  completo para dejar de depender del coturn ajeno (`turn.oriolgomez.com`, el VPS
  de Oriol compartido con sus juegos) y montar el nuestro. Aviso destacado en
  `CLAUDE.md` para que cualquier Claude lo vea al hacer pull.
- **Por qué importa:** el TURN es el *fallback* de conectividad. Si ese servidor
  ajeno se cae o rota credenciales, se rompe el **P2P** en NAT simétrico / redes
  restrictivas y el **fallback TCP/TLS del SFU**. El camino normal del SFU (UDP
  directo al Pi) **no** se ve afectado — por eso el problema está **latente**: no
  se nota hasta que alguien entra desde una red difícil.
- **Contexto útil:** el SFU anda estable con gente de afuera → el Pi **ya es
  alcanzable** (no hay CGNAT), así que correr coturn en el mismo Pi es viable;
  solo hay que abrirle sus puertos (3478 udp/tcp, 5349 tcp, 49152–65535 udp).
- **Incluye:** requisitos, config de `turnserver.conf` (con `external-ip` para el
  NAT del router, rangos privados denegados), firewall/reenvío, TLS opcional,
  alternativa administrada (Cloudflare/Metered), **el cambio de código** para que
  `ICE_SERVERS` salga del entorno (inyectado por el server como ya se hace con
  `INSTANCE_NAME` → sin rebuild), cómo probar candidatos `relay`, y un checklist.

---

## 2026-07-17

### `de632bf` — TURN propio: fuera la dependencia del servidor de Oriol

- **Qué:** ya **no dependemos del coturn prestado** (`turn.oriolgomez.com`, el VPS
  de Oriol). Corremos **nuestro propio coturn en la Raspberry**, y los servidores
  ICE se configuran desde el `.env` del despliegue en vez de estar hardcodeados
  con credenciales ajenas dentro del repo.
- **Cómo (código):** `buildIceServers()` en `server/src/index.ts` lee `TURN_URLS`,
  `TURN_USERNAME`, `TURN_CREDENTIAL` y `STUN_URLS` y los inyecta en el HTML
  servido como `__JDH_SPEAK_CONFIG__.iceServers` (mismo mecanismo que
  `INSTANCE_NAME`). El cliente los lee con `getIceServers()`
  (`client/src/lib/ice.ts`), con **fallback a solo STUN** si no hay nada.
  ⇒ Cambiar de TURN = editar `.env` + reiniciar, **sin rebuild del cliente**, y
  **sin credenciales en el repo**.
- **Cómo (infra):** en vez de abrir un rango nuevo (el enfoque naíf pedía 16.384
  puertos), se **repartió el rango que el router ya reenviaba**: mediasoup pasó a
  `40000–40059` (`rtcMaxPort`) y el relay de coturn usa `40060–40100`. Solo hizo
  falta **1 puerto nuevo** en el router: el `3478`. ⚠️ **Deben seguir disjuntos.**
- **Seguridad:** autenticación obligatoria (`lt-cred-mech` + credencial de 24
  bytes aleatorios), **todos los rangos privados denegados** (`denied-peer-ip`, así
  el TURN no sirve para tocar la LAN), cuotas (40 allocations, ~2 Mbit/s por
  sesión), `no-cli`, y `5349` ni se abre (`no-tls`/`no-dtls`). Verificado: con
  credencial relayea (0 pérdidas, UDP y TCP); **sin credencial es rechazado**.
- **Fiabilidad:** el timer que ya actualizaba `ANNOUNCED_IP` ahora también
  actualiza el `external-ip` de coturn y lo reinicia — si el ISP cambia la IP, el
  TURN no queda anunciando una IP muerta.
- **Por qué:** el TURN es el fallback para NAT simétrico y redes restrictivas
  (y el fallback TCP del SFU). Era una dependencia latente: nada parecía roto
  hasta que alguien entraba desde una red difícil y el servidor ajeno fallaba.
- **Detalle completo:** `docs/turn-server.md`.

---

## 2026-07-15

### `25ec76e` — Sonidos de eventos personalizables por el operador (con fallback sintetizado)

- **Qué:** el operador puede **reemplazar los sonidos** de la app (entrar, salir,
  chat, silenciar, compartir…) dejando un archivo de audio por evento en el
  servidor. Si un evento tiene archivo, **todos los clientes** lo reproducen al
  ocurrir; si no tiene, suena el **sonido sintetizado** de siempre. Un solo sonido
  para toda la sala.
- **Cómo:** el servidor sirve la carpeta raíz `sounds/` en `/sounds`
  (`server/src/index.ts`, `express.static` con `fallthrough:false` para que un
  archivo ausente dé 404 y no caiga a la SPA). El cliente
  (`client/src/lib/sounds.ts`) sondea `/sounds/<cue>.{mp3,wav,ogg}` con
  `cache:"no-cache"`, decodifica y cachea una vez (`preloadCueSamples` al crear el
  `AudioContext`); `playCue` reproduce el sample si existe, si no el sintetizado.
  Es **local** (mismo camino que el sintetizado): no se transmite por la llamada,
  cada quien reproduce su copia — cero ancho de banda extra.
- **Nombres reconocidos:** `<cue>.mp3` (o `.wav`/`.ogg`) donde cue es `join`,
  `leave`, `message`, `mute`, `unmute`, `peer-mute`, `peer-unmute`, `thunk`,
  `share-start`, `share-stop` (ver `sounds/README.md`). Los audios **no** se
  versionan (son por despliegue); solo el README.
- **Operación:** dejar/añadir archivos en `/home/pi/jdh-speak/sounds/` **no**
  requiere rebuild ni reinicio (recarga forzada en el navegador para saltar
  caché). El único reinicio fue el de añadir la ruta la primera vez.
- **Por qué:** poder darle identidad sonora a la instancia sin tocar código, igual
  que el rebrand por `INSTANCE_NAME`.

---

## 2026-06-29

### `a87f76f` — Stream de URL: solo volumen; y monitor opcional del audio compartido

- **Qué (1):** al abrir un **stream de URL** (m3u8/mp3 radio), el reproductor
  muestra **solo el control de volumen** (más el título y cerrar). Se ocultan
  progreso, transporte, lista y los botones de abrir **hasta que el stream se
  cierra**. (Para archivos/carpeta locales sigue el reproductor completo.)
- **Qué (2):** el **audio de compartir pestaña/pantalla** puede reproducirse
  también por **tu dispositivo de salida elegido** (sigue el altavoz de la app),
  para oírlo donde escuchás. Es un **toggle opcional** en Ajustes ("Oír el audio
  compartido en tu dispositivo"), **apagado por defecto** — puede generar **eco**
  si la pestaña ya suena en ese mismo dispositivo.
- **Cómo:** flag de sesión `playerIsUrl` (se setea en `startUrlStream`, se limpia
  en `startPlaylist`/`stopFileStream`); el `FileStreamPlayer` recibe `isUrlStream`
  y renderiza mínimo. Para compartir: store `shareMonitor` (persistido) +
  conexión `displaySource → destination` (en `startAudioShare` y un efecto en
  vivo); casilla en `DeviceSettings`.
- **Por qué:** un stream en vivo no tiene posición/lista que controlar, solo
  volumen; y poder oír lo compartido por el dispositivo propio.

### `8a6e432` — Arreglo del aleatorio (al togglear) y quita de los botones ±10 s

- **Qué:** el **aleatorio** ahora reordena de verdad. Antes, el orden de
  reproducción se armaba **solo al cargar la lista**, así que activar aleatorio
  en marcha dejaba un orden secuencial viejo → "siguiente" y el auto-avance iban
  en secuencia. También se **eliminan los botones de Retroceder/Avanzar 10 s**.
- **Cómo:** nuevo `togglePlayerShuffle` en el hook que **rebaraja el orden al
  togglear** (aleatorio con la pista actual primero al activar; secuencial al
  desactivar); `Room` lo usa en vez de solo setear el flag. Se quitan los dos
  botones ±10 s de `FileStreamPlayer` (las flechas Alt/Mayús/Ctrl siguen
  buscando, comparten `onSeekBy`); se podan `player_back10`/`player_fwd10`.
- **Por qué:** el aleatorio no era aleatorio. **Repetir** se verificó: funciona
  (repetir-una repite la pista; repetir-todas da la vuelta) — se mantiene.

### `89e5d09` — Reproductor como footer de página completo; sin velocidad; orden de abajo hacia arriba; Ctrl+Fin

- **Qué:** el reproductor virtual pasa a ser una **barra de ancho completo al pie
  de la página** (después de la barra de controles, en flujo), no una ventana
  flotante — así queda último en el orden de lectura y fácil de alcanzar en NVDA.
  Orden de abajo hacia arriba: **Abrir archivos** (lo más abajo) → **Abrir
  carpeta** → **volumen** → el resto del transporte arriba. **Ctrl+Fin** lleva el
  foco a "Abrir archivos". Se **elimina la velocidad** por completo.
- **Cómo:** `FileStreamPlayer` cambia el contenedor flotante por una barra
  full-width y apila los botones de abrir (carpeta arriba, archivos abajo, con
  `id="player-open-files"`); maneja Ctrl+Fin en su `onKeyDown`. En `Room` el
  reproductor se renderiza tras el `</footer>` de controles, con un handler
  global de Ctrl+Fin y Ctrl+Alt+P que enfoca el reproductor si está visible. Se
  quita la velocidad del store (`playerRate`/`setPlayerRate`), del hook
  (`playbackRate`) y de la UI; se poda `player_speed`.
- **Por qué:** pedido del dueño — footer real abajo de todo, controles en el
  orden que usa, y sin la velocidad.

### `d9a1c88` — Separar "Abrir URL" del reproductor virtual; eliminar la biblioteca del servidor

- **Qué:** reorganización de las fuentes de audio, una función por control y sin
  opciones duplicadas:
  - **Se elimina la biblioteca del servidor** por completo (navegador en el
    cliente + endpoints, helpers y tests del server).
  - **"Abrir URL"** pasa a ser su propio botón en la barra → un diálogo mínimo
    (mp3 / m3u8 / radio…), separado del reproductor.
  - **"Abrir reproductor virtual"** abre el reproductor a demanda. Puede abrirse
    vacío: si no hay nada cargado muestra solo los botones **Abrir archivos /
    Abrir carpeta** + una pista; al cargar algo aparecen transporte, lista y
    velocidad/volumen.
  - **Abrir archivos / Abrir carpeta viven SOLO en el reproductor**, agrupados
    **al pie** (footer) para encontrarlos fácil en NVDA. Ya no hay un diálogo
    aparte (se elimina el `AudioSourceDialog` combinado).
  - Cerrar el reproductor (la X o el botón de la barra) detiene la emisión y lo
    oculta.
- **Cómo:** nuevo `UrlDialog.tsx`; `FileStreamPlayer` acepta `name` nulo (estado
  vacío) y mueve los botones de abrir al pie; `AudioControls` cambia el único
  botón "Emitir audio" por dos ("Abrir reproductor virtual" + "Abrir URL");
  `Room` maneja `playerOpen`/`urlOpen`. En el server se quitan
  `/api/audio-library{,/file}`, `resolveLibraryPath`, `classifyLibraryEntries`,
  `isAudioFileName`, `AUDIO_LIBRARY_DIR` y `startServerFileStream`. Se podan las
  claves i18n muertas.
- **Por qué:** no repetir lo mismo en dos lugares y separar funciones (URL vs.
  archivos locales); quitar la biblioteca que no se usa.
- **Notas:** en Windows, los tests de lifecycle del transcode (timers falsos /
  spawn simulado) figuran como fallidos — son **preexistentes** (antes salían
  "cancelled" por el cascade del test de `resolveLibraryPath`); en Linux pasan.
  tsc (cliente+server), lint y build: en verde.

### `824fc0a` — Reproductor: abrir archivos/carpeta sobre la marcha, sin diálogo de subida, con subcarpetas

- **Qué:** botones **"Abrir archivos"** y **"Abrir carpeta"** siempre visibles en
  el reproductor, para cambiar de fuente mientras suena algo, sin pasar por el
  diálogo. Abrir una fuente **no frena** la pista actual: hace crossfade a la
  nueva. "Abrir carpeta" ya **no muestra** el "¿Subir N archivos?" y carga
  **todas las subcarpetas** (todos los tracks, en orden de carpeta). "Abrir
  archivos" acepta uno o varios archivos → lista (orden por nombre).
- **Cómo:**
  - Selector de carpeta vía **File System Access API** (`showDirectoryPicker`),
    que evita el diálogo de subida y permite recorrer subcarpetas
    recursivamente; si el navegador no la tiene (Firefox/Safari) cae al
    `<input webkitdirectory>` de siempre. Nueva `client/src/lib/audioFolder.ts`.
  - En el hook, `startFolderStream`/`startFileStream` se unifican en un solo
    `startPlaylist(File[])` (ya ordenado); `startFolderStream` queda como wrapper
    que ordena por ruta relativa para el fallback del input. Al cambiar de lista
    se revocan los object URLs viejos **después** del crossfade (sin fuga ni
    corte de la pista que se desvanece).
  - Botones nuevos en `FileStreamPlayer.tsx`; handlers `openFiles`/`openFolder`
    en `Room.tsx`, compartidos con el diálogo de fuentes.
- **Por qué:** poder ir cambiando de música en vivo sin fricción ni cortes.
- **Notas:** lo de "sin diálogo de subida" aplica en Chromium (la API). Aleatorio
  y repetir ya estaban visibles (verificado, sin cambios).

### `d6ca2fe` — Tu nivel de micrófono controla también la placa secundaria

- **Qué:** el slider **"Tu nivel de micrófono"** ahora mueve el volumen de la
  placa **secundaria** además del micro. Antes solo afectaba al micro.
- **Cómo:** `secondaryGain` deja de estar fijo en `1×`. Se inicializa al nivel
  actual del micro al adquirir la placa, y `setMicGain` rampa `secondaryGain`
  junto con `micGain` (`client/src/hooks/useMediasoup.ts`).
- **Por qué:** el monitor de la secundaria se toma post-ganancia (ver entrada
  anterior). Para que ese monitor siga tu volumen **y** siga igualando lo que
  reciben los demás, el envío de la secundaria tiene que seguir tu nivel.
  Consecuencia aceptada: al bajar tu nivel, la secundaria baja **para todos**.
  Es solo ganancia (no compresión), así que no afecta la dinámica de la música.

---

## 2026-06-28

### `c2c6db8` — Monitoreo al mismo volumen que recibe la gente

- **Qué:** los monitores locales (oírte a vos mismo) suenan al volumen que
  reciben los demás, no a volumen crudo.
- **Cómo:** el monitor se toma **después** de la ganancia: `micGain → destination`
  (placa 1) y `secondaryGain → destination` (placa 2), en vez de la fuente cruda
  (`client/src/hooks/useMediasoup.ts`). Siguen siendo solo nodos de ganancia, así
  que no agregan latencia. `micGain` es permanente, por eso el monitor del micro
  sobrevive a cambios de dispositivo sin re-cablear.
- **Por qué:** antes el monitor salía antes de la ganancia, así que bajar tu
  nivel no cambiaba lo que oías.

### `90e784d` — Arreglos del reproductor, rename a JDH Speak, limpieza, monitor de micrófono

Un commit grande con varias cosas:

**Reproductor:**
- **Volumen "para todos" baja también tu monitor.** El monitor del archivo pasa
  por `fileVolumeGain` (antes iba `source → destination` directo, saltándoselo).
- **Cambio de pista con fade-out.** Elegir una pista/carpeta nueva mientras suena
  otra hace crossfade en vez de cortar. Se extrajo el helper `crossfadeTo`; se
  eliminaron ~90 líneas frágiles de "re-bind" en `startFolderStream`.
- **Fix del corte al saltar rápido.** La pista nueva se callaba a los segundos
  porque un temporizador viejo de "pausar pista" del slot destino seguía vivo.
  Ahora se invalida ese temporizador antes de cargar la pista nueva.
- **Lista de canciones con un solo foco.** La lista es un `listbox` único
  (`aria-activedescendant`): ↑/↓ mueven el cursor, Enter/Espacio reproduce,
  Inicio/Fin saltan. Antes cada pista era un tab-stop (`FileStreamPlayer.tsx`).
- **Volumen como slider 0–100%, paso 1%** (antes 5 presets). Con foco en el
  reproductor, ↑/↓ ajustan el volumen de a 1.
- **Las pistas arrancan siempre desde el principio.** Se eliminó la reanudación
  de posición (no recuerda dónde quedaste en una pista).
- **m3u8 / HLS.** Pegando una URL `.m3u8` en "Emitir audio → URL" se reproduce
  **solo el audio** (aunque sea un video), vía el transcode de ffmpeg del proxy
  (`-vn`). Arreglo: los manifiestos servidos como `audio/(x-)mpegurl` se enrutan
  al transcoder en vez de servirse crudos (`server/src/audio-sources.ts`).
  Requiere `ffmpeg` instalado. No funciona con DRM (Widevine/FairPlay).

**Monitor de micrófono:** casilla **"Monitorear micrófono"** en tu tarjeta (entre
"Cambiar nombre" y tu nivel), persistida. Te oís a vos mismo. (Ojo: con parlantes
genera eco; usá auriculares.)

**Rename SonicRoom → JDH Speak (en todo):** código, configs, claves de
localStorage (`jdh-speak:*`), global de runtime (`__JDH_SPEAK_CONFIG__`),
etiquetas SDP, nombre del paquete, archivos de descarga, y el servicio systemd
(`jdh-speak.service`, `/home/jdh-speak`). Detalle de migración al principio de
`CLAUDE.md`.

**Código muerto eliminado:**
- Todo el subsistema de **atenuado automático** del cliente (el server ya no lo
  maneja, así que estaba inerte).
- El estado de **push-to-talk** del store (ningún componente lo usaba).

---

## Antes (base previa)

Lo anterior a `90e784d` (rebranding inicial, simplificación, Spanish-only,
compartir/emitir sin forzar SFU, anuncios mínimos, dispositivo secundario,
reproductor estilo VLC) ya estaba en `origin/main`. Las especificaciones y planes
de esos cambios están en `docs/superpowers/specs/` y `docs/superpowers/plans/`.
