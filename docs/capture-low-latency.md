# Capture à faible latence et prises

Issues [#93](https://github.com/azerothl/song-maker/issues/93) (v1 WebView), [#330](https://github.com/azerothl/song-maker/issues/330) (chemin natif), [#342](https://github.com/azerothl/song-maker/issues/342) (punch / prises).

## Décision actuelle

| Aspect | Choix |
|---|---|
| Moteur par défaut | **cpal** : WASAPI **partagé** (Windows), Core Audio (macOS), ALSA (Linux). Pas de getUserMedia. |
| Windows, accès direct | Choix WASAPI exclusif par périphérique, avec la période minimale annoncée par l’endpoint. PCM 16 bits à 48, 44,1, 96, 32 ou 16 kHz selon l’entrée ; si aucun format n’est accepté ou que l’entrée est occupée, repasser en mode partagé. |
| Repli | WebView `MediaRecorder` + `AudioContext` si aucun périphérique natif, ou choix explicite. |
| Latence native | Estimation `2 × (buffer / sampleRate)` — **pas** une mesure boucle haut-parleur → micro. |
| WASAPI exclusif | Disponible pour les périphériques reconnus par WASAPI et acceptant un format PCM compatible. Aucun repli silencieux : les erreurs invitent à repasser en mode partagé. |
| ASIO | **Non livré** (pas de SDK Steinberg dans le dépôt). |
| Retour d’écoute | Sous Windows, en WASAPI partagé, l’entrée peut passer par les effets VST3 d’une piste choisie. La prise est enregistrée sans ces effets. Le retour logiciel est désactivé en WASAPI exclusif. Le repli WebView propose aussi un retour d’écoute optionnel. |
| Prises / punch / comping | Punch-in `startMs` dès la finalisation (1 ou N prises). Aimantation grille mix. Session `.wav` (natif) ou `.webm` (WebView). Comping v1 inchangé (inspecteur). |

## Limites

- Windows : le mode partagé passe par cpal ; le mode exclusif ouvre l’endpoint WASAPI sélectionné à sa période minimale déclarée, avec un tampon demandé de deux périodes. ASIO n’est pas livré. La correspondance des endpoints dépend de leur nom exposé par Windows ; les appareils homonymes restent à vérifier sur du matériel réel.
- Le délai présenté reste une estimation liée au tampon actif, pas une mesure matérielle aller-retour. Pas de validation de latence revendiquée sans boucle entrée-sortie mesurée.
- Linux : ALSA (souvent via PipeWire). JACK dédié non branché. Preuve cloud Linux = énumération + WAV de test, pas une interface audio studio.
- macOS : Core Audio ; **non mesuré** ici (comme le MIDI matériel).
- Punch : le retour VST3 en mode partagé ne mesure ni la latence ni la précision du placement de la prise. Le punch par pédale ASIO reste indisponible. Voir les [essais Windows du Studio](studio-vst3-assistant-454-455.md).

## Validation sur une interface audio Windows

- Pour les mesures, utiliser une boucle filaire entre une sortie ligne et une entrée ligne, avec le retour d’écoute logiciel et matériel désactivé. Noter la version de Song Maker, le modèle de l’interface, les canaux choisis, le mode WASAPI, la fréquence et les tailles de tampon. Conserver le signal source et la prise en WAV.
- Pour [#330](https://github.com/azerothl/song-maker/issues/330), relever le délai aller-retour avec un outil de mesure qui émet et enregistre des impulsions sur cette boucle et calcule leur décalage en échantillons. Indiquer l’outil et le mode de capture employés. L’estimation affichée par Song Maker et une mesure faite avec un autre mode ne prouvent pas la latence de sa capture en mode exclusif.
- Pour [#342](https://github.com/azerothl/song-maker/issues/342), placer dans le Studio une source avec plusieurs impulsions à des positions connues, dont certaines à l’intérieur d’une fenêtre de punch. Faire au moins deux prises sur la même fenêtre. Sauvegarder et rouvrir le projet, puis vérifier le point de départ du clip, la durée et le basculement entre les prises. Comparer la position des impulsions entre la source et chaque prise. L’écart constaté inclut les délais du matériel et du transport ; le rapport de mesure doit le distinguer du point de départ du clip.

### Comparer les deux WAV hors ligne

Depuis le dépôt, avec Python 3 (3.12+ pour les WAV PCM extensibles) :

```sh
python scripts/analyze-capture-impulses.py reference.wav prise.wav --reference-channel 1 --capture-channel 2
```

Utiliser le même taux d’échantillonnage et du PCM 16 bits. Préparer 3 à 100 impulsions courtes, isolées, non écrêtées, espacées d’au moins 50 ms et **non périodiques** (par exemple à 100, 210, 410 et 630 ms). Exporter une référence ne contenant que les impulsions présentes dans la fenêtre de la prise, sans déplacer leur origine sur la ligne de temps. Les deux canaux sont numérotés à partir de 1. Ajuster `--capture-threshold` ou `--reference-threshold` si nécessaire : les valeurs sont des fractions de la pleine échelle. Éviter les signaux continus et l’écho.

Le script donne les positions par paire, l’écart médian et sa dispersion, en échantillons, sans sélectionner automatiquement un résultat si des impulsions manquent ou si les écarts divergent. Sans origine fournie, c’est un décalage entre fichiers. Pour le punch, ajouter `--capture-start-frame N` (début **du clip** en échantillons sur l’axe de la référence) pour comparer son placement à la source. Cela ne transforme ni le déplacement du clip ni l’écart en une mesure matérielle : noter séparément le démarrage, le mode de capture et le montage de la boucle filaire. Un montage acoustique ou des fichiers synthétiques ne qualifient pas l’interface.

## Hors périmètre

Monitoring DSP externe, pilote ASIO.
