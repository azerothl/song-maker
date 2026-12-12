# Instrument MIDI intégré (préécoute et enregistrement)

Issue [#96](https://github.com/azerothl/song-maker/issues/96).

## Décision

Instrument logiciel **intégré** en Web Audio (`src/lib/midiInstrument.ts`) : oscillateurs + filtre par défaut ; **banque SF2 choisie par l’utilisateur** (#329) pour le rendu interne. Aucune SF2 n’est bundlée (licence / taille). Sans fichier, ou si le parse échoue : oscillateurs. Les notes restent symboliques (`ScoreDocument` / export MIDI) ; le rendu audio n’écrase jamais le MIDI.

| Aspect | Choix |
|---|---|
| Licence moteur | Apache-2.0 in-repo (Song Maker) |
| Banque d’échantillons | Aucune bundlée. SF2 utilisateur optionnelle (`parseSf2`) |
| Parseur | RIFF `sfbk` : `smpl` 16-bit + presets/programmes. **Pas** un moteur SoundFont complet (modulateurs, envelopes AHDSR, chorus) |
| Programmes | Sans SF2 : piano, epiano, organ, bass, strings, lead, pad, pluck. Avec SF2 : presets bank/program du fichier |
| Entrée | Web MIDI API (`navigator.requestMIDIAccess`) |
| Sortie | `AudioContext` → périphérique système (`outputDevice` affiché dans Paramètres) |
| Mute / solo / niveau | Panneau instrument (partition) |
| Latence | `audioLatencyMs` (défaut **20 ms**, réglable 0–200) |

## Latence documentée

| Plateforme | Budget typique | Notes |
|---|---|---|
| Windows (Tauri WebView2) | 20–40 ms | Lookahead synth + buffer navigateur ; monitoring MIDI possible |
| Linux / macOS (WebKit/Chromium) | 15–35 ms | Même chemin Web Audio |
| Hors ligne (pas d’AudioContext) | N/A | Préécoute indisponible ; édition MIDI OK |

Réglage : Paramètres → Système → Latence audio, ou panneau instrument sous le piano roll.

## Flux

1. Importer / dessiner une partition → **Lire** avec l’instrument choisi (sans YuE2).
2. Clavier MIDI → monitoring + **Enregistrer** (quantifié ou libre) → notes ajoutées à la voix active.
3. Export MIDI / ABC inchangés ; pas de remplacement des données d’origine par un WAV rendu.

## Édition MIDI dans Studio

Ouvrir la région MIDI ou le piano roll de la piste. La grille utilise toute la largeur du panneau lorsque les réglages de l’instrument sont repliés. Le bandeau permet de redimensionner ou d’agrandir l’éditeur, de lancer la lecture, d’isoler la piste et de boucler entre sa première et sa dernière note.

- Choisir le pas dans **Grille**, puis activer **Crayon** avec le bouton ou la touche **B** quand la grille a le focus. Cliquer pour poser une note ou glisser pour en tracer plusieurs, dans les deux sens. Chaque note dure un pas. Les notes déjà présentes à la même hauteur sont préservées. **Échap** abandonne le trait en cours et quitte le crayon. **Ctrl+Z** annule le dernier trait en une fois.
- Régler **Hauteur** pour agrandir les touches et les notes, ou choisir **Auto** pour adapter les lignes au panneau. **Ctrl+Maj+molette** ajuste le zoom vertical autour du pointeur. **Ctrl+molette** règle le zoom horizontal.
- Choisir dans **Gamme** la tonalité initiale du projet ou une gamme majeure ou mineure naturelle. Les lignes bleues indiquent les notes de la gamme. La tonique est marquée en vert avec un losange sur la touche. Les notes hors gamme restent disponibles. Ce réglage visuel ne modifie ni la partition ni la tonalité enregistrée.
- Tracer un rectangle sur la grille ou utiliser Maj-clic ou Maj-Entrée pour compléter la sélection. Les flèches déplacent ou transposent les notes sélectionnées. Alt-flèche horizontale règle leur durée.
- Copier, coller et dupliquer depuis la barre d’édition ou avec Ctrl+C, Ctrl+V et Ctrl+D. Le champ de position accepte un nombre de ticks. Annuler et rétablir concernent les notes de la piste active.
- Ouvrir **Vélocité** pour régler une note à la souris ou avec les flèches verticales. Le champ de vélocité s’applique à la sélection. La quantification propose une subdivision, une intensité, et le choix des débuts, des fins ou des deux.
- Les **Pistes de référence** superposent leurs notes en pointillés à leur position dans l’arrangement. Les commandes d’édition s’appliquent à la piste active.

Sous Windows, le piano roll envoie ses notes de préécoute à l’instrument VST3 chargé pour la lecture de Studio. Il utilise la vélocité de la note. Si le graphe natif ou le plug-in ne répond pas, l’éditeur indique que le son de secours vient de l’instrument intégré.

## Contrôleurs MIDI

L’entrée MIDI, les projets et les fichiers MIDI conservent la modulation (CC1), la pédale de sustain (CC64) et le pitch bend avec leur canal, leur position et leur valeur. Dans **Contrôleurs MIDI**, choisir le type d’événement, puis sélectionner un point pour en modifier la position, le canal ou la valeur.

La lecture et le rendu VST3 transmettent les contrôleurs au plug-in. La réponse dépend des contrôleurs que l’instrument mappe. Le moteur natif relâche les notes et réinitialise ces contrôleurs à la pause et au repositionnement, puis reprend les valeurs qui précèdent la nouvelle position lors de la lecture. L’instrument intégré joue les notes et leur vélocité. Les contrôleurs restent disponibles à l’édition et à l’export MIDI.

## Latence des inserts et charge audio native

Les effets VST3 qui déclarent un délai de traitement sont compensés à l’export. Le moteur temps réel prépare les inserts avant de restituer le premier bloc au démarrage ou au repositionnement. Les délais de plusieurs inserts actifs s’additionnent. La compensation utilise jusqu’à deux secondes de délai déclaré par piste en lecture. Le retour direct de la prise conserve le délai de l’interface et de ses effets.

**Charge audio** dans Studio affiche la fréquence de sortie Windows, les trames observées par rappel du pilote et le bloc de traitement du moteur. La charge compare le temps de calcul au budget du bloc. Les compteurs distinguent les dépassements de budget, les erreurs du moteur et les erreurs signalées par le pilote. Ces valeurs couvrent le moteur VST3 natif et la remise à zéro des compteurs est accessible dans le panneau.

## Validation Windows

Le scénario du ticket [#483](https://github.com/azerothl/song-maker/issues/483) a été rejoué avec Odin2, 72 notes par piste et un tempo de 120 BPM. Le chronomètre couvre l’appel d’export jusqu’au fichier final. Les nombres sont les médianes de quatre essais après un rendu de chauffe.

| Pistes | Référence Song Maker | Nouveau rendu | Plage des nouveaux essais |
|---:|---:|---:|---:|
| 1 | 3,84 s | 1,87 s | 1,86–1,90 s |
| 4 | 8,11 s | 2,26 s | 2,22–2,34 s |
| 8 | 12,31 s | 3,67 s | 3,60–3,74 s |

Les WAV de 12 secondes contiennent 576 000 trames stéréo à 48 kHz en PCM 24 bits. La première note est présente dans les 50 premières millisecondes. Le transfert binaire du mix et des pistes évite l’encodage des échantillons en tableaux JSON. Le rendu MIDI hors ligne traite jusqu’à quatre petits rendus VST3 en parallèle, chacun dans son processus isolé.

Un export mixte avec une piste audio, Odin2, un insert de piste et un insert master produit un WAV valide de même durée et format. Un second essai avec un instrument manquant a conservé le fichier du premier export à l’identique.

Le rendu PCM d’Odin2 a également été comparé avant et après sur les 12 secondes, queues comprises, avec les paramètres par défaut, un réglage de volume, un état sauvegardé et cet état suivi d’un remplacement du réglage de volume. Les trois réglages modifient le signal par rapport au défaut. Pour chacun des quatre cas, le rendu reste identique échantillon par échantillon entre les deux versions.

Sur trois impulsions à 48 kHz, le décalage résiduel à l’export est de zéro échantillon avec Linear Phase EQ v6, deux instances de cet effet en série et Classic Multi Band Limiter v6. Avant compensation, les décalages respectifs étaient de 19, 38 et 65 échantillons.

Sur la sortie Windows à 96 kHz, les essais de lecture avec 1, 4 et 8 Odin2 ont relevé des pics de charge par bloc de 7,4 %, 21,4 % et 45,9 %, sans dépassement de budget ni erreur signalée pendant ces fenêtres. Le rappel observé du pilote comptait 960 trames (10 ms). La préécoute à l’arrêt et pendant la lecture, le repositionnement et la remise à zéro des compteurs ont été exercés. Un graphe mixte a également joué deux inserts en série et repris après repositionnement et bypass. Le test automatisé de surcharge impose un traitement de 14 ms pour un budget de 10 ms.

Lorsqu’un insert ou un instrument utilise le moteur natif Windows, les pistes audio WAV de l’arrangement qui contiennent des clips rejoignent le même graphe, avec ou sans insert. Le moteur additionne les délais déclarés par les inserts de chaque piste et avance le rendu de cette piste du même nombre d’échantillons. Le repositionnement est pris en compte au début du bloc suivant. La durée du projet et le curseur restent exprimés sur la grille du projet.

Le synthétiseur intégré et les sources qui restent en Web Audio ont leur propre horloge. Les résultats d’alignement du graphe natif s’appliquent aux pistes qu’il rend. Le retour d’écoute d’une entrée directe suit le signal à mesure qu’il arrive. Le délai des inserts s’ajoute à celui des tampons et du matériel, dont la mesure reste suivie dans [#330](https://github.com/azerothl/song-maker/issues/330) et [#342](https://github.com/azerothl/song-maker/issues/342).

À 48 kHz, le rendu hors ligne a conservé les impulsions aux échantillons 0, 9 600 et 42 000. Le décalage résiduel était de 0 avec Linear Phase EQ v6 (19 échantillons déclarés), avec deux instances en série et avec Classic Multi Band Limiter v6 (65 échantillons déclarés). La sortie est restée à 48 000 trames dans les trois cas.

À 96 kHz sous Windows, une capture WASAPI limitée au processus Song Maker a comparé une piste sèche à une piste traitée par Classic Clipper v6 et deux Linear Phase EQ v6 en série. Les crêtes étaient alignées à 0 échantillon sur les quatre impulsions au démarrage (dont celle au point zéro), sur les deux suivant un repositionnement à 0,45 s et sur les quatre après bypass du second EQ. Les inserts reçoivent des blocs de 512 trames, y compris au moment où le moteur retire leur délai. Un second essai a capturé les pistes WAV et un passage MIDI joué par Odin2 sur la même sortie.

Sur Windows, le surcoût des compteurs dans la boucle CPU est de 0,117, 0,290 et 0,533 µs par bloc pour 1, 4 et 8 pistes. À huit pistes, cela représente 0,010 % du budget d’un bloc de 512 trames à 96 kHz. La médiane est issue de sept comparaisons avec et sans compteurs, sur 400 000 blocs par essai et avec les optimisations Rust activées. La mesure isole le chronométrage et les compteurs du moteur. Le bouclage physique de la sortie et un clavier MIDI matériel restent à vérifier.

À 1024 × 700 et 1440 × 900, une session de 3 000 notes par piste a permis de vérifier l’ouverture, les pistes de référence, la sélection multiple et l’annulation dans les deux modes d’affichage de l’éditeur. Inspecteur replié, la grille passe de 649 à 963 px à 1024 px et de 906 à 1 223 px à 1440 px. Un second essai a vérifié la vélocité et la quantification sur deux notes, l’édition du pitch bend, l’enregistrement de messages MIDI simulés et la relecture du projet sauvegardé. Le rendu PCM d’Odin2 a confirmé la variation de hauteur et le sustain.

Sur un projet Odin2 de 12 secondes, le redimensionnement, le solo, la lecture et le retour de boucle ont été déclenchés dans Studio. Le curseur MIDI a suivi le transport après le repositionnement et le retour au début de la boucle. Le repère du piano roll était visible pendant la lecture.

À 1024 × 700, un projet de trois pistes a confirmé les positions de deux références décalées, le zoom et la position horizontale lors du changement de piste. Le copier-coller a conservé les positions relatives, les hauteurs et les vélocités de deux notes. L’annulation et le rétablissement ont été exercés dans le panneau inférieur et en mode agrandi. La réouverture a conservé le passage collé et les autres voix.

Dans l’application Windows, un fichier MIDI à deux tempos a été importé, exporté et réimporté. Le canal, les positions et les valeurs des trois types de contrôleurs ont été conservés. Une lecture native avec Odin2 a avancé sans erreur avec les événements issus de ce fichier.

## Hors périmètre

Les instruments VST3 sous Windows sont pris en charge dans Production (PR #402 et #406) ; les éditeurs natifs et effets audio utilisent un hôte distinct. AU/macOS reste hors du périmètre.

## Sortie MIDI native (midir, #170 / #338)

Le piano roll envoie aussi vers un port **midir** (indépendant de Web MIDI) : Partition → Sortie MIDI.

| OS | Backend | Preuve dans ce dépôt |
|---|---|---|
| Windows | WinMM | GS Wavetable, 2026-10-01. USB matériel : **non vérifié**. |
| macOS | CoreMIDI | **Aucune** preuve Tauri / IAC. Compilé seulement. |
| Linux | ALSA | Compilé + test « liste des ports sans panic ». Pas de preuve jack/USB. |

« Non testé » n’est pas « non compilé ». L’UI affiche cette limite. Ne pas cocher macOS/Linux comme validés tant qu’un testeur n’a pas collé une preuve native.
