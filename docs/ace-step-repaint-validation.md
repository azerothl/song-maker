# Validation de la retouche locale ACE-Step

ACE-Step 1.5 Base (`ca1e85fe`) a traité les deux extraits hors ligne sur Windows avec une RTX 4080 SUPER. Les essais utilisent `repaint`, douze étapes, une graine fixe et la normalisation désactivée. Le prototype reprend uniquement la plage générée et la raccorde à la source par deux fondus de 8 ms à l’intérieur de la sélection. [API ACE-Step](https://github.com/ace-step/ACE-Step-1.5/blob/main/docs/en/API.md) · [Ticket #467](https://github.com/azerothl/song-maker/issues/467)

| Extrait | Plage retouchée | Durée du fichier | Calcul après chargement | Écart maximal hors plage, rendu brut | Écart après assemblage |
| --- | --- | --- | --- | --- | --- |
| *So Easy*, Cristina Vane, chant et guitare | 2 à 4 s | 6,8 s | 10,59 s | 0,458 | 0 |
| *Bike Dream*, Rostam, introduction instrumentale | 6 à 10 s | 18 s | 18,04 s | 0,274 | 0 |

Les deux sorties conservent le nombre de trames d’origine et le format WAV stéréo à 48 kHz. Les empreintes des fichiers sources sont inchangées. Sur les deux bornes, le saut maximal entre deux échantillons passe de 0,119 à 0,0069 pour le chant et de 0,149 à 0,0154 pour l’instrumental. Après assemblage, ces sauts sont égaux à ceux de la source aux mêmes instants. Les écarts sont exprimés sur une échelle où 1 représente la pleine amplitude. [Extraits SigSep](https://github.com/sigsep/sigsep-mus-db/tree/master#download-a-preview-of-musdb18) · [Source de l’extrait instrumental](https://songexploder.net/transcripts/rostam-transcript.pdf)

## Comparaison des fondus et du gain

Les fondus linéaires de 8, 25 et 50 ms conservent les mêmes échantillons hors sélection. Un fondu de 50 ms limite une partie des variations de niveau de l’instrumental, mais des fenêtres de 10 ms montrent encore un écart de −7,90 à +6,01 dB à l’entrée. Pour le chant, le pic d’écart à l’entrée atteint +9,96 dB dans les 100 premières millisecondes avec les trois durées.

Un second essai interpole un gain de correction entre les deux bornes de la sélection. Le gain est calculé sur les 100 ms intérieures de chaque raccord et borné entre 0,5 et 2. Les deux fondus de 50 ms restent à l’intérieur de la plage.

| Extrait | Écart RMS aux raccords avec le fondu seul | Avec ajustement du gain | Trames proches de la pleine échelle dans la sélection |
| --- | --- | --- | --- |
| Chant | +4,80 dB à l’entrée, −1,50 dB à la sortie | +0,34 dB, −0,11 dB | 18 → 0 |
| Instrumental | +0,64 dB à l’entrée, +0,07 dB à la sortie | +0,49 dB, −0,83 dB | 1 → 0 |

Les écarts RMS de ce tableau portent sur 100 ms à chaque borne. Une trame est comptée lorsqu’au moins un canal atteint 0,9999 en amplitude absolue. La baisse de ce nombre décrit le niveau de la sortie et ne corrige pas une éventuelle saturation déjà inscrite dans le rendu brut. L’ajustement profite surtout au chant dans cet essai. La sortie de l’instrumental s’écarte davantage de la référence avec le gain, ce qui ne permet pas de retenir un réglage général.

L’écoute doit encore confirmer la continuité des syllabes, du timbre et de la pulsation autour des raccords. Le prototype reste hors de l’application.
