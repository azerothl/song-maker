# Parcours SheetSage2 : audio → partition → YuE2 / MIDI

## Décision

La reprise d’un enregistrement ou d’un mixdown passe par une **partition symbolique** (ABC), pas par une réinjection de la forme d’onde. SheetSage2 propose l’ABC ; l’utilisateur la corrige, peut **ouvrir un brouillon MIDI** dans le piano roll, et **confirme** ; seulement ensuite YuE2 génère une **nouvelle interprétation**.

Licence des poids SheetSage2 : **CC BY-NC 4.0** (`audio-cpp/SheetSage2-GGUF`, fichier `sheetsage2-orig.gguf`). **Hors installeur premier build** — téléchargement opt-in depuis Partition → Reprise.

Depuis Studio, ouvrez **Partition → Reprise** et sélectionnez le mix ou un fichier audio disponible dans le projet. Les pistes MIDI et les pistes vides sont écartées des choix audio. Si aucune source audio n’est disponible, ajoutez-en une ou entrez la partition manuellement. Choisissez YuE2 pour créer une prise à partir de la partition confirmée.

## Ce qui est câblé (produit)

| Étape | État |
|---|---|
| Contrat TypeScript `@song-maker/sheetsage` | Câblé — readiness, progress/cancel types, gate YuE2 |
| Vérif licence / binaire / poids / disque | Câblé (sonde Tauri `sheetsage_probe`) |
| Installateur opt-in des poids | Câblé — `install_sheetsage2` + progression `sheetsage2-progress` + annulation |
| Runner live | Câblé — `audiocpp_cli --task midi --family sheetsage2` ou serveur `/v1/tasks/run` (modèle `sheetsage2` si GGUF présent). `--n-voices` 2–8 si le binaire l’accepte, sinon nouvel essai à 2 voix. |
| Import ABC N voix | Câblé — `importAbcToScoreDocument` crée une voix ScoreDocument par `V:` (Vocal/Ins + extras). YuE2 ne régénère que Vocal+Ins. Batterie/drums : approximatif. |
| Panneau UI (piste ou mixdown → install → transcribe → ABC éditable → confirmer) | Câblé |
| ABC → ScoreDocument / piano roll / export MIDI | Câblé — `importAbcToScoreDocument` + bouton « Ouvrir dans le piano roll » |
| Mixdown | Export WAV automatique avant transcription |
| Annulation | Câblé (`sheetsage_cancel` + AbortSignal ; annulation install) |
| Appel YuE2 `start_generation` avec ABC confirmé | Câblé |
| Disclaimer « nouvelle interprétation » + CC BY-NC | Câblé (UI + package) |

## Prérequis runtime

1. Runtime audio.cpp épinglé (installeur principal) — serveur et/ou `audiocpp_cli`.
2. Poids opt-in (bouton dans Partition → Reprise, après acceptation CC BY-NC) :
   - Chemin : `{cache}/models/SheetSage2-GGUF/sheetsage2-orig.gguf`
   - SHA-256 : `52bb5846c452037d39931aa8050885b6c751b9c7afcc8ef6d6d3067d241731a4`
   - Taille : 2 708 224 512 octets
   - URL : `https://huggingface.co/audio-cpp/SheetSage2-GGUF/resolve/main/sheetsage2-orig.gguf`
3. Licence CC BY-NC acceptée dans le panneau.
4. Source audio : fichier de piste accessible ou mix exporté automatiquement en WAV.

## Règles d’honnêteté

1. Aucun ABC fictif à partir de silence ou d’absence de runtime.
2. **Aucun appel YuE2** tant que l’utilisateur n’a pas confirmé la partition (`assertAbcConfirmedForYue2`).
3. La sortie YuE2 est une version distincte ; les fichiers source ne sont pas écrasés.
4. Afficher clairement que le chanteur, le timbre, l’arrangement et la forme d’onde d’origine ne sont pas garantis.
5. Le brouillon MIDI/piano roll est **éditable et imparfait** (vibrato, silence, polyphonie) — jamais présenté comme transcription parfaite. L’audio source n’est pas modifié.

## CLI de référence (audio.cpp)

```bash
audiocpp_cli --task midi --family sheetsage2 \
  --model models/SheetSage2-GGUF/sheetsage2-orig.gguf \
  --backend cuda --audio song.wav --out score.abc --n-voices 4 --log
```

`--n-voices` est optionnel (2–8). Si le runtime épinglé le refuse, Song Maker relance sans le drapeau et importe quand même toutes les voix `V:` présentes dans l’ABC.

## Package

`packages/sheetsage` — `checkSheetsageReadiness`, `createSheetsageTranscriber(probe, runner?)`, `assertAbcConfirmedForYue2`.

`packages/score-engine` — `importAbcToScoreDocument` (ABC → notes) puis `exportScoreDocumentToMidi`.
